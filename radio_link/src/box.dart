import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

import '../../app/lib/domain/manifest.dart';

/// The songs, fetched from a Tunes box and kept in one folder that never grows
/// past [cap]: what was played longest ago goes first.
class Box {
  Box(this.address, this.cache, {this.cap = 1500 << 20, this.store});

  final Uri address;
  final Directory cache;
  final int cap;

  /// The box's own folder of songs, when the box is this computer: only looked
  /// at, to know which songs it can give at once without asking Telegram.
  final Directory? store;
  final _http = HttpClient()..connectionTimeout = const Duration(seconds: 5);
  final _coming = <String, Future<File>>{};

  /// The library: from the box, or as it was last time when the box is away.
  /// Read on a thread of its own, since it is ten megabytes.
  Future<TunesManifest> library() async {
    final kept = File('${cache.path}/manifest.json');
    cache.createSync(recursive: true);
    try {
      await _get('/manifest', kept);
    } on Exception {
      if (!kept.existsSync()) rethrow;
    }
    final path = kept.path;
    return Isolate.run(
      () => TunesManifest.fromJson(
        jsonDecode(File(path).readAsStringSync()) as Map<String, dynamic>,
      ),
    );
  }

  /// Where a song is on this computer already, whole; null when it is not.
  File? held(ManifestTrack t) {
    final f = File('${cache.path}/${t.sha}.${t.codec ?? 'audio'}');
    return f.existsSync() && (t.size == 0 || f.lengthSync() == t.size)
        ? f
        : null;
  }

  /// Whether a song can be had in a moment.
  bool quick(ManifestTrack t) {
    if (held(t) != null) return true;
    final f = File('${store?.path}/${t.sha.substring(0, 2)}/${t.sha}');
    return store != null && f.existsSync() && f.lengthSync() == t.size;
  }

  /// Where a song is on this computer, once it is here. One is fetched at a
  /// time: the box asks Telegram for two at most, and the other place belongs
  /// to somebody's phone. [now] is for a song somebody is waiting to hear, and
  /// goes before the ones fetched just in case.
  Future<File> song(
    ManifestTrack t, {
    Set<String> keep = const {},
    bool now = false,
  }) {
    final here = held(t);
    if (here != null)
      return Future.value(here..setLastModifiedSync(DateTime.now()));
    if (now) _hurry.add(t.sha);
    return _coming[t.sha] ??= () async {
      // Asked for twice, fetched once. What the box has needs no turn.
      if (quick(t)) {
        try {
          return await _song(t, keep);
        } finally {
          _coming.remove(t.sha);
        }
      }
      final turn = Completer<void>();
      _waiting[t.sha] = turn;
      _call();
      await turn.future;
      try {
        return await _song(t, keep);
      } finally {
        _busy = false;
        _hurry.remove(t.sha);
        _coming.remove(t.sha);
        _call();
      }
    }();
  }

  /// Somebody is waiting for this one now, if it is not here yet.
  void wanted(ManifestTrack t) {
    if (_coming.containsKey(t.sha)) _hurry.add(t.sha);
  }

  final _waiting = <String, Completer<void>>{};
  final _hurry = <String>{};
  var _busy = false;

  void _call() {
    if (_busy || _waiting.isEmpty) return;
    _busy = true;
    final first = _waiting.keys.firstWhere(
      _hurry.contains,
      orElse: () => _waiting.keys.first,
    );
    _waiting.remove(first)!.complete();
  }

  Future<File> _song(ManifestTrack t, Set<String> keep) async {
    final f = File('${cache.path}/${t.sha}.${t.codec ?? 'audio'}');
    await _get('/track/${t.sha}', f);
    _tidy({...keep, t.sha});
    return f;
  }

  Future<void> _get(String path, File to) async {
    final part = File('${to.path}.part');
    try {
      final res = await (await _http.getUrl(
        address.resolve(path),
      )).close().timeout(const Duration(seconds: 60));
      if (res.statusCode != 200) {
        await res.drain<void>();
        throw HttpException('$path answered ${res.statusCode}');
      }
      final out = part.openWrite();
      try {
        await out.addStream(res.timeout(const Duration(seconds: 30)));
      } finally {
        await out.close();
      }
      if (res.contentLength >= 0 && part.lengthSync() != res.contentLength) {
        throw HttpException('$path was cut short');
      }
      part.renameSync(to.path); // whole, or not there at all
    } finally {
      if (part.existsSync()) part.deleteSync();
    }
  }

  void _tidy(Set<String> keep) {
    final songs = [
      for (final f in cache.listSync().whereType<File>())
        if (_isSong.hasMatch(f.uri.pathSegments.last))
          (file: f, stat: f.statSync()),
    ]..sort((a, b) => a.stat.modified.compareTo(b.stat.modified));
    var total = songs.fold(0, (a, s) => a + s.stat.size);
    for (final s in songs) {
      if (total <= cap) return;
      if (keep.contains(s.file.uri.pathSegments.last.split('.').first))
        continue;
      s.file.deleteSync();
      total -= s.stat.size;
    }
  }

  static final _isSong = RegExp(r'^[0-9a-f]{64}\.[a-z0-9]+$');

  void close() => _http.close(force: true);
}
