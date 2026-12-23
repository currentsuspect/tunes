import 'dart:io';

/// A small file the app cannot afford to find half-written.
///
/// Written beside itself and moved into place, one write at a time. The list
/// of downloads used to be rewritten where it stood: two songs finishing
/// together, or the app being closed mid-write, could leave it unreadable,
/// and an unreadable list is an empty one.
class IndexFile {
  IndexFile(this.file);

  final File file;
  Future<void> _last = Future<void>.value();
  String? _next;

  /// Resolves once [body], or something newer, is on disk. A failure is
  /// swallowed: the old file is still whole, and the next write tries again.
  Future<void> write(String body) {
    _next = body;
    return _last = _last.then((_) async {
      final now = _next;
      if (now == null) return;
      _next = null;
      try {
        await file.parent.create(recursive: true);
        final tmp = File('${file.path}.tmp');
        await tmp.writeAsString(now);
        await tmp.rename(file.path);
      } catch (_) {}
    });
  }
}
