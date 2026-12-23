import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:sqlite3/sqlite3.dart';
import 'package:test/test.dart';

import '../../app/lib/domain/manifest.dart';
import '../src/box.dart';
import '../src/history.dart';
import '../src/link.dart';
import '../src/stations.dart';

String sha(int i) => i.toRadixString(16).padLeft(64, '0');

/// 200 songs by 20 acts: 1-5 R&B, 6-10 House, the rest only Hip-Hop.
TunesManifest library() => TunesManifest.fromJson({
  'schema': 4,
  'generatedAt': '2026-12-23T00:00:00.000Z',
  'integrity': 'x',
  'tracks': [
    for (var i = 0; i < 200; i++)
      {
        'sha': sha(i),
        'size': 4,
        'codec': 'flac',
        'durationMs': 180000,
        'title': i == 7 ? 'Tab\there' : 'Song $i',
        'artist': 'Act ${i % 20}',
        'album': 'Album ${i % 20}',
        if (i == 2) 'dupeShas': ['copy'],
        if (i == 3)
          'lyrics':
              '[tunesbeat:drop=1360,67500;break=64000-67500]\n[00:01.00]hey',
      },
  ],
  'releases': <Object>[],
  'artists': [
    for (var a = 0; a < 20; a++)
      {
        'name': 'Act $a',
        'genres': [
          {
            'name': a < 5
                ? 'R&B'
                : a < 10
                ? 'House'
                : 'Hip-Hop',
            'family': 'F${a ~/ 5}',
            'weight': 1,
          },
        ],
      },
  ],
});

void main() {
  late Directory dir;
  setUp(() => dir = Directory.systemTemp.createTempSync('radio-link-test-'));
  tearDown(() => dir.deleteSync(recursive: true));

  Dial dial({
    List<({String id, String name, List<String> shas})> playlists = const [],
    List<Listen> listens = const [],
  }) => Dial(
    library(),
    Listener(playlists: playlists, listens: listens),
    random: Random(1),
  );

  test(
    'the first station is Tunes itself, then the playlists, then kinds of music',
    () {
      final d = dial(
        playlists: [
          (
            id: 'playlist-1',
            name: 'Night drive',
            shas: [sha(1), sha(2), 'gone'],
          ),
          (id: 'playlist-2', name: 'Nothing left of it', shas: ['gone']),
        ],
        listens: [
          for (var i = 0; i < 5; i++)
            (sha: sha(5), at: DateTime.now(), completed: true),
        ],
      );
      expect(
        [for (final s in d.stations) s.name],
        ['For You', 'Night drive', 'House', 'R&B'],
      );
      expect(d.stations[1].pool.length, 2);
    },
  );

  test('a station plays only its own songs, and does not go in circles', () {
    final d = dial(), rnb = d.station('genre-r&b')!, seen = <String>[];
    for (var i = 0; i < 15; i++) {
      final t = d.next(rnb)!;
      expect(rnb.pool, contains(t));
      seen.add(t.sha);
      d.heard(rnb, t, 180000);
    }
    expect(seen.toSet().length, 15);
  });

  test('a skipped song does not come back tonight', () {
    final d = dial(), s = d.stations.first, t = d.next(s)!;
    d.heard(s, t, 5000);
    for (var i = 0; i < 60; i++) {
      final n = d.next(s)!;
      expect(n.sha, isNot(t.sha));
      d.heard(s, n, 180000);
    }
  });

  test('a playlist of one song still plays', () {
    final d = dial(
          playlists: [
            (id: 'p', name: 'One', shas: [sha(1)]),
          ],
        ),
        s = d.station('p')!;
    for (var i = 0; i < 3; i++) {
      final t = d.next(s)!;
      expect(t.sha, sha(1));
      d.heard(s, t, i.isEven ? 1000 : 180000);
    }
  });

  test('a song that came back as another file is still in its playlist', () {
    final d = Dial(
      library(),
      Listener(
        playlists: [
          (id: 'p', name: 'Old', shas: ['before', 'copy', 'never']),
        ],
        names: {
          'before': (title: 'SONG 1', act: 'act 1'),
          'never': (title: 'Lost', act: 'Act 1'),
        },
      ),
    );
    expect([for (final t in d.station('p')!.pool) t.sha], [sha(1), sha(2)]);
  });

  test('a play is a play by the same rule as in the app', () {
    expect(countsAsPlay(89000, 180000), isFalse);
    expect(countsAsPlay(90000, 180000), isTrue);
    expect(countsAsPlay(240000, 900000), isTrue);
  });

  test('the app database is read and left exactly as it was', () {
    final f = File('${dir.path}/tunes.db');
    sqlite3.open(f.path)
      ..execute(
        'create table play_events (sha text, started_at int, completed int)',
      )
      ..execute(
        'create table playlists (id integer primary key, name text, updated_at int, sync_id text)',
      )
      ..execute(
        'create table playlist_items (playlist_id int, sha text, position int)',
      )
      ..execute(
        'create table tracks (sha text, title text, artist text, primary_artist text)',
      )
      ..execute("insert into tracks values ('one', 'Song 1', 'x', 'Act 1')")
      ..execute("insert into play_events values ('a', 5, 1), ('b', 6, 0)")
      ..execute("insert into playlists values (1, 'Mine', 1, null)")
      ..execute(
        "insert into playlist_items values (1, 'two', 1), (1, 'one', 0)",
      )
      ..dispose();
    final beside = File('${f.path}-journal')..writeAsStringSync('not finished');
    final was = f.readAsBytesSync();
    final l = Listener.fromApp(f);
    expect(l.problem, isNull);
    expect(l.listens.map((e) => e.completed), [true, false]);
    expect(l.playlists.single.shas, ['one', 'two']);
    expect(l.names['one'], (title: 'Song 1', act: 'Act 1'));
    expect(f.readAsBytesSync(), was);
    expect(beside.readAsStringSync(), 'not finished');
    expect(Listener.fromApp(File('${dir.path}/none.db')).problem, isNotNull);
  });

  test('the diary survives a line cut short', () {
    final f = File('${dir.path}/d/heard.jsonl');
    Diary(f).add((
      sha: 'a',
      at: DateTime.fromMillisecondsSinceEpoch(9),
      completed: true,
    ));
    f.writeAsStringSync('{"sha":"b","at', mode: FileMode.append);
    expect(Diary(f).read().single.sha, 'a');
  });

  group('over a real connection', () {
    late HttpServer server;
    late Box box;
    var asked = 0;
    Completer<void>? slow; // while set, no song arrives
    setUp(() async {
      asked = 0;
      slow = null;
      server = await HttpServer.bind('127.0.0.1', 0);
      server.listen((r) async {
        asked++;
        if (r.uri.path.endsWith(sha(9))) {
          r.response.statusCode = 404;
        } else {
          await slow?.future;
          r.response.add([1, 2, 3, 4]);
        }
        r.response.close();
      });
      box = Box(
        Uri.parse('http://127.0.0.1:${server.port}'),
        Directory('${dir.path}/c')..createSync(),
        cap: 1000,
      );
    });
    tearDown(() async {
      box.close();
      await server.close(force: true);
    });

    test('the conversation', () async {
      final said = <String>[];
      final diary = Diary(File('${dir.path}/heard.jsonl'));
      final link = Link(box: box, dial: dial(), diary: diary, say: said.add)
        ..introduce();
      expect(said.first, 'hello\t1\tTunes');
      expect(said[1], 'station\tfor-you\tFor You\t200');
      expect(said.last, 'ready');
      expect(
        said,
        contains('song\t${sha(3)}\tSong 3\tAct 3\tAlbum 3\t180000\t1360,67500'),
      );
      expect(
        said,
        contains('song\t${sha(7)}\tTab here\tAct 7\tAlbum 7\t180000\t'),
      );
      said.clear();
      await link.hear('next\tgenre-house');
      final w = said.single.split('\t');
      expect(w.take(2), ['next', 'genre-house']);
      expect(File(w[3]).readAsBytesSync(), [1, 2, 3, 4]);
      await link.hear('heard\tgenre-house\t${w[2]}\t180000');
      expect(diary.read().single.completed, isTrue);
      said.clear();
      await link.hear('play\t${sha(9)}');
      await link.hear('play\tnobody');
      await link.hear('next\tnowhere');
      await link.hear('dance');
      expect(said.every((l) => l.startsWith('sorry\t')), isTrue);
      expect(said.length, 4);
    });

    test(
      'one song waits beside every station, and still does the next time',
      () async {
        final diary = Diary(File('${dir.path}/heard.jsonl'));
        Link open(List<String> said) =>
            Link(box: box, dial: dial(), diary: diary, say: said.add);
        final said = <String>[], one = open(said);
        await one.stock();
        final before = asked, waits = one.waiting.readAsStringSync();
        await one.hear('next\tgenre-house');
        expect(
          waits,
          contains(said.single.split('\t')[2]),
        ); // the one that waited
        await Future<void>.delayed(const Duration(milliseconds: 200));
        expect(asked - before, lessThanOrEqualTo(1));
        final after = one.waiting.readAsStringSync(), two = open([]);
        await two.stock();
        expect(jsonDecode(two.waiting.readAsStringSync()), jsonDecode(after));
      },
    );

    test('while a song is on its way the station plays one it has', () async {
      final said = <String>[], d = dial(), house = d.station('genre-house')!;
      final link = Link(
        box: box,
        dial: d,
        diary: Diary(File('${dir.path}/h.jsonl')),
        say: said.add,
      );
      final has = house.pool.first;
      await box.song(has);
      slow = Completer();
      await link.hear('next\tgenre-house');
      expect(said.single.split('\t')[2], has.sha);
      d.heard(house, has, 180000);
      final wait = link.hear(
        'next\tgenre-house',
      ); // nothing else is here: this one waits
      await Future<void>.delayed(const Duration(milliseconds: 1200));
      expect(said.length, 1);
      slow!.complete();
      await wait;
      expect(said.last, startsWith('next\tgenre-house\t'));
      expect(said.last.split('\t')[2], isNot(has.sha));
    });

    test('a station can be asked for a song that hits', () async {
      final said = <String>[];
      final link = Link(
        box: box,
        dial: dial(),
        diary: Diary(File('${dir.path}/h.jsonl')),
        say: said.add,
      );
      await link.hear('hit\tgenre-r&b'); // only song 3 has a drop
      expect(said.single, startsWith('hit\tgenre-r&b\t${sha(3)}\t'));
      expect(File(said.single.split('\t')[3]).existsSync(), isTrue);
      said.clear();
      final before = asked;
      await link.hear('hit\tgenre-house');
      expect(said.single, startsWith('sorry\thit\tgenre-house\t'));
      expect(asked, before); // and nothing is fetched to find that out
    });

    test('what the box has on this computer needs no turn', () async {
      final near = Directory('${dir.path}/objects/00')
        ..createSync(recursive: true);
      File('${near.path}/${sha(5)}').writeAsBytesSync([1, 2, 3, 4]);
      final b = Box(box.address, box.cache, store: near.parent),
          t = library().tracks;
      expect([b.quick(t[5]), b.quick(t[6])], [true, false]);
      server.close(force: true).ignore();
      slow = Completer();
      final order = <int>[];
      server = await HttpServer.bind('127.0.0.1', 0);
      server.listen((r) async {
        if (r.uri.path.endsWith(sha(6))) await slow!.future;
        r.response.add([1, 2, 3, 4]);
        await r.response.close();
      });
      final c = Box(
        Uri.parse('http://127.0.0.1:${server.port}'),
        box.cache,
        store: near.parent,
      );
      final late = c.song(t[6]).then((_) => order.add(6));
      await c.song(t[5]).then((_) => order.add(5));
      slow!.complete();
      await late;
      expect(order, [5, 6]);
      b.close();
      c.close();
    });

    test(
      'one song is fetched at a time, and the one waited for goes first',
      () async {
        final t = library().tracks, order = <int>[];
        slow = Completer();
        final all = [
          for (final i in [1, 2, 3, 4])
            box.song(t[i], now: i == 4).then((_) => order.add(i)),
        ];
        await Future<void>.delayed(const Duration(milliseconds: 200));
        expect(asked, 1);
        slow!.complete();
        await Future.wait(all);
        expect(order, [1, 4, 2, 3]);
      },
    );

    test(
      'songs are fetched once, kept whole, and the folder stays small',
      () async {
        box = Box(box.address, box.cache, cap: 10);
        final t = library().tracks;
        await Future.wait([box.song(t[0]), box.song(t[0])]);
        await box.song(t[0]);
        expect(asked, 1);
        await expectLater(box.song(t[9]), throwsA(isA<HttpException>()));
        for (final i in [1, 2, 3]) {
          await box.song(t[i], keep: {sha(0)});
        }
        final left = box.cache
            .listSync()
            .map((f) => f.uri.pathSegments.last)
            .toList();
        expect(left.length, 2);
        expect(left, contains('${sha(0)}.flac'));
        expect(left, contains('${sha(3)}.flac'));
      },
    );
  });
}
