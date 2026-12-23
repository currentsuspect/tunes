import 'dart:convert';
import 'dart:io';

import 'package:sqlite3/sqlite3.dart';

/// One listen, as Tunes and this program both remember it.
typedef Listen = ({String sha, DateTime at, bool completed});

/// What the Tunes app on this computer knows about the listener.
class Listener {
  Listener({
    this.listens = const [],
    this.playlists = const [],
    this.names = const {},
    this.problem,
  });

  final List<Listen> listens;
  final List<({String id, String name, List<String> shas})> playlists;

  /// What each song the app ever listed is called, so one that came back as a
  /// different file is still the same song.
  final Map<String, ({String title, String act})> names;

  /// Why some of it is missing, when it is.
  final String? problem;

  /// Reads the app's database without ever touching it: a copy is opened, so
  /// an unfinished write lying beside the original stays the app's business.
  static Listener fromApp(File db) {
    if (!db.existsSync()) {
      return Listener(
        problem: 'the Tunes app has not been used on this computer',
      );
    }
    final dir = Directory.systemTemp.createTempSync('radio-link-');
    try {
      final copy = db.copySync('${dir.path}/tunes.db').path;
      for (final beside in ['-journal', '-wal']) {
        final f = File('${db.path}$beside');
        if (f.existsSync()) f.copySync('$copy$beside');
      }
      final d = sqlite3.open(copy);
      try {
        return Listener(
          listens: [
            for (final r in d.select(
              'select sha, started_at, completed from play_events',
            ))
              (
                sha: r['sha'] as String,
                at: DateTime.fromMillisecondsSinceEpoch(r['started_at'] as int),
                completed: r['completed'] == 1,
              ),
          ],
          playlists: [
            for (final p in d.select(
              'select id, sync_id, name from playlists order by updated_at desc',
            ))
              (
                id: 'playlist-${p['sync_id'] ?? p['id']}',
                name: p['name'] as String,
                shas: [
                  for (final i in d.select(
                    'select sha from playlist_items where playlist_id = ? '
                    'order by position',
                    [p['id']],
                  ))
                    i['sha'] as String,
                ],
              ),
          ],
          names: {
            for (final r in d.select(
              'select sha, title, coalesce(primary_artist, artist) act from tracks',
            ))
              r['sha'] as String: (
                title: r['title'] as String,
                act: r['act'] as String,
              ),
          },
        );
      } finally {
        d.dispose();
      }
    } on Exception catch (e) {
      return Listener(problem: 'could not read the Tunes app: $e');
    } finally {
      dir.deleteSync(recursive: true);
    }
  }
}

/// What was heard here. Kept apart from the app's own history, which only the
/// app writes; both count towards what the radio picks.
class Diary {
  Diary(this.file);

  final File file;

  List<Listen> read() {
    if (!file.existsSync()) return const [];
    final out = <Listen>[];
    for (final line in file.readAsLinesSync()) {
      try {
        final j = jsonDecode(line) as Map<String, dynamic>;
        out.add((
          sha: j['sha'] as String,
          at: DateTime.fromMillisecondsSinceEpoch(j['at'] as int),
          completed: j['completed'] as bool,
        ));
      } on Object {
        continue; // a line cut short by a power cut costs that line only
      }
    }
    return out;
  }

  void add(Listen l) {
    file.parent.createSync(recursive: true);
    file.writeAsStringSync(
      '${jsonEncode({'sha': l.sha, 'at': l.at.millisecondsSinceEpoch, 'completed': l.completed})}\n',
      mode: FileMode.append,
      flush: true,
    );
  }
}
