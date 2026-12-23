import 'dart:math';

import '../../app/lib/core/radio/radio_engine.dart';
import '../../app/lib/core/radio/session.dart';
import '../../app/lib/domain/manifest.dart';
import 'history.dart';

/// Something the dial can stop at: a name and the songs it may play.
class Station {
  Station(this.id, this.name, this.pool);

  final String id;
  final String name;
  final List<ManifestTrack> pool;

  /// Each station listens to itself: what it just played, what was skipped.
  final session = RadioSession()..useMode(RadioMode.drift);
  ManifestTrack? last;
}

/// The stations, and what comes next on each. The choosing is Tunes' own radio
/// (app/lib/core/radio), kept to the songs a station may play.
class Dial {
  Dial(
    this.manifest,
    this.listener, {
    List<Listen> here = const [],
    Random? random,
  }) : _engine = RadioEngine(random: random),
       _random = random ?? Random(),
       bySha = {for (final t in manifest.tracks) t.sha: t} {
    for (final l in [...listener.listens, ...here]) {
      final t = today(l.sha);
      if (t != null)
        _listens.add((sha: t.sha, at: l.at, completed: l.completed));
    }
    _learn();
    stations = _tune();
  }

  /// The fewest songs that make a genre a station, and how many genres get one.
  static const minGenre = 40, maxGenres = 8;

  final TunesManifest manifest;
  final Listener listener;
  final Map<String, ManifestTrack> bySha;
  final RadioEngine _engine;
  final Random _random;
  final _listens = <Listen>[];
  late TasteSnapshot _taste;
  late final List<Station> stations;

  /// The song a remembered file is now: itself, the better copy that took its
  /// place, or the one of the same name by the same act. Null when it is gone.
  ManifestTrack? today(String sha) {
    final direct = bySha[sha] ?? bySha[manifest.pointers[sha]];
    if (direct != null) return direct;
    final was = listener.names[sha];
    return was == null ? null : _byName[_name(was.title, was.act)];
  }

  late final Map<String, ManifestTrack> _byName = {
    for (final t in manifest.tracks) _name(t.title, t.artistKey): t,
  };
  static final _apart = RegExp(r'[^\p{L}\p{N}]+', unicode: true);
  static String _name(String title, String act) =>
      '${title.toLowerCase().replaceAll(_apart, '')}|${act.toLowerCase().replaceAll(_apart, '')}';

  Station? station(String id) => stations.where((s) => s.id == id).firstOrNull;

  void _learn() {
    final now = DateTime.now(),
        week = now.subtract(const Duration(days: 7)),
        year = now.subtract(const Duration(days: 365));
    final plays = <String, int>{},
        skips = <String, int>{},
        recent = <String, int>{};
    for (final l in _listens) {
      final into = l.completed ? plays : skips;
      into[l.sha] = (into[l.sha] ?? 0) + 1;
      if (l.completed && l.at.isAfter(week))
        recent[l.sha] = (recent[l.sha] ?? 0) + 1;
    }
    _taste = TasteSnapshot.build(
      playCounts: plays,
      skipCounts: skips,
      artistTags: {
        for (final a in manifest.artists)
          if (a.tags.isNotEmpty) a.name.toLowerCase(): a.tags,
      },
      artistGenres: _genres,
      affinity: TasteSnapshot.fadedAffinity([
        for (final l in _listens)
          if (l.completed && l.at.isAfter(year)) (sha: l.sha, at: l.at),
      ], now: now),
      recentPlays: recent,
    );
  }

  late final Map<String, List<ArtistGenre>> _genres = {
    for (final a in manifest.artists)
      if (a.genres.isNotEmpty) a.name.toLowerCase(): a.genres,
  };

  List<Station> _tune() {
    final out = [Station('for-you', 'For You', manifest.tracks)];
    for (final p in listener.playlists) {
      final songs = {for (final s in p.shas) ?today(s)}.toList();
      if (songs.isNotEmpty) out.add(Station(p.id, p.name, songs));
    }
    // A kind of music gets its own station when there is enough of it, and the
    // ones listened to most come first. The whole of Hip-Hop would be most of
    // the library, which is what "For You" is for.
    final rooms = <String, List<ManifestTrack>>{};
    for (final t in manifest.tracks) {
      for (final g in (_genres[t.artistKey.toLowerCase()] ?? const []).take(
        2,
      )) {
        rooms.putIfAbsent(g.name, () => []).add(t);
      }
    }
    double loved(List<ManifestTrack> l) =>
        l.fold(0.0, (a, t) => a + _taste.affinityOf(t.sha));
    final kinds =
        [
          for (final e in rooms.entries)
            if (e.value.length >= minGenre &&
                e.value.length < manifest.tracks.length / 2)
              (name: e.key, songs: e.value, loved: loved(e.value)),
        ]..sort(
          (a, b) => b.loved != a.loved
              ? b.loved.compareTo(a.loved)
              : a.name.compareTo(b.name),
        );
    for (final g in kinds.take(maxGenres)) {
      out.add(Station('genre-${g.name.toLowerCase()}', g.name, g.songs));
    }
    return out;
  }

  /// A song that waited here since last time takes its place in the order.
  void waiting(Station s, ManifestTrack t) => s.last = t;

  /// What a station plays next. [not] are songs already waiting somewhere.
  ManifestTrack? next(Station s, {Set<String> not = const {}}) {
    // The first song of the evening: one that is loved, not always the same.
    if (s.last == null) {
      final ranked = [...s.pool.where((t) => !not.contains(t.sha))]
        ..sort(
          (a, b) =>
              _taste.affinityOf(b.sha).compareTo(_taste.affinityOf(a.sha)),
        );
      if (ranked.isEmpty) return null;
      return s.last = ranked[_random.nextInt(min(ranked.length, 40))];
    }
    List<ManifestTrack> left() => [
      for (final t in s.pool)
        if (!not.contains(t.sha) && t.sha != s.last!.sha) t,
    ];
    var pick = _engine.next(
      library: left(),
      session: s.session,
      taste: _taste,
      current: s.last,
    );
    if (pick == null) {
      s.session
          .reset(); // a short playlist where everything was skipped starts over
      pick = _engine.next(
        library: left(),
        session: s.session,
        taste: _taste,
        current: s.last,
      );
    }
    pick ??= s.pool.where((t) => !not.contains(t.sha)).firstOrNull;
    return s.last = pick ?? s.last;
  }

  /// Something that fits among the songs that are [here], and not one just
  /// played: what a station does while the song it chose is still on its way.
  ManifestTrack? meanwhile(Station s, bool Function(ManifestTrack) here) {
    final can = [
      for (final t in s.pool)
        if (t.sha != s.last?.sha &&
            !s.session.wasRecentlyPlayed(t.sha) &&
            here(t))
          t,
    ];
    return _engine.next(
      library: can,
      session: s.session,
      taste: _taste,
      current: s.last,
    );
  }

  /// A song was heard, for this long. The same rule the app uses for a play.
  Listen heard(Station? s, ManifestTrack t, int ms, {DateTime? at}) {
    final done = countsAsPlay(ms, t.durationMs ?? 0);
    if (s != null) done ? s.session.completed(t) : s.session.skipped(t);
    final l = (sha: t.sha, at: at ?? DateTime.now(), completed: done);
    _listens.add(l);
    _learn();
    return l;
  }
}

/// The app's own rule for a play: four minutes, or half the song
/// (app/lib/core/data/play_history.dart).
bool countsAsPlay(int listenedMs, int durationMs) =>
    listenedMs >= 240000 || (durationMs > 0 && listenedMs * 2 >= durationMs);
