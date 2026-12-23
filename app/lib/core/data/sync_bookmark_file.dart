import 'dart:convert';
import 'dart:io';

import '../../domain/sync_bookmark.dart';

/// Keeps the [SyncBookmark] beside the database. Losing it costs one full
/// fetch, so nothing here is worth failing a sync over.
class SyncBookmarkFile {
  SyncBookmarkFile(Directory dir) : _file = File('${dir.path}/synced.json');

  final File _file;

  Future<SyncBookmark?> read() async {
    try {
      return SyncBookmark.fromJson(jsonDecode(await _file.readAsString()));
    } catch (_) {
      return null;
    }
  }

  Future<void> write(SyncBookmark bookmark) async {
    try {
      final tmp = File('${_file.path}.tmp');
      await tmp.writeAsString(jsonEncode(bookmark.toJson()), flush: true);
      await tmp.rename(_file.path);
    } catch (_) {}
  }

  /// Before the database changes: a phone stopped half way must not believe
  /// the old claim.
  Future<void> clear() async {
    try {
      await _file.delete();
    } catch (_) {}
  }
}
