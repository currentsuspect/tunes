import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:tunes/core/data/sync_bookmark_file.dart';
import 'package:tunes/domain/sync_bookmark.dart';

void main() {
  final at = DateTime.utc(2026, 12, 24, 8);
  SyncBookmark mark() => SyncBookmark(
    server: 'https://box',
    build: '3100',
    integrity: 'abc',
    watermark: at.subtract(const Duration(minutes: 2)),
    fetchedAt: at,
    songs: 2769,
  );
  bool holds({
    String server = 'https://box',
    String build = '3100',
    int songs = 2769,
    Duration later = const Duration(hours: 3),
  }) => mark().holds(
    server: server,
    build: build,
    songs: songs,
    now: at.add(later),
  );

  test('is believed only while the library is the one it was written for', () {
    expect(holds(), isTrue);
    expect(holds(songs: 0), isFalse, reason: 'the database was cleared');
    expect(holds(songs: 2768), isFalse);
    expect(holds(server: 'https://other'), isFalse);
    expect(holds(build: '3101'), isFalse, reason: 'may keep more of a song');
    expect(holds(later: const Duration(days: 1)), isFalse);
    expect(holds(later: const Duration(hours: -1)), isFalse);
  });

  test('survives a restart, and a broken file is no bookmark', () async {
    final dir = await Directory.systemTemp.createTemp('bookmark');
    addTearDown(() => dir.delete(recursive: true));
    final file = SyncBookmarkFile(dir);
    expect(await file.read(), isNull);
    await file.write(mark());
    final kept = await SyncBookmarkFile(dir).read();
    expect(kept!.toJson(), mark().toJson());
    await file.clear();
    expect(await file.read(), isNull);
    await file.clear();
    await File('${dir.path}/synced.json').writeAsString('{"songs": 3');
    expect(await file.read(), isNull);
  });
}
