import 'dart:async';
import 'dart:convert';
import 'dart:io';

import '../../app/lib/domain/manifest.dart';
import 'box.dart';
import 'history.dart';
import 'stations.dart';

typedef _Fetched = ({ManifestTrack song, File file});

/// The conversation, one line at a time, words set apart by tabs. It is
/// written down in README.md; whoever is asking may be any program.
class Link {
  Link({
    required this.box,
    required this.dial,
    required this.diary,
    required this.say,
  });

  final Box box;
  final Dial dial;
  final Diary diary;
  final void Function(String) say;

  /// Which song waits at each station, kept so that it still does next time.
  File get waiting => File('${diary.file.parent.path}/waiting.json');

  final _next = <String, Future<_Fetched>>{}; // on its way, or here already
  final _chosen = <String, ManifestTrack>{};
  var _before = const <String, dynamic>{}; // what waited last time

  static const pause = Duration(seconds: 2);

  /// How long a station may be quiet before it plays something it has.
  static const patience = Duration(milliseconds: 900);

  static final _drop = RegExp(r'\[tunesbeat:[^\]]*?drop=([0-9,]+)');
  static final _gaps = RegExp(r'[\t\r\n]+');

  static String line(List<Object?> words) =>
      words.map((w) => '${w ?? ''}'.replaceAll(_gaps, ' ').trim()).join('\t');

  static String? _drops(ManifestTrack t) =>
      _drop.firstMatch(t.lyrics ?? '')?.group(1);

  /// Whether a song hits somewhere with room for a few seconds before it, and
  /// for some music after it.
  static bool hits(ManifestTrack t) =>
      _drops(t)
          ?.split(',')
          .map(int.tryParse)
          .any(
            (d) => d != null && d >= 5000 && d + 15000 < (t.durationMs ?? 0),
          ) ??
      false;

  void introduce() {
    say(line(['hello', 1, 'Tunes']));
    for (final s in dial.stations) {
      say(line(['station', s.id, s.name, s.pool.length]));
    }
    for (final t in dial.manifest.tracks) {
      // Last, where it hits, in milliseconds (tunesd beats.ts)
      final drops = _drops(t);
      say(
        line([
          'song',
          t.sha,
          t.title,
          t.artist,
          t.album,
          t.durationMs ?? 0,
          drops,
        ]),
      );
    }
    say('ready');
  }

  Future<void> hear(String said) async {
    final w = said.split('\t');
    try {
      switch (w) {
        case ['next', final id]:
          await _answer(id);
        case ['hit', final id]:
          final (song: t, :file) = await _hit(id);
          say(line(['hit', id, t.sha, file.path]));
        case ['play', final sha]:
          final t = dial.bySha[sha];
          if (t == null) throw StateError('there is no such song');
          say(line(['play', sha, (await box.song(t, now: true)).path]));
        case ['heard', final id, final sha, final ms]:
          final t = dial.bySha[sha], long = int.tryParse(ms);
          if (t != null && long != null && long > 0) {
            diary.add(dial.heard(dial.station(id), t, long));
          }
        default:
          throw StateError('not understood');
      }
    } on Object catch (e) {
      say(line(['sorry', w.first, w.length > 1 ? w[1] : '', e]));
    }
  }

  Future<void> _answer(String id) async {
    final s = dial.station(id);
    if (s == null) throw StateError('there is no such station');
    unawaited(_prepare(s));
    if (_chosen[id] case final t?) box.wanted(t);
    final coming = _next[id]!;
    final r = await Future.any<_Fetched?>([
      coming,
      Future.delayed(patience, () => null),
    ]);
    if (r == null) {
      // Not here yet. A radio is never silent if it can help it.
      final waits = {for (final c in _chosen.values) c.sha};
      final t = dial.meanwhile(
        s,
        (t) => !waits.contains(t.sha) && box.quick(t),
      );
      if (t != null) {
        dial.waiting(s, t);
        return say(
          line(['next', id, t.sha, (await box.song(t, now: true)).path]),
        );
      }
    }
    final _Fetched got;
    try {
      got = r ?? await coming;
    } finally {
      if (identical(_next[id], coming)) {
        unawaited(_next.remove(id)?.then((_) {}, onError: (_) {}));
        _chosen.remove(id);
      }
    }
    say(line(['next', id, got.song.sha, got.file.path]));
    unawaited(_prepare(s)); // the one after it, while this one plays
  }

  /// A song with a drop, to be kept for a moment that deserves one. First from
  /// what can be had at once; only when there is none is one fetched.
  Future<_Fetched> _hit(String id) async {
    final s = dial.station(id);
    if (s == null) throw StateError('there is no such station');
    final waits = {for (final c in _chosen.values) c.sha};
    bool fits(ManifestTrack t) => hits(t) && !waits.contains(t.sha);
    final t =
        dial.meanwhile(s, (t) => fits(t) && box.quick(t)) ??
        dial.meanwhile(s, fits);
    if (t == null) throw StateError('nothing here hits');
    return (song: t, file: await box.song(t));
  }

  Future<void> _prepare(Station s, [ManifestTrack? first]) async {
    if (_next.containsKey(s.id)) return;
    final f = _next[s.id] = _fetch(s, first);
    try {
      await f;
      waiting.parent.createSync(recursive: true);
      waiting.writeAsStringSync(
        jsonEncode({
          ..._before,
          for (final e in _chosen.entries) e.key: e.value.sha,
        }),
      );
    } on Object {
      if (identical(_next[s.id], f))
        unawaited(_next.remove(s.id)?.then((_) {}, onError: (_) {}));
    }
  }

  Future<_Fetched> _fetch(Station s, [ManifestTrack? first]) async {
    // A song the box cannot give right now is passed over, once, and without
    // haste: it may be busy with somebody else.
    Object? why;
    for (var tries = 0; tries < 2; tries++) {
      final t = tries == 0 && first != null
          ? first
          : dial.next(s, not: {for (final c in _chosen.values) c.sha});
      if (t == null) break;
      _chosen[s.id] = t;
      try {
        final keep = {for (final c in _chosen.values) c.sha};
        return (song: t, file: await box.song(t, keep: keep));
      } on Exception catch (e) {
        why = e;
        await Future<void>.delayed(pause);
      }
    }
    _chosen.remove(s.id);
    throw StateError('${why ?? 'nothing to play'}');
  }

  /// Puts one song beside every station, one after another so the box is never
  /// hurried, starting with what waited there when this program last closed.
  Future<void> stock() async {
    try {
      _before = jsonDecode(waiting.readAsStringSync()) as Map<String, dynamic>;
    } on Object {
      // the first time, or not readable: nothing waits
    }
    for (final s in dial.stations) {
      final t = dial.bySha[_before[s.id]];
      final fits = t != null && s.pool.contains(t);
      if (fits) dial.waiting(s, t);
      await _prepare(s, fits ? t : null);
    }
  }
}
