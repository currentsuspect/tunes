import 'dart:convert';

import 'package:drift/drift.dart';

import '../../domain/manifest.dart';
import 'database.dart';

class ManifestStore {
  ManifestStore(this._db);

  final TunesDatabase _db;

  Future<ManifestApplyResult> apply(TunesManifest manifest) async {
    final result = await _apply(manifest);
    await repoint(manifest.pointers);
    return result;
  }

  /// Moves what this phone kept under a copy that is no longer listed onto
  /// the listed copy of the same recording: likes, playlist entries, plays,
  /// edits and the queue. Only unlisted shas are moved, and only to listed
  /// ones, so it is safe to run on every apply. A like or an edit already
  /// held under the listed copy wins over the old one. Returns rows moved.
  Future<int> repoint(Map<String, String> pointers) async {
    if (pointers.isEmpty) return 0;
    return _db.transaction(() async {
      // Nearly every pointer is to a copy this phone never kept anything
      // under, so ask once which ones matter.
      final kept = await _db
          .customSelect(
            'SELECT sha FROM liked_tracks UNION SELECT sha FROM playlist_items '
            'UNION SELECT sha FROM play_events UNION SELECT sha FROM track_edits '
            'UNION SELECT track_sha FROM queue_entries',
          )
          .get();
      final held = {for (final r in kept) r.data.values.first as String?};
      var moved = 0;
      for (final e in pointers.entries) {
        final from = e.key;
        final to = e.value;
        if (from == to || !held.contains(from)) continue;
        moved += await _db.customUpdate(
          'UPDATE OR IGNORE liked_tracks SET sha = ? WHERE sha = ?',
          variables: [Variable(to), Variable(from)],
          updates: {_db.likedTracks},
        );
        await _db.customUpdate(
          'DELETE FROM liked_tracks WHERE sha = ?',
          variables: [Variable(from)],
          updates: {_db.likedTracks},
        );
        moved += await _db.customUpdate(
          'UPDATE playlist_items SET sha = ? WHERE sha = ?',
          variables: [Variable(to), Variable(from)],
          updates: {_db.playlistItems},
        );
        moved += await _db.customUpdate(
          'UPDATE play_events SET sha = ? WHERE sha = ?',
          variables: [Variable(to), Variable(from)],
          updates: {_db.playEvents},
        );
        moved += await _db.customUpdate(
          'UPDATE OR IGNORE track_edits SET sha = ? WHERE sha = ?',
          variables: [Variable(to), Variable(from)],
          updates: {_db.trackEdits},
        );
        await _db.customUpdate(
          'DELETE FROM track_edits WHERE sha = ?',
          variables: [Variable(from)],
          updates: {_db.trackEdits},
        );
        moved += await _db.customUpdate(
          'UPDATE queue_entries SET track_sha = ? WHERE track_sha = ?',
          variables: [Variable(to), Variable(from)],
          updates: {_db.queueEntries},
        );
      }
      return moved;
    });
  }

  Future<ManifestApplyResult> _apply(TunesManifest manifest) async {
    return _db.transaction(() async {
      final existingShas = <String, int?>{};
      final rows = await _db.select(_db.tracks).get();
      for (final r in rows) {
        existingShas[r.sha] = r.addedAt;
      }
      final tracksHeld = {for (final r in rows) r.sha: r};

      var inserted = 0;
      var updated = 0;
      final incomingShas = <String>{};
      // Written together at the end, and only what differs from the row held.
      // Every song used to be written on every sync, each one a round trip to
      // the database's isolate and a scan of the whole search index: seconds
      // of work to change nothing.
      final trackRows = <TracksCompanion>[];
      final releaseInserts = <ReleasesCompanion>[];
      final artistInserts = <ArtistsCompanion>[];
      for (final t in manifest.tracks) {
        incomingShas.add(t.sha);
        final priorAdded = existingShas[t.sha];
        final effectiveAddedAt =
            priorAdded ?? t.addedAt?.millisecondsSinceEpoch;
        final searchText = _buildTrackSearchText(t);
        trackRows.add(
          TracksCompanion.insert(
            sha: t.sha,
            size: Value(t.size),
            codec: Value(t.codec),
            sampleRate: Value(t.sampleRate),
            channels: Value(t.channels),
            bitrate: Value(t.bitrate),
            durationMs: Value(t.durationMs),
            title: Value(t.title),
            artist: Value(t.artist),
            album: Value(t.album),
            year: Value(t.year),
            artSha: Value(t.artSha),
            releaseId: Value(t.releaseId),
            releaseIdsJson: Value(jsonEncode(t.releaseIds)),
            trackNumber: Value(t.trackNumber),
            discNumber: Value(t.discNumber),
            totalTracks: Value(t.totalTracks),
            addedAt: Value(effectiveAddedAt),
            searchText: Value(searchText),
            // v3: embedded tags from the daemon. Stored raw; the
            // local-wins policy lives in the query layer.
            embeddedTitle: Value(t.embeddedTitle),
            embeddedArtist: Value(t.embeddedArtist),
            embeddedAlbum: Value(t.embeddedAlbum),
            embeddedYear: Value(t.embeddedYear),
            // v5: the act, with guests split out, so the artist list can
            // group by it instead of the raw credit string.
            primaryArtist: Value(t.primaryArtist),
            featuredJson: Value(jsonEncode(t.featured)),
            // The words, shared by everyone through the daemon. They were
            // read off the wire and then dropped here, so even a daemon
            // that sent lyrics left every phone without them.
            // A lean manifest carries no words: the ones stored stay,
            // and those whose stamp moved are fetched (staleLyrics).
            lyrics: manifest.lean ? const Value.absent() : Value(t.lyrics),
            lyricsSource: manifest.lean
                ? const Value.absent()
                : Value(t.lyricsSource),
            lyricsRev: manifest.lean
                ? const Value.absent()
                : Value(t.lyricsRev),
          ),
        );
        if (priorAdded == null && effectiveAddedAt != null) {
          inserted++;
        } else if (priorAdded != null) {
          updated++;
        }
      }

      final presentShas = <String>{for (final r in rows) r.sha};
      final toRemove = presentShas.difference(incomingShas);
      final removed = toRemove.length;
      if (toRemove.isNotEmpty) {
        await (_db.delete(
          _db.tracks,
        )..where((t) => t.sha.isIn(toRemove.toList()))).go();
      }

      final incomingReleaseIds = <String>{
        for (final r in manifest.releases) r.id,
      };
      final releaseRows = await _db.select(_db.releases).get();
      final releasesHeld = {for (final r in releaseRows) r.id: r};
      final releasesToRemove = releaseRows
          .map((r) => r.id)
          .where((id) => !incomingReleaseIds.contains(id))
          .toList();
      if (releasesToRemove.isNotEmpty) {
        await (_db.delete(
          _db.releases,
        )..where((r) => r.id.isIn(releasesToRemove))).go();
      }

      final incomingArtistNames = <String>{
        for (final a in manifest.artists) a.name,
      };
      final artistRows = await _db.select(_db.artists).get();
      final artistsHeld = {for (final a in artistRows) a.name: a};
      final artistsToRemove = artistRows
          .map((a) => a.name)
          .where((name) => !incomingArtistNames.contains(name))
          .toList();
      if (artistsToRemove.isNotEmpty) {
        await (_db.delete(
          _db.artists,
        )..where((a) => a.name.isIn(artistsToRemove))).go();
      }

      for (final r in manifest.releases) {
        final searchText = _buildReleaseSearchText(r);
        releaseInserts.add(
          ReleasesCompanion.insert(
            id: r.id,
            title: r.title,
            artist: r.artist,
            year: Value(r.year),
            artSha: Value(r.artSha),
            totalTracks: Value(r.totalTracks),
            type: Value(r.type),
            trackShasJson: Value(jsonEncode(r.trackShas)),
            releaseTracksJson: Value(
              jsonEncode(
                r.tracks
                    .map(
                      (t) => {
                        'sha': t.sha,
                        'trackNumber': t.trackNumber,
                        'discNumber': t.discNumber,
                      },
                    )
                    .toList(),
              ),
            ),
            searchText: Value(searchText),
          ),
        );
      }

      for (final a in manifest.artists) {
        artistInserts.add(
          ArtistsCompanion.insert(
            name: a.name,
            artSha: Value(a.artSha),
            searchText: Value(a.name.toLowerCase()),
            tagsJson: Value(jsonEncode(a.tags)),
            genresJson: Value(
              jsonEncode([for (final g in a.genres) g.toJson()]),
            ),
          ),
        );
      }

      await _db.batch((batch) {
        batch.insertAllOnConflictUpdate(_db.tracks, [
          for (final c in trackRows)
            if (tracksHeld[c.sha.value] case final held
                when held == null || held.copyWithCompanion(c) != held)
              c,
        ]);
        batch.insertAllOnConflictUpdate(_db.releases, [
          for (final c in releaseInserts)
            if (releasesHeld[c.id.value] case final held
                when held == null || held.copyWithCompanion(c) != held)
              c,
        ]);
        batch.insertAllOnConflictUpdate(_db.artists, [
          for (final c in artistInserts)
            if (artistsHeld[c.name.value] case final held
                when held == null || held.copyWithCompanion(c) != held)
              c,
        ]);
      });

      return ManifestApplyResult(
        tracksInserted: inserted,
        tracksUpdated: updated,
        tracksRemoved: removed,
      );
    });
  }

  /// Every song, without lyrics: what the library needs to be drawn.
  ///
  /// Lyrics are most of the table (4.2 MB for 1,961 songs on 24 Oct), and
  /// reading them with everything else made a cold start spend about half a
  /// second in this one query before anything was on screen; without them
  /// it is about 20 ms. [lyricsBySha] fills them in a moment later. Lyrics
  /// someone added on this phone come with the edits, as before.
  Future<List<ManifestTrack>> allTracksNewestFirstSlim({
    int limit = 200000,
  }) async {
    final columns = [
      for (final c in _db.tracks.$columns)
        if (c.name != 'lyrics') c.name,
    ].join(', ');
    final rows = await _db
        .customSelect(
          'SELECT $columns, NULL AS lyrics FROM tracks '
          'ORDER BY added_at DESC, sha DESC LIMIT ?',
          variables: [Variable.withInt(limit)],
          readsFrom: {_db.tracks},
        )
        .get();
    return _rowsToResolvedTracks([
      for (final r in rows) _db.tracks.map(r.data),
    ]);
  }

  /// The songs of a lean [manifest] whose stored words are not the ones it
  /// stamps: new lyrics, changed ones, and ones taken away (no stamp now).
  Future<List<String>> staleLyrics(TunesManifest manifest) async {
    final rows = await _db
        .customSelect('SELECT sha, lyrics_rev FROM tracks')
        .get();
    final stored = {
      for (final r in rows)
        r.read<String>('sha'): r.readNullable<String>('lyrics_rev'),
    };
    return [
      for (final t in manifest.tracks)
        if (stored.containsKey(t.sha) && stored[t.sha] != t.lyricsRev) t.sha,
    ];
  }

  /// Stores a song's fetched words and their stamp.
  Future<void> setLyrics(
    String sha, {
    required String? text,
    required String? source,
    required String? rev,
  }) async {
    await (_db.update(_db.tracks)..where((t) => t.sha.equals(sha))).write(
      TracksCompanion(
        lyrics: Value(text),
        lyricsSource: Value(source),
        lyricsRev: Value(rev),
      ),
    );
  }

  /// The lyrics the slim read left out, by song.
  Future<Map<String, (String, String?)>> lyricsBySha() async {
    final rows = await _db
        .customSelect(
          'SELECT sha, lyrics, lyrics_source FROM tracks '
          'WHERE lyrics IS NOT NULL',
          readsFrom: {_db.tracks},
        )
        .get();
    return {
      for (final r in rows)
        r.read<String>('sha'): (
          r.read<String>('lyrics'),
          r.readNullable<String>('lyrics_source'),
        ),
    };
  }

  Future<List<ManifestTrack>> allTracksNewestFirst({int limit = 200000}) async {
    final rows =
        await (_db.select(_db.tracks)
              ..orderBy([
                (t) => OrderingTerm(
                  expression: t.addedAt,
                  mode: OrderingMode.desc,
                  nulls: NullsOrder.last,
                ),
                (t) => OrderingTerm.desc(t.sha),
              ])
              ..limit(limit))
            .get();
    return _rowsToResolvedTracks(rows);
  }

  Future<List<ManifestRelease>> allReleases({int limit = 200000}) async {
    final rows =
        await (_db.select(_db.releases)
              ..orderBy([
                (r) => OrderingTerm(expression: r.artist),
                (r) => OrderingTerm(expression: r.title),
              ])
              ..limit(limit))
            .get();
    return rows.map(_releaseFromRow).toList();
  }

  Future<List<ManifestArtist>> allArtists({int limit = 200000}) async {
    final rows =
        await (_db.select(_db.artists)
              ..orderBy([(a) => OrderingTerm(expression: a.name)])
              ..limit(limit))
            .get();
    return rows.map(_artistFromRow).toList();
  }

  Future<List<ManifestTrack>> tracksAddedSince(
    DateTime cutoff, {
    int limit = 50,
  }) async {
    final rows =
        await (_db.select(_db.tracks)
              ..where(
                (t) =>
                    t.addedAt.isNotNull() &
                    t.addedAt.isBiggerOrEqualValue(
                      cutoff.millisecondsSinceEpoch,
                    ),
              )
              ..orderBy([(t) => OrderingTerm.desc(t.addedAt)])
              ..limit(limit))
            .get();
    return _rowsToResolvedTracks(rows);
  }

  Future<List<ManifestTrack>> _rowsToResolvedTracks(List<Track> rows) async {
    if (rows.isEmpty) return [];
    final shas = rows.map((r) => r.sha).toList();
    // Batch-load all edits for these tracks in one round trip.
    final editRows = await (_db.select(
      _db.trackEdits,
    )..where((t) => t.sha.isIn(shas))).get();
    final editsBySha = <String, Map<String, String>>{};
    for (final e in editRows) {
      editsBySha.putIfAbsent(e.sha, () => {})[e.field] = e.value;
    }
    return [
      for (final r in rows)
        _applyEdits(_trackFromRow(r), editsBySha[r.sha] ?? const {}),
    ];
  }

  Future<List<SearchHit>> searchTracks(String query, {int limit = 50}) async {
    final q = _sanitize(query);
    if (q.isEmpty) return const [];
    final rows = await _db
        .customSelect(
          '''
      SELECT t.sha, bm25(tracks_fts) AS rank
      FROM tracks_fts
      JOIN tracks t ON t.sha = tracks_fts.sha
      WHERE tracks_fts MATCH ?
      ORDER BY rank
      LIMIT ?
      ''',
          variables: [Variable.withString(q), Variable.withInt(limit)],
          readsFrom: {_db.tracks},
        )
        .get();
    return [
      for (final row in rows)
        SearchHit(sha: row.read<String>('sha'), rank: row.read<double>('rank')),
    ];
  }

  String _sanitize(String q) {
    final lower = q.toLowerCase().trim();
    return lower
        .replaceAll(RegExp(r'[^a-z0-9\s]'), ' ')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
  }

  String _buildTrackSearchText(ManifestTrack t) {
    return [t.title, t.artist, t.album].map((s) => s.toLowerCase()).join(' ');
  }

  String _buildReleaseSearchText(ManifestRelease r) {
    return [r.title, r.artist].map((s) => s.toLowerCase()).join(' ');
  }

  ManifestTrack _trackFromRow(Track row) {
    final releaseIds = (jsonDecode(row.releaseIdsJson) as List)
        .cast<String>()
        .toList();
    final addedAtMs = row.addedAt;
    return ManifestTrack(
      sha: row.sha,
      size: row.size,
      codec: row.codec,
      sampleRate: row.sampleRate,
      channels: row.channels,
      bitrate: row.bitrate,
      durationMs: row.durationMs,
      title: row.title,
      artist: row.artist,
      album: row.album,
      year: row.year,
      artSha: row.artSha,
      releaseId: row.releaseId,
      releaseIds: releaseIds,
      trackNumber: row.trackNumber,
      discNumber: row.discNumber,
      totalTracks: row.totalTracks,
      addedAt: addedAtMs == null
          ? null
          : DateTime.fromMillisecondsSinceEpoch(addedAtMs),
      embeddedTitle: row.embeddedTitle,
      embeddedArtist: row.embeddedArtist,
      embeddedAlbum: row.embeddedAlbum,
      embeddedYear: row.embeddedYear,
      lyrics: row.lyrics,
      lyricsSource: row.lyricsSource,
      primaryArtist: row.primaryArtist,
      featured: (jsonDecode(row.featuredJson) as List).cast<String>(),
    );
  }

  ManifestRelease _releaseFromRow(Release row) {
    final shas = (jsonDecode(row.trackShasJson) as List).cast<String>();
    final tracksJson = (jsonDecode(row.releaseTracksJson) as List).cast<Map>();
    return ManifestRelease(
      id: row.id,
      title: row.title,
      artist: row.artist,
      year: row.year,
      artSha: row.artSha,
      type: row.type,
      totalTracks: row.totalTracks,
      trackShas: shas,
      tracks: [
        for (final t in tracksJson)
          ManifestReleaseTrack(
            sha: t['sha'] as String,
            trackNumber: (t['trackNumber'] as num?)?.toInt(),
            discNumber: (t['discNumber'] as num?)?.toInt(),
          ),
      ],
    );
  }

  static List<String> _tagsFrom(String json) {
    try {
      final v = jsonDecode(json);
      if (v is List) {
        return [
          for (final t in v)
            if (t is String) t,
        ];
      }
    } catch (_) {}
    return const [];
  }

  ManifestArtist _artistFromRow(Artist row) {
    return ManifestArtist(
      name: row.name,
      artSha: row.artSha,
      tags: _tagsFrom(row.tagsJson),
      genres: _genresFrom(row.genresJson),
    );
  }

  static List<ArtistGenre> _genresFrom(String json) {
    try {
      return [
        for (final g in jsonDecode(json) as List<dynamic>)
          ?ArtistGenre.tryParse(g),
      ];
    } catch (_) {
      return const [];
    }
  }

  // --- User edits --------------------------------------------------------

  /// Persist a user edit for a single field. Future syncs won't undo
  /// it. Pass null/empty to clear the edit and revert to the daemon-
  /// supplied (or embedded-tag) value.
  Future<void> setEdit(
    String sha,
    String field,
    String? value, {
    int? editedAt,
  }) async {
    final key = _validateField(field);
    if (value == null || value.isEmpty) {
      await (_db.delete(
        _db.trackEdits,
      )..where((t) => t.sha.equals(sha) & t.field.equals(key))).go();
    } else {
      await _db
          .into(_db.trackEdits)
          .insertOnConflictUpdate(
            TrackEditsCompanion.insert(
              sha: sha,
              field: key,
              value: value,
              editedAt: editedAt ?? DateTime.now().millisecondsSinceEpoch,
            ),
          );
    }
  }

  /// Every title/artist/album/year a listener has corrected here, for account
  /// sync. Lyrics are not among them: those are shared through the daemon.
  Future<List<({String sha, String field, String value, int editedAt})>>
  syncableEdits() async {
    final rows = await (_db.select(
      _db.trackEdits,
    )..where((t) => t.field.isNotValue('lyrics'))).get();
    return [
      for (final r in rows)
        (sha: r.sha, field: r.field, value: r.value, editedAt: r.editedAt),
    ];
  }

  /// Every lyric a listener has typed on this phone, by track.
  Future<Map<String, String>> lyricEdits() async {
    final rows = await (_db.select(
      _db.trackEdits,
    )..where((t) => t.field.equals('lyrics'))).get();
    return {for (final r in rows) r.sha: r.value};
  }

  /// What the daemon says the lyrics are, ignoring this phone's own edit.
  Future<({String? text, String? source})> serverLyrics(String sha) async {
    final row = await (_db.select(
      _db.tracks,
    )..where((t) => t.sha.equals(sha))).getSingleOrNull();
    return (text: row?.lyrics, source: row?.lyricsSource);
  }

  /// Reads all edits for a track in one round trip; cheap because the
  /// edit table is keyed on (sha, field). Returns a map keyed by field.
  Future<Map<String, String>> editsFor(String sha) async {
    final rows = await (_db.select(
      _db.trackEdits,
    )..where((t) => t.sha.equals(sha))).get();
    return {for (final r in rows) r.field: r.value};
  }

  /// Applies the local-wins policy: user edit > embedded tag >
  /// daemon-supplied value. Returns a [ManifestTrack] with the resolved
  /// identity fields, ready for UI display.
  Future<ManifestTrack> trackBySha(String sha) async {
    final row = await (_db.select(
      _db.tracks,
    )..where((t) => t.sha.equals(sha))).getSingleOrNull();
    if (row == null) {
      throw StateError('no track with sha $sha');
    }
    final track = _trackFromRow(row);
    final edits = await editsFor(sha);
    return _applyEdits(track, edits);
  }

  static const _editableFields = {'title', 'artist', 'album', 'year', 'lyrics'};

  String _validateField(String field) {
    if (!_editableFields.contains(field)) {
      throw ArgumentError('non-editable field: $field');
    }
    return field;
  }

  ManifestTrack _applyEdits(ManifestTrack t, Map<String, String> edits) {
    return applyEditsStatic(t, edits);
  }

  /// Public for [QueueStore] which also needs to apply the same
  /// local-wins policy when materialising tracks from its table.
  static ManifestTrack applyEditsStatic(
    ManifestTrack t,
    Map<String, String> edits,
  ) {
    if (edits.isEmpty) return t;
    final hasLyricsEdit = edits.containsKey('lyrics');
    return ManifestTrack(
      sha: t.sha,
      size: t.size,
      codec: t.codec,
      sampleRate: t.sampleRate,
      channels: t.channels,
      bitrate: t.bitrate,
      durationMs: t.durationMs,
      title: edits['title'] ?? t.embeddedTitle ?? t.title,
      artist: edits['artist'] ?? t.embeddedArtist ?? t.artist,
      album: edits['album'] ?? t.embeddedAlbum ?? t.album,
      year: edits['year'] ?? t.embeddedYear ?? t.year,
      artSha: t.artSha,
      releaseId: t.releaseId,
      releaseIds: t.releaseIds,
      trackNumber: t.trackNumber,
      discNumber: t.discNumber,
      totalTracks: t.totalTracks,
      addedAt: t.addedAt,
      embeddedTitle: t.embeddedTitle,
      embeddedArtist: t.embeddedArtist,
      embeddedAlbum: t.embeddedAlbum,
      embeddedYear: t.embeddedYear,
      // Lyrics follow the same user-edit-wins-over-supplied policy as
      // the identity fields. Without this branch, LyricsSheet's Save
      // would persist the edit in TrackEdits but the read-back path
      // would still return the daemon-supplied lyrics — paste looked
      // like a no-op even though it actually wrote.
      lyrics: hasLyricsEdit ? edits['lyrics'] : t.lyrics,
      lyricsSource: hasLyricsEdit ? 'user' : t.lyricsSource,
      // A user who renames the artist has renamed the act too, so the edit
      // wins for grouping as well as display; otherwise the track would keep
      // grouping under the name they just corrected.
      primaryArtist: edits['artist'] ?? t.primaryArtist,
      featured: t.featured,
    );
  }

  /// Public for [QueueStore]. Converts a drift row to a domain
  /// track without applying edits (caller does the edit batch).
  static ManifestTrack rowToTrackStatic(Track row) {
    final releaseIds = (jsonDecode(row.releaseIdsJson) as List)
        .cast<String>()
        .toList();
    final addedAtMs = row.addedAt;
    return ManifestTrack(
      sha: row.sha,
      size: row.size,
      codec: row.codec,
      sampleRate: row.sampleRate,
      channels: row.channels,
      bitrate: row.bitrate,
      durationMs: row.durationMs,
      title: row.title,
      artist: row.artist,
      album: row.album,
      year: row.year,
      artSha: row.artSha,
      releaseId: row.releaseId,
      releaseIds: releaseIds,
      trackNumber: row.trackNumber,
      discNumber: row.discNumber,
      totalTracks: row.totalTracks,
      addedAt: addedAtMs == null
          ? null
          : DateTime.fromMillisecondsSinceEpoch(addedAtMs),
      embeddedTitle: row.embeddedTitle,
      embeddedArtist: row.embeddedArtist,
      embeddedAlbum: row.embeddedAlbum,
      embeddedYear: row.embeddedYear,
      lyrics: row.lyrics,
      lyricsSource: row.lyricsSource,
      primaryArtist: row.primaryArtist,
      featured: (jsonDecode(row.featuredJson) as List).cast<String>(),
    );
  }
}

class ManifestApplyResult {
  const ManifestApplyResult({
    required this.tracksInserted,
    required this.tracksUpdated,
    required this.tracksRemoved,
  });

  final int tracksInserted;
  final int tracksUpdated;
  final int tracksRemoved;
}

class SearchHit {
  const SearchHit({required this.sha, required this.rank});

  final String sha;
  final double rank;
}
