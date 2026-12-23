import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:tunes/core/data/gets.dart';
import 'package:tunes/core/net/tunes_client.dart';
import 'package:tunes/domain/soulseek.dart';

class _Box extends TunesClient {
  _Box() : super('http://test');
  List<GetJob> jobs = const [];

  @override
  Future<GetJob> soulseekGet({
    required String title,
    required String artist,
    String? album,
    int? durationMs,
    String? release,
    FoundSong? copy,
  }) async =>
      GetJob(id: 'old', title: title, artist: artist, state: GetState.queued);

  @override
  Future<List<GetJob>> soulseekJobs({int? days}) async => jobs;
}

/// Answers only when told to.
class _SlowBox extends _Box {
  final asked = <Completer<List<GetJob>>>[];

  @override
  Future<List<GetJob>> soulseekJobs({int? days}) {
    asked.add(Completer());
    return asked.last.future;
  }
}

void main() {
  test(
    'follows a song across a box restart, by song when the id is new',
    () async {
      final box = _Box();
      var landed = 0;
      final g = GetsController(client: box, onLanded: () => landed++);
      await g.get(null, title: 'In Need', artist: 'Skyte');
      box.jobs = const [
        GetJob(
          id: 'new',
          title: 'In Need',
          artist: 'Skyte',
          state: GetState.done,
          sha: 'abc',
        ),
      ];
      await Future<void>.delayed(const Duration(milliseconds: 2100));
      expect(g.jobFor('Skyte', 'In Need')?.state, GetState.done);
      expect(landed, 1);
      g.dispose();
    },
  );

  test('a get the box no longer knows shows as failed, not forever', () async {
    final box = _Box();
    final g = GetsController(client: box, onLanded: () {});
    await g.get(null, title: 'In Need', artist: 'Skyte');
    box.jobs = const [];
    await Future<void>.delayed(const Duration(milliseconds: 2100));
    expect(g.jobFor('Skyte', 'In Need')?.state, GetState.failed);
    g.dispose();
  });

  test('a slow box is asked once at a time, and a song lands once', () async {
    final box = _SlowBox();
    var landed = 0;
    final g = GetsController(client: box, onLanded: () => landed++);
    await g.get(null, title: 'In Need', artist: 'Skyte');
    GetJob at(GetState s) =>
        GetJob(id: 'old', title: 'In Need', artist: 'Skyte', state: s);
    await Future<void>.delayed(const Duration(milliseconds: 4300));
    expect(box.asked, hasLength(1));
    box.asked.first.complete([at(GetState.done)]);
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(g.jobFor('Skyte', 'In Need')?.state, GetState.done);
    expect(landed, 1);
    g.dispose();
  });

  test('a check that finds nothing new tells no one', () async {
    final box = _Box();
    final g = GetsController(client: box, onLanded: () {});
    box.jobs = const [
      GetJob(
        id: 'a',
        title: 'Wings',
        artist: 'Little Mix',
        state: GetState.done,
      ),
    ];
    await g.refreshRecent();
    var told = 0;
    g.addListener(() => told++);
    await g.refreshRecent();
    await g.refreshRecent();
    expect(told, 0);
    box.jobs = const [
      GetJob(
        id: 'b',
        title: 'Touch',
        artist: 'Little Mix',
        state: GetState.done,
      ),
      GetJob(
        id: 'a',
        title: 'Wings',
        artist: 'Little Mix',
        state: GetState.done,
      ),
    ];
    await g.refreshRecent();
    expect(told, 1);
    g.dispose();
  });
}
