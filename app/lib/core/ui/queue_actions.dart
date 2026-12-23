import 'package:flutter/material.dart';

import '../../domain/manifest.dart';
import '../audio/tune_player.dart';
import 'track_actions_sheet.dart';

/// The menu a song row opens on a long press or a right click, the same
/// wherever the row is.
Future<void> showTrackActions(
  BuildContext context, {
  required TunePlayer player,
  required ManifestTrack track,
  Future<void> Function()? onEdit,
}) => TrackActionsSheet.show(
  context,
  track: track,
  onPlayNext: () async => _queue(context, player, track, next: true),
  onAddToQueue: () async => _queue(context, player, track, next: false),
  onEdit: onEdit,
);

void _queue(
  BuildContext context,
  TunePlayer player,
  ManifestTrack track, {
  required bool next,
}) {
  final elsewhere = player.remoteDeviceLabel;
  if (elsewhere == null) {
    next ? player.playNext(track) : player.addToQueue(track);
  }
  if (!context.mounted) return;
  ScaffoldMessenger.maybeOf(context)?.showSnackBar(
    SnackBar(
      content: Text(
        elsewhere != null
            ? 'Music is playing on $elsewhere. Change its queue there.'
            : next
            ? '"${track.title}" will play next'
            : '"${track.title}" added to queue',
      ),
    ),
  );
}
