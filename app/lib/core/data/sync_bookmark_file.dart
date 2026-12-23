import 'dart:convert';
import 'dart:io';

import '../../domain/sync_bookmark.dart';

/// Keeps the [SyncBookmark] beside the database. Losing it costs one full
/// fetch, so nothing here is worth failing a sync over. A couple of hundred
/// bytes, so read and written in place.
class SyncBookmarkFile {
  SyncBookmarkFile(Directory dir) : _file = File('${dir.path}/synced.json');

  final File _file;

  SyncBookmark? read() {
    try {
      return SyncBookmark.fromJson(jsonDecode(_file.readAsStringSync()));
    } catch (_) {
      return null;
    }
  }

  void write(SyncBookmark bookmark) {
    try {
      final tmp = File('${_file.path}.tmp');
      tmp.writeAsStringSync(jsonEncode(bookmark.toJson()));
      tmp.renameSync(_file.path);
    } catch (_) {}
  }

  /// Before the database changes: a phone stopped half way must not believe
  /// the old claim.
  void clear() {
    try {
      _file.deleteSync();
    } catch (_) {}
  }
}
