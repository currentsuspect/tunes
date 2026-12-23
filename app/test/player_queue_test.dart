import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_kit/media_kit.dart';
import 'package:tunes/core/audio/tune_player.dart';
import 'package:tunes/core/sync/connect_player.dart';
import 'package:tunes/core/sync/now_sync.dart';
import 'package:tunes/domain/manifest.dart';

/// What the listener would hear: the decoder's own playlist, which used to
/// disagree with the queue the app showed.
class _Decoder implements Player {
  List<String> playlist = [];
  int at = 0;
  final _playlist = StreamController<Playlist>.broadcast();
  final _position = StreamController<Duration>.broadcast();
  final _completed = StreamController<bool>.broadcast();

  /// The last entry finished.
  void runOut() => _completed.add(true);
  int opened = 0;

  /// The song on has been going for a little while.
  void hear() => _position.add(const Duration(seconds: 2));

  @override
  late final PlayerStream stream = _Streams(
    _playlist.stream,
    _position.stream,
    _completed.stream,
  );

  /// The decoder moves on by itself.
  void advance() {
    at++;
    _playlist.add(Playlist([for (final u in playlist) Media(u)], index: at));
  }

  @override
  Future<void> open(Playable playable, {bool play = true}) async {
    await null;
    opened++;
    final p = playable as Playlist;
    playlist = [for (final m in p.medias) m.uri];
    at = p.index;
  }

  @override
  Future<void> add(Media media) async {
    await null;
    playlist.add(media.uri);
  }

  @override
  Future<void> remove(int index) async {
    await null;
    if (index == at) fail('removed the song that is playing');
    playlist.removeAt(index);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => Future<void>.value();
}

class _Streams implements PlayerStream {
  _Streams(this.playlist, this.position, this.completed);
  @override
  final Stream<Playlist> playlist;
  @override
  Stream<bool> get playing => const Stream.empty();
  @override
  final Stream<bool> completed;
  @override
  final Stream<Duration> position;
  @override
  Stream<Duration> get duration => const Stream.empty();
  @override
  Stream<String> get error => const Stream.empty();
  @override
  dynamic noSuchMethod(Invocation invocation) => const Stream<Never>.empty();
}

ManifestTrack _t(String id) => ManifestTrack.fromJson({
  'sha': id,
  'title': id,
  'artist': id.substring(0, 1),
  'album': 'x',
  'codec': 'flac',
  'size': 1,
  'durationMs': 180000,
});

void main() {
  late _Decoder decoder;
  late MediaKitTunePlayer player;
  final old = [for (var i = 0; i < 6; i++) _t('old$i')];
  final artist = [for (var i = 0; i < 6; i++) _t('artist$i')];
  List<String> shown() => [for (final t in player.queue) t.sha];
  Future<void> settle() =>
      Future<void>.delayed(const Duration(milliseconds: 60));

  setUp(() {
    decoder = _Decoder();
    MediaKitTunePlayer.usePeer(decoder);
    player = MediaKitTunePlayer(
      trackUriFor: (t) => 'https://x/${t.sha}',
      // Signing the songs is a round trip.
      prepareQueue: (_) =>
          Future<void>.delayed(const Duration(milliseconds: 5)),
    );
  });

  void agree() => expect(decoder.playlist, [
    for (final s in shown()) 'https://x/$s',
  ], reason: 'what is heard and what is shown are one queue');

  test(
    "an artist's Shuffle plays that artist, whatever was on before",
    () async {
      player.playQueue(old, 1);
      await settle();
      // What the Shuffle buttons are given: the player that may be a remote.
      ConnectPlayer(
        local: player,
        remote: RemoteNow(),
        resolve: (_) => null,
        serverNow: () => 1,
        send: (_) async => true,
      ).shufflePlay(artist);
      await settle();
      expect(shown().toSet(), {for (final t in artist) t.sha});
      expect(player.shuffle, isTrue);
      agree();
    },
  );

  test('a second list chosen while the first is still opening wins', () async {
    var first = true;
    player.prepareQueue = (_) {
      final wait = first ? 30 : 1;
      first = false;
      return Future<void>.delayed(Duration(milliseconds: wait));
    };
    player.playQueue(old, 0);
    player.playQueue(artist, 0);
    await settle();
    agree();
    expect(shown().first, 'artist0');
  });

  test(
    'shuffle turned on while a list is opening still reaches the ear',
    () async {
      player.playQueue(artist, 0);
      player.setShuffle(true);
      await settle();
      agree();
    },
  );

  test('Play next is next, and Add to queue is last', () async {
    player.playQueue(old, 1);
    await settle();
    player.playNext(_t('next'));
    player.addToQueue(_t('last'));
    await settle();
    expect(shown(), [
      'old0',
      'old1',
      'next',
      'old2',
      'old3',
      'old4',
      'old5',
      'last',
    ]);
    expect(player.current?.sha, 'old1');
    agree();
  });

  test('a song played next stays next when shuffle is turned off', () async {
    player.shufflePlay(old);
    await settle();
    player.playNext(_t('next'));
    await settle();
    expect(shown()[1], 'next');
    player.setShuffle(false);
    await settle();
    expect(shown()[1], 'next');
    agree();
  });

  test(
    'with nothing on, Play next plays and Add to queue only waits',
    () async {
      player.addToQueue(_t('one'));
      await settle();
      expect(shown(), ['one']);
      expect(player.playing, isFalse);
      MediaKitTunePlayer.usePeer(decoder = _Decoder());
      player = MediaKitTunePlayer(trackUriFor: (t) => 'https://x/${t.sha}');
      player.playNext(_t('two'));
      await settle();
      expect(player.playing, isTrue);
      agree();
    },
  );

  test('moving, removing and clearing what is to come', () async {
    player.playQueue(old, 1);
    await settle();
    player.setUpcoming([old[5], old[2]]);
    await settle();
    expect(shown(), ['old0', 'old1', 'old5', 'old2']);
    agree();
    player.setUpcoming(const []);
    await settle();
    expect(shown(), ['old0', 'old1']);
    agree();
  });

  test(
    'a song that starts while the queue is being changed is not cut off',
    () async {
      player.playQueue(old, 0);
      await settle();
      player.playNext(_t('next'));
      decoder.advance();
      await settle();
      expect(decoder.playlist[decoder.at], 'https://x/old1');
    },
  );

  test("an artist's songs come round again and the radio stays out", () async {
    var asked = 0;
    player.onQueueEnded = (_) async {
      asked++;
      return _t('radio');
    };
    player.shufflePlay(artist, goRound: true);
    await settle();
    for (var i = 0; i < 6; i++) {
      player.next();
      if (i < 5) decoder.advance();
      await settle();
    }
    expect(asked, 0);
    expect(shown().length, 12);
    expect(shown().sublist(6).toSet(), {for (final t in artist) t.sha});
    expect(shown()[6], isNot(shown()[5]));
    expect(player.index, 6);
    agree();
  });

  test('one song, or any other list, still hands over to the radio', () async {
    player.onQueueEnded = (_) async => _t('radio');
    player.shufflePlay([artist.first], goRound: true);
    await settle();
    player.next();
    await settle();
    expect(shown(), ['artist0', 'radio']);
    player.playQueue([old.first], 0);
    await settle();
    player.next();
    await settle();
    expect(shown(), ['old0', 'radio']);
  });

  test('tapping a song just moved into place plays that song', () async {
    player.playQueue(old, 0);
    await settle();
    player.playNext(_t('next'));
    player.playAt(1);
    await settle();
    expect(player.current?.sha, 'next');
    expect(decoder.playlist[decoder.at], 'https://x/next');
    agree();
  });

  group('the radio lines up the next song', () {
    late int asked;
    setUp(() {
      asked = 0;
      player.onQueueEnded = (_) async => _t('radio${asked++}');
    });
    Future<void> hear() async {
      decoder.hear();
      await settle();
    }

    test(
      'while the last one plays, and it follows without reopening',
      () async {
        player.playQueue(old, 4);
        await settle();
        await hear();
        expect(asked, 0, reason: 'the queue has a song to come');
        decoder.advance();
        await settle();
        await hear();
        await hear();
        expect(asked, 1);
        expect(player.radioNext?.sha, 'radio0');
        agree();
        decoder.advance();
        await settle();
        expect(player.current?.sha, 'radio0');
        expect(player.radioNext, isNull);
        expect(decoder.opened, 1, reason: 'no reopening, so no gap');
        await hear();
        expect(player.radioNext?.sha, 'radio1');
      },
    );

    test('what the listener queues goes first', () async {
      player.playQueue([old.first], 0);
      await settle();
      await hear();
      player.addToQueue(_t('mine'));
      await settle();
      expect(shown(), ['old0', 'mine']);
      await hear();
      expect(shown(), ['old0', 'mine']);
      agree();
    });

    test('taking its pick out asks for another and says which', () async {
      final refused = <String>[];
      player.onPickDeclined = (t) => refused.add(t.sha);
      player.playQueue([old.first], 0);
      await settle();
      await hear();
      player.setUpcoming(const []);
      await settle();
      await hear();
      expect(refused, ['radio0']);
      expect(player.radioNext?.sha, 'radio1');
      agree();
      // A changed setting is not the listener refusing the song.
      player.radioChanged();
      await hear();
      expect(refused, ['radio0']);
      expect(player.radioNext?.sha, 'radio2');
    });

    test('with repeat on it stays out', () async {
      player.playQueue([old.first], 0);
      await settle();
      await hear();
      player.setRepeat(PlaybackRepeat.all);
      await hear();
      expect(shown(), ['old0']);
    });

    test('a pick that comes back after the music changed is dropped', () async {
      final slow = Completer<ManifestTrack?>();
      player.onQueueEnded = (_) => slow.future;
      player.playQueue([old.first], 0);
      await settle();
      decoder.hear();
      await Future<void>.delayed(Duration.zero);
      player.playQueue(artist, 0);
      slow.complete(_t('late'));
      await settle();
      expect(shown(), isNot(contains('late')));
      agree();
    });

    test("an artist's next round is there before the last song ends", () async {
      player.shufflePlay(artist, goRound: true);
      await settle();
      for (var i = 0; i < 5; i++) {
        decoder.advance();
        await settle();
      }
      await hear();
      expect(shown().length, 12);
      expect(asked, 0);
      agree();
    });
  });

  test('a change of music can be told from a skip', () async {
    player.playQueue(old, 0);
    await settle();
    final lists = player.listsPlayed;
    player.next();
    player.playNext(_t('next'));
    await settle();
    expect(player.listsPlayed, lists);
    player.playQueue(artist, 0);
    expect(player.listsPlayed, isNot(lists));
  });

  for (final (how, go) in [
    ('Next is pressed', () => player.next()),
    ('the song ends', () => decoder.runOut()),
  ]) {
    test('$how before a queued song has reached the decoder', () async {
      player.playQueue([old.first], 0);
      await settle();
      player.playNext(_t('next'));
      go();
      await settle();
      expect(player.current?.sha, 'next');
      expect(decoder.playlist[decoder.at], 'https://x/next');
      agree();
    });
  }
}
