import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:tunes/core/radio/radio_engine.dart';
import 'package:tunes/core/radio/session.dart';
import 'package:tunes/domain/manifest.dart';

ManifestTrack _t(String act, int n, {int seconds = 200, String? title}) =>
    ManifestTrack.fromJson({
      'sha': '$act$n',
      'title': title ?? '$act $n',
      'artist': act,
      'durationMs': seconds * 1000,
    });

void main() {
  final library = [
    for (final act in ['A', 'B', 'C', 'D', 'E', 'F'])
      for (var i = 0; i < 12; i++) _t(act, i),
  ];

  /// How the app does it: the next song is chosen while this one plays, and
  /// the session hears of a song only when it is over.
  List<ManifestTrack> listen(RadioMode mode, int seed, {int songs = 60}) {
    final engine = RadioEngine(random: Random(seed));
    final session = RadioSession()..useMode(mode);
    final out = [library.first];
    for (var i = 0; i < songs; i++) {
      final on = out.last;
      out.add(
        engine.next(
          library: library,
          session: session,
          taste: const TasteSnapshot(),
          current: on,
        )!,
      );
      session.completed(on);
    }
    return out;
  }

  for (final mode in RadioMode.values) {
    test('${mode.label}: rarely two running by one act, never three', () {
      var pairs = 0, all = 0;
      for (var seed = 0; seed < 8; seed++) {
        final heard = listen(mode, seed);
        for (var i = 1; i < heard.length; i++) {
          all++;
          if (heard[i].artist != heard[i - 1].artist) continue;
          pairs++;
          expect(
            i >= 2 && heard[i - 2].artist == heard[i].artist,
            isFalse,
            reason: 'three running',
          );
        }
      }
      expect(pairs / all, lessThan(0.3));
    });
  }

  test('one act is all there is: it still plays', () {
    final only = [for (var i = 0; i < 5; i++) _t('A', i)];
    expect(
      RadioEngine(random: Random(1)).next(
        library: only,
        session: RadioSession(),
        taste: const TasteSnapshot(),
        current: only.first,
      ),
      isNotNull,
    );
  });

  test('skits and intros are left to their records', () {
    final mixed = [
      _t('A', 0),
      _t('B', 0, seconds: 40),
      _t('C', 0, title: 'Phone call (Skit)'),
      _t('D', 0),
    ];
    for (var seed = 0; seed < 30; seed++) {
      final pick = RadioEngine(random: Random(seed)).next(
        library: mixed,
        session: RadioSession(),
        taste: const TasteSnapshot(),
        current: mixed.first,
      );
      expect(pick?.sha, 'D0');
    }
    // With nothing else, something is better than silence.
    expect(
      RadioEngine().next(
        library: [mixed[1]],
        session: RadioSession(),
        taste: const TasteSnapshot(),
      ),
      isNotNull,
    );
  });

  test('putting on other music is not a skip', () {
    final session = RadioSession();
    final before = session.exploration;
    session.left(library.first);
    expect(session.exploration, before);
    expect(session.wasSkipped(library.first.sha), isFalse);
    expect(session.wasRecentlyPlayed(library.first.sha), isTrue);
    session.declined('x');
    expect(session.exploration, before);
    expect(session.wasSkipped('x'), isTrue);
  });
}
