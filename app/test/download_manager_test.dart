import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:tunes/core/data/art_store.dart';
import 'package:tunes/core/data/download_manager.dart';
import 'package:tunes/core/data/download_store.dart';
import 'package:tunes/core/net/tunes_client.dart';

/// A client whose downloads finish only when the test says so, so queueing and
/// cancellation can be observed rather than raced.
class _FakeClient extends TunesClient {
  _FakeClient() : super('http://test');

  final Map<String, Completer<void>> started = {};
  final Map<String, void Function(int, int)> progressOf = {};
  final Map<String, CancelSignal?> signals = {};

  @override
  Future<void> downloadTrack(
    String sha,
    String path, {
    void Function(int received, int total)? onProgress,
    CancelSignal? cancel,
  }) async {
    signals[sha] = cancel;
    if (onProgress != null) progressOf[sha] = onProgress;
    final gate = Completer<void>();
    started[sha] = gate;
    await gate.future;
    if (cancel != null && cancel.isCancelled) {
      throw const DownloadCancelled();
    }
  }

  void finish(String sha) => started[sha]?.complete();
  void fail(String sha, Object error) => started[sha]?.completeError(error);
}

/// A real async gap. `Future.delayed(Duration.zero)` only drains microtasks,
/// but completing a download writes the index to disk, so the queue needs an
/// actual event-loop turn before the next job starts.
Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 60));

void main() {
  late Directory tmp;
  late DownloadStore store;
  late _FakeClient client;
  late DownloadManager manager;

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('dlmgr');
    store = DownloadStore(tmp);
    client = _FakeClient();
    manager = DownloadManager(client: client, store: store, maxConcurrent: 2);
  });

  tearDown(() async {
    manager.dispose();
    if (await tmp.exists()) await tmp.delete(recursive: true);
  });

  group('a whole burst, as one progress', () {
    test('counts the batch and how much of it is done', () async {
      manager.enqueue('a');
      manager.enqueue('b');
      manager.enqueue('c');
      expect(manager.batchTotal, 3);
      expect(manager.batchDone, 0);

      client.finish('a');
      await settle();
      expect(manager.batchDone, 1);
      expect(manager.batchTotal, 3);
    });

    test(
      'overall progress is finished songs plus the part that has come',
      () async {
        manager.enqueue('a');
        manager.enqueue('b');
        await settle();
        client.progressOf['a']!(50, 100);

        // Half of one song of two.
        expect(manager.overallProgress, closeTo(0.25, 1e-9));
        client.finish('a');
        await settle();
        client.progressOf['b']!(100, 100);
        expect(manager.overallProgress, closeTo(1.0, 1e-9));
      },
    );

    test('is null when nothing is in flight, and a size not known counts for nothing yet', () async {
      expect(manager.overallProgress, isNull);
      manager.enqueue('a');
      await settle();
      client.progressOf['a']!(500, 0); // no content-length
      expect(manager.overallProgress, 0.0);
    });

    test('cancelling a waiting song takes it out of the batch', () async {
      manager.enqueue('a');
      manager.enqueue('b');
      manager.enqueue('c');
      await settle();
      manager.cancel('c'); // still waiting behind the two running
      expect(manager.batchTotal, 2);
    });

    test('a new burst starts from nothing once the last one is over', () async {
      manager.enqueue('a');
      await settle();
      client.finish('a');
      await settle();
      expect(manager.activeCount, 0);

      manager.enqueue('b');
      expect(manager.batchTotal, 1);
      expect(manager.batchDone, 0);
    });

    test('says how many are running, waiting and failed', () async {
      manager.enqueue('a');
      manager.enqueue('b');
      manager.enqueue('c');
      await settle();
      expect(manager.runningCount, 2);
      expect(manager.queuedCount, 1);

      client.fail('a', Exception('nope'));
      await settle();
      expect(manager.failedCount, 1);
    });
  });

  test('progress notifications are thinned, starts and ends are not', () async {
    var notes = 0;
    manager.addListener(() => notes += 1);
    manager.enqueue('a');
    await settle();
    final before = notes;
    for (var i = 1; i <= 200; i++) {
      client.progressOf['a']!(i, 200);
    }
    // Two hundred chunks inside a few milliseconds must not be two hundred
    // rebuilds of every row on screen.
    expect(notes - before, lessThan(10));
  });

  test('a second tap on the same track does not start a second transfer', () {
    manager.enqueue('a');
    manager.enqueue('a');
    expect(client.started.length, 1);
    expect(manager.activeCount, 1);
  });

  test('holds concurrency at the configured limit', () async {
    manager.enqueue('a');
    manager.enqueue('b');
    manager.enqueue('c');
    await settle();
    // Three requested, two in flight: the third waits its turn instead of
    // opening a third socket.
    expect(client.started.keys, containsAll(<String>['a', 'b']));
    expect(client.started.containsKey('c'), isFalse);

    client.finish('a');
    await settle();
    expect(client.started.containsKey('c'), isTrue);
  });

  test('reports real progress, not just busy', () async {
    manager.enqueue('a');
    await settle();
    client.progressOf['a']!(512, 2048);
    expect(manager.jobFor('a')!.progress, closeTo(0.25, 0.0001));
    expect(manager.jobFor('a')!.received, 512);
  });

  test('progress is null rather than invented when size is unknown', () async {
    manager.enqueue('a');
    await settle();
    client.progressOf['a']!(512, 0);
    expect(manager.jobFor('a')!.progress, isNull);
  });

  test('cancelling a queued track drops it without starting it', () async {
    manager.enqueue('a');
    manager.enqueue('b');
    manager.enqueue('c');
    await settle();
    manager.cancel('c');
    expect(manager.jobFor('c'), isNull);
    expect(client.started.containsKey('c'), isFalse);
  });

  test('cancelling a running track signals the client', () async {
    manager.enqueue('a');
    await settle();
    manager.cancel('a');
    expect(client.signals['a']!.isCancelled, isTrue);
  });

  test('a cancelled download leaves no job and is not recorded', () async {
    manager.enqueue('a');
    await settle();
    manager.cancel('a');
    client.finish('a');
    await settle();
    expect(manager.jobFor('a'), isNull);
    expect(store.contains('a'), isFalse);
  });

  test('a failure is kept visible so the row can offer a retry', () async {
    manager.enqueue('a');
    await settle();
    client.fail('a', StateError('boom'));
    await settle();
    final job = manager.jobFor('a');
    expect(job, isNotNull);
    expect(job!.phase, DownloadPhase.failed);
    expect(manager.isActive('a'), isFalse);

    manager.dismiss('a');
    expect(manager.jobFor('a'), isNull);
  });

  test('a completed download is recorded and stops being a job', () async {
    manager.enqueue('a');
    await settle();
    client.finish('a');
    await settle();
    expect(store.contains('a'), isTrue);
    expect(manager.jobFor('a'), isNull);
  });

  test('an already-downloaded track is not queued again', () async {
    await store.add('a', '${tmp.path}/a');
    manager.enqueue('a');
    expect(client.started.containsKey('a'), isFalse);
  });

  test('the cover rides along with the download when one is named', () async {
    final art = _FakeArt(tmp);
    final m = DownloadManager(
      client: client,
      store: store,
      artStore: art,
      maxConcurrent: 2,
    );
    m.enqueue('a', artSha: 'cover-a');
    await settle();
    expect(art.fetched, ['cover-a']);
    m.dispose();
  });

  test(
    'no cover named means no art fetch, and no store means no crash',
    () async {
      final art = _FakeArt(tmp);
      final m = DownloadManager(
        client: client,
        store: store,
        artStore: art,
        maxConcurrent: 2,
      );
      m.enqueue('a');
      await settle();
      expect(art.fetched, isEmpty);
      m.dispose();
      manager.enqueue('b');
      await settle();
      expect(client.started.containsKey('b'), isTrue);
    },
  );

  group('losing the connection and closing the app', () {
    test('nothing starts offline, and what failed goes again', () async {
      manager.enqueue('a');
      manager.enqueue('b');
      manager.enqueue('c');
      await settle();
      client.fail('a', StateError('no route')); // before anyone knew
      await settle();
      expect(manager.jobFor('a')!.phase, DownloadPhase.failed);
      manager.online = false;
      client.fail('b', StateError('no route'));
      client.fail('c', StateError('no route'));
      manager.enqueue('d');
      await settle();
      expect(manager.jobFor('b')!.phase, DownloadPhase.queued);
      expect(client.started.containsKey('d'), isFalse);

      client.started.clear();
      manager.online = true;
      // As long as it takes on a busy machine, up to a limit.
      for (var i = 0; i < 100 && manager.jobs.isNotEmpty; i++) {
        for (final g in client.started.values.toList()) {
          if (!g.isCompleted) g.complete();
        }
        await settle();
      }
      expect(store.shas.toSet(), {'a', 'b', 'c', 'd'});
      expect(manager.jobs, isEmpty);
    });

    test('what was still to come is there after a restart', () async {
      final file = File('${tmp.path}/pending.json');
      DownloadManager make() => DownloadManager(
        client: client,
        store: store,
        maxConcurrent: 1,
        pendingFile: file,
      );
      final m = make();
      m.enqueue('a');
      m.enqueue('b');
      m.enqueue('c');
      m.enqueue('gone');
      await settle();
      client.finish('a');
      await settle();
      m.cancel('c');
      await settle();
      m.dispose();

      final again = make();
      again.restore((sha) => sha == 'gone' ? null : (artSha: null));
      await settle();
      expect(again.jobs.keys, ['b']);
      client.finish('b');
      await settle();
      expect(store.contains('b'), isTrue);
      expect(file.existsSync(), isFalse);
      again.dispose();
    });

    test('songs finishing together leave a list that can be read', () async {
      await Future.wait([
        for (var i = 0; i < 40; i++) store.add('s$i', '${tmp.path}/s$i'),
      ]);
      final again = DownloadStore(tmp);
      await again.load();
      expect(again.shas, hasLength(40));
    });
  });

  group('a song streamed before', () {
    late File cached;
    late DownloadManager m;
    setUp(() async {
      cached = File('${tmp.path}/cache/a');
      await cached.create(recursive: true);
      await cached.writeAsBytes(List.filled(100, 7));
      m = DownloadManager(
        client: client,
        store: store,
        alreadyHere: (sha) => sha == 'a' ? cached.path : null,
      );
    });
    tearDown(() => m.dispose());

    Future<void> until(bool Function() done) async {
      for (var i = 0; i < 60 && !done(); i++) {
        await settle();
      }
    }

    test('is copied, not fetched again, even with no connection', () async {
      m.online = false;
      m.enqueue('b');
      m.enqueue('a');
      await until(() => store.contains('a'));
      expect(File(store.pathFor('a')!).lengthSync(), 100);
      expect(cached.existsSync(), isTrue);
      expect(client.started, isEmpty);
      expect(m.jobFor('b')!.phase, DownloadPhase.queued);
    });

    test('is fetched when its copy has gone, and does not spin', () async {
      await cached.delete();
      m.online = false;
      m.enqueue('a');
      await until(() => client.started['a'] != null);
      client.started.remove('a')!.completeError(StateError('no route'));
      await settle();
      await settle();
      expect(client.started, isEmpty);
      expect(m.jobFor('a')!.phase, DownloadPhase.queued);
      m.online = true;
      await until(() => client.started['a'] != null);
      client.finish('a');
      await until(() => store.contains('a'));
      expect(store.contains('a'), isTrue);
    });
  });

  group('over a real connection', () {
    late HttpServer server;
    late void Function(HttpRequest) answer;
    setUp(() async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((r) => answer(r));
      TunesClient.downloadStall = const Duration(milliseconds: 300);
    });
    tearDown(() async {
      TunesClient.downloadStall = const Duration(seconds: 45);
      await server.close(force: true);
    });

    test('a connection that goes silent fails instead of hanging', () async {
      answer = (r) async {
        r.response.contentLength = 1000;
        r.response.add(List.filled(10, 1));
        await r.response.flush();
      };
      final path = '${tmp.path}/song';
      await expectLater(
        TunesClient('http://127.0.0.1:${server.port}')
            .downloadTrack('song', path)
            .timeout(const Duration(seconds: 5)),
        throwsA(
          isA<TimeoutException>().having(
            (e) => e.duration,
            'the stall, not this test giving up',
            TunesClient.downloadStall,
          ),
        ),
      );
      expect(tmp.listSync(), isEmpty);
    });

    test('a whole song lands under its own name', () async {
      answer = (r) {
        r.response.contentLength = 1000;
        r.response.add(List.filled(1000, 1));
        r.response.close();
      };
      final path = '${tmp.path}/song';
      await TunesClient('http://127.0.0.1:${server.port}')
          .downloadTrack('song', path);
      expect(tmp.listSync().map((f) => f.path), [path]);
      expect(File(path).lengthSync(), 1000);
    });
  });
}

class _FakeArt extends ArtStore {
  _FakeArt(super.dir);

  final List<String> fetched = [];

  @override
  Future<void> fetch(String sha) async {
    fetched.add(sha);
  }
}
