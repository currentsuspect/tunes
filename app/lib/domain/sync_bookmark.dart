/// What this phone last synced, kept between launches.
///
/// The watermark and the library's fingerprint used to live in memory only,
/// so every launch fetched the whole list again and wrote it all to the
/// database, however little had changed. With them kept, a launch asks
/// /changes first, like every later look does.
///
/// It is a claim about what the database holds, so it is only believed when
/// the database agrees ([holds]): the same number of songs, from the same
/// server, written by the same build (a new build may keep more of each
/// song). The fingerprint does not cover artists, so after a day the list is
/// fetched regardless.
library;

class SyncBookmark {
  const SyncBookmark({
    required this.server,
    required this.build,
    required this.integrity,
    required this.watermark,
    required this.fetchedAt,
    required this.songs,
  });

  final String server;
  final String build;
  final String integrity;
  final DateTime watermark;

  /// When the whole list was last fetched.
  final DateTime fetchedAt;
  final int songs;

  static const kGoodFor = Duration(days: 1);

  bool holds({
    required String server,
    required String build,
    required int songs,
    required DateTime now,
  }) {
    final age = now.difference(fetchedAt);
    return songs > 0 &&
        songs == this.songs &&
        server == this.server &&
        build == this.build &&
        !age.isNegative &&
        age < kGoodFor;
  }

  Map<String, dynamic> toJson() => {
    'server': server,
    'build': build,
    'integrity': integrity,
    'watermark': watermark.toUtc().toIso8601String(),
    'fetchedAt': fetchedAt.toUtc().toIso8601String(),
    'songs': songs,
  };

  /// Null for anything that is not a whole bookmark.
  static SyncBookmark? fromJson(Object? json) {
    if (json is! Map) return null;
    final watermark = DateTime.tryParse('${json['watermark']}');
    final fetchedAt = DateTime.tryParse('${json['fetchedAt']}');
    final server = json['server'];
    final build = json['build'];
    final integrity = json['integrity'];
    final songs = json['songs'];
    if (watermark == null ||
        fetchedAt == null ||
        server is! String ||
        build is! String ||
        integrity is! String ||
        integrity.isEmpty ||
        songs is! int) {
      return null;
    }
    return SyncBookmark(
      server: server,
      build: build,
      integrity: integrity,
      watermark: watermark,
      fetchedAt: fetchedAt,
      songs: songs,
    );
  }
}
