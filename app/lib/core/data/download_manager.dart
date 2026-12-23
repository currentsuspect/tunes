import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/widgets.dart';

import '../net/tunes_client.dart';
import 'art_store.dart';
import 'download_store.dart';

/// Where a track is in the download pipeline.
enum DownloadPhase { queued, running, failed }

/// A download in flight or waiting its turn. Completed downloads are not
/// represented here — once a file is on disk, [DownloadStore] is the truth.
@immutable
class DownloadJob {
  const DownloadJob({
    required this.sha,
    required this.phase,
    this.received = 0,
    this.total = 0,
    this.error,
  });

  final String sha;
  final DownloadPhase phase;
  final int received;
  final int total;
  final String? error;

  /// 0..1, or null when the server did not send a content-length and there is
  /// nothing honest to show. Callers should fall back to an indeterminate bar
  /// rather than inventing a number.
  double? get progress {
    if (total <= 0) return null;
    final p = received / total;
    if (p.isNaN || p.isInfinite) return null;
    return p.clamp(0.0, 1.0);
  }

  DownloadJob copyWith({
    DownloadPhase? phase,
    int? received,
    int? total,
    String? error,
  }) {
    return DownloadJob(
      sha: sha,
      phase: phase ?? this.phase,
      received: received ?? this.received,
      total: total ?? this.total,
      error: error ?? this.error,
    );
  }
}

/// Runs downloads with bounded concurrency and real progress.
///
/// Before this, `main.dart` held a `Set<String>` of in-flight shas and passed
/// no progress callback, so a 20 MB FLAC showed an indeterminate spinner with
/// no way to tell it apart from a hang — and no way to stop it. Tapping ten
/// rows opened ten concurrent HTTP streams.
class DownloadManager extends ChangeNotifier {
  DownloadManager({
    required this.client,
    required this.store,
    this.maxConcurrent = 2,
    this.artStore,
    this.pendingFile,
    this.alreadyHere,
  });

  final TunesClient client;
  final DownloadStore store;

  /// Covers ride along with track downloads so a downloaded library is a
  /// complete offline copy, not audio with empty frames. Best effort and
  /// outside the track pipeline: art never blocks, fails, or cancels audio.
  final ArtStore? artStore;

  /// Where what is still to come is kept, so closing the app halfway through
  /// an album does not forget the other half. Null keeps nothing.
  final File? pendingFile;

  /// The whole song, if this device holds a copy of it already: what was
  /// streamed is kept for a while. Downloading it is then a copy, which costs
  /// no data and works with no connection.
  final String? Function(String sha)? alreadyHere;

  /// Two at a time: enough to keep the link busy, few enough that a phone on
  /// wi-fi is not fighting itself for bandwidth.
  final int maxConcurrent;

  /// Told each time a song's file is complete on the phone, so playback can
  /// move a queued song off the server and onto the copy.
  void Function(String sha)? onSaved;

  final Map<String, DownloadJob> _jobs = {};
  final Map<String, CancelSignal> _signals = {};
  final Queue<String> _waiting = Queue<String>();
  int _running = 0;

  /// What the current burst of downloading adds up to, so the whole of it can
  /// be shown as one progress ("3 of 12") however many songs it is. Resets when
  /// the queue goes quiet.
  int _batchTotal = 0;
  int _batchDone = 0;

  int get batchTotal => _batchTotal;
  int get batchDone => _batchDone;

  /// Waiting or running, not failed.
  int get queuedCount =>
      _jobs.values.where((j) => j.phase == DownloadPhase.queued).length;
  int get runningCount =>
      _jobs.values.where((j) => j.phase == DownloadPhase.running).length;
  int get failedCount =>
      _jobs.values.where((j) => j.phase == DownloadPhase.failed).length;

  /// How far through the whole batch, 0 to 1: finished songs plus the part of
  /// each running one that has arrived. Null when nothing is in flight. A
  /// running song whose size is unknown counts for nothing until it finishes,
  /// rather than being guessed at.
  double? get overallProgress {
    if (_batchTotal <= 0 || activeCount == 0) return null;
    var partial = 0.0;
    for (final j in _jobs.values) {
      if (j.phase == DownloadPhase.running) partial += j.progress ?? 0;
    }
    return ((_batchDone + partial) / _batchTotal).clamp(0.0, 1.0);
  }

  bool _online = true;

  /// Whether the server can be reached. Nothing starts while it cannot, and
  /// once it can, what failed meanwhile goes again by itself: losing the
  /// signal used to fail a whole album in seconds, song by song.
  set online(bool on) {
    if (on == _online) return;
    _online = on;
    if (!on) return;
    final failed = [
      for (final j in _jobs.values)
        if (j.phase == DownloadPhase.failed) j.sha,
    ];
    if (failed.isNotEmpty) {
      if (activeCount == 0) {
        _batchTotal = failed.length;
        _batchDone = 0;
      }
      failed.forEach(_wait);
      notifyListeners();
    }
    _pump();
  }

  void _wait(String sha) {
    _jobs[sha] = DownloadJob(sha: sha, phase: DownloadPhase.queued);
    if (!_waiting.contains(sha)) _waiting.add(sha);
  }

  /// Here, but not yet written on the list of downloads.
  final Set<String> _saving = {};

  bool _disposed = false;
  bool _keeping = false;

  /// Writes down what is still wanted, once per burst of changes. Straight to
  /// disk: it is a few names, and the app may be closed right after.
  void _keep() {
    final file = pendingFile;
    if (file == null || _keeping || _disposed) return;
    _keeping = true;
    scheduleMicrotask(() {
      _keeping = false;
      if (_disposed) return;
      try {
        final wanted = {..._jobs.keys, ..._saving}.toList();
        if (wanted.isEmpty) {
          if (file.existsSync()) file.deleteSync();
          return;
        }
        final tmp = File('${file.path}.tmp')
          ..writeAsStringSync(jsonEncode(wanted));
        tmp.renameSync(file.path);
      } catch (_) {
        // They still download now; only a restart would forget them.
      }
    });
  }

  /// Goes on with what was still to come when the app last closed. [artFor]
  /// answers with a song's cover, or null when the song is not in the library
  /// any more, which leaves it out.
  void restore(({String? artSha})? Function(String sha) artFor) {
    final file = pendingFile;
    if (file == null) return;
    try {
      if (!file.existsSync()) return;
      final shas = (jsonDecode(file.readAsStringSync()) as List).cast<String>();
      for (final sha in shas) {
        final song = artFor(sha);
        if (song != null) enqueue(sha, artSha: song.artSha);
      }
    } catch (_) {
      return;
    }
    _keep();
  }

  DateTime _lastNotify = DateTime.fromMillisecondsSinceEpoch(0);

  /// Progress arrives per chunk, hundreds of times a song, and every listening
  /// row rebuilds on each. Ten a second is smooth to the eye and a fraction of
  /// the work. Anything that changes what is shown, like starting or finishing,
  /// still notifies at once.
  void _notifyProgress() {
    final now = DateTime.now();
    if (now.difference(_lastNotify) < const Duration(milliseconds: 100)) return;
    _lastNotify = now;
    notifyListeners();
  }

  /// Snapshot of everything queued, running or failed.
  Map<String, DownloadJob> get jobs => Map.unmodifiable(_jobs);

  DownloadJob? jobFor(String sha) => _jobs[sha];

  bool isActive(String sha) {
    final j = _jobs[sha];
    return j != null &&
        (j.phase == DownloadPhase.queued || j.phase == DownloadPhase.running);
  }

  int get activeCount =>
      _jobs.values.where((j) => j.phase != DownloadPhase.failed).length;

  /// Adds a track to the queue. Already-downloaded and already-queued tracks
  /// are ignored, so a double tap cannot start two transfers of one file.
  /// The cover goes with it when one is named: a download that leaves its
  /// sleeve behind is half an offline copy.
  void enqueue(String sha, {String? artSha}) {
    final art = artSha;
    if (art != null && art.isNotEmpty) {
      unawaited(artStore?.fetch(art));
    }
    if (store.contains(sha)) return;
    if (isActive(sha)) return;
    if (activeCount == 0) {
      _batchTotal = 0;
      _batchDone = 0;
    }
    _batchTotal += 1;
    _jobs[sha] = DownloadJob(sha: sha, phase: DownloadPhase.queued);
    _waiting.add(sha);
    notifyListeners();
    _keep();
    _pump();
  }

  /// Stops a download. A queued job is simply dropped; a running one is
  /// signalled and its partial file is discarded by the client.
  void cancel(String sha) {
    _signals[sha]?.cancel();
    _waiting.remove(sha);
    if (_jobs[sha]?.phase == DownloadPhase.queued) {
      _jobs.remove(sha);
      if (_batchTotal > 0) _batchTotal -= 1;
    }
    _keep();
    notifyListeners();
  }

  /// Clears a failed job so the row stops showing an error.
  void dismiss(String sha) {
    if (_jobs[sha]?.phase == DownloadPhase.failed) {
      _jobs.remove(sha);
      _keep();
      notifyListeners();
    }
  }

  void cancelAll() {
    for (final sha in _jobs.keys.toList()) {
      cancel(sha);
    }
  }

  void _pump() {
    while (_running < maxConcurrent && _waiting.isNotEmpty) {
      // With no connection, only what is here already can go.
      final sha = _online
          ? _waiting.first
          : _waiting.where((s) => _here(s) != null).firstOrNull;
      if (sha == null) return;
      _waiting.remove(sha);
      // Could have been cancelled while waiting.
      if (!_jobs.containsKey(sha)) continue;
      unawaited(_run(sha));
    }
  }

  /// Songs whose copy here could not be used, so they are not tried again and
  /// again with no connection.
  final Set<String> _noCopy = {};

  String? _here(String sha) =>
      _noCopy.contains(sha) ? null : alreadyHere?.call(sha);

  /// Whether [sha] was copied to [path] from what is already here.
  Future<bool> _copyOver(String sha, String path) async {
    final from = _here(sha);
    if (from == null || from == path) return false;
    final part = File('$path.part');
    try {
      await part.parent.create(recursive: true);
      await File(from).copy(part.path);
      await part.rename(path);
      return true;
    } catch (_) {
      // Cleared away meanwhile, or no room: fetch it the ordinary way.
      _noCopy.add(sha);
      try {
        await part.delete();
      } catch (_) {}
      return false;
    }
  }

  Future<void> _run(String sha) async {
    _running++;
    final signal = CancelSignal();
    _signals[sha] = signal;
    _jobs[sha] =
        (_jobs[sha] ?? DownloadJob(sha: sha, phase: DownloadPhase.queued))
            .copyWith(phase: DownloadPhase.running);
    notifyListeners();

    final path = store.newPathFor(sha);
    try {
      if (_here(sha) == null || !await _copyOver(sha, path)) {
        await client.downloadTrack(
          sha,
          path,
          cancel: signal,
          onProgress: (received, total) {
            final job = _jobs[sha];
            if (job == null) return;
            _jobs[sha] = job.copyWith(received: received, total: total);
            _notifyProgress();
          },
        );
      }
      // Done as soon as the song is here: nothing on screen, nor the next
      // download, waits for the list of them to be written. Until it is, the
      // song still counts as wanted, in case the app is closed right now.
      _saving.add(sha);
      unawaited(
        store.add(sha, path).whenComplete(() {
          _saving.remove(sha);
          _keep();
        }),
      );
      _jobs.remove(sha);
      _batchDone += 1;
      onSaved?.call(sha);
    } on DownloadCancelled {
      // Not a failure: the user asked for this. Leave no trace.
      _jobs.remove(sha);
      if (_batchTotal > 0) _batchTotal -= 1;
    } catch (e) {
      if (!_online && !signal.isCancelled) {
        // The connection's doing, not the song's: it waits for it.
        _wait(sha);
        return;
      }
      _jobs[sha] =
          (_jobs[sha] ?? DownloadJob(sha: sha, phase: DownloadPhase.running))
              .copyWith(phase: DownloadPhase.failed, error: e.toString());
    } finally {
      _signals.remove(sha);
      _running--;
      if (!_disposed) {
        _keep();
        notifyListeners();
        _pump();
      }
    }
  }

  @override
  void dispose() {
    // Closing is not cancelling: what was still to come stays written down.
    _disposed = true;
    cancelAll();
    super.dispose();
  }
}

/// Makes the [DownloadManager] reachable from any row without threading it
/// through six screens. Rows rebuild automatically when the manager notifies.
class DownloadScope extends InheritedNotifier<DownloadManager> {
  const DownloadScope({
    super.key,
    required DownloadManager manager,
    required super.child,
  }) : super(notifier: manager);

  static DownloadManager? maybeOf(BuildContext context) {
    return context
        .dependOnInheritedWidgetOfExactType<DownloadScope>()
        ?.notifier;
  }
}
