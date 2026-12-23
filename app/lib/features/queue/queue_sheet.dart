import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../../core/audio/tune_player.dart';
import '../../core/theme/tokens.dart';
import '../../core/ui/radio_modes.dart';
import '../../core/ui/generated_artwork.dart';
import '../../domain/manifest.dart';

/// The queue as the player has it: what played, dimmed, what is on, and what
/// is still to come, which can be moved, removed or cleared.
///
/// It reads and changes the player itself. It used to edit the stored copy of
/// the queue, which the player only reads at launch, so nothing done here
/// changed what played next.
class QueueSheet extends StatefulWidget {
  const QueueSheet({super.key, required this.player});

  final TunePlayer player;

  static Future<void> show(BuildContext context, {required TunePlayer player}) {
    return showModalBottomSheet<void>(
      context: context,
      backgroundColor: Tones.surface,
      isScrollControlled: true,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(
          top: Radius.circular(RadiusTokens.card),
        ),
      ),
      builder: (_) => QueueSheet(player: player),
    );
  }

  @override
  State<QueueSheet> createState() => _QueueSheetState();
}

class _QueueSheetState extends State<QueueSheet> {
  static const _rowHeight = 68.0;

  List<ManifestTrack> _queue = const [];
  int _index = -1;
  bool _shownCurrent = false;

  @override
  void initState() {
    super.initState();
    _queue = widget.player.queue;
    _index = widget.player.index;
    widget.player.addListener(_onPlayer);
  }

  @override
  void dispose() {
    widget.player.removeListener(_onPlayer);
    super.dispose();
  }

  /// The player speaks several times a second; only a different queue or song
  /// is worth drawing.
  void _onPlayer() {
    final p = widget.player;
    if (p.index == _index && listEquals(p.queue, _queue)) return;
    setState(() {
      _queue = p.queue;
      _index = p.index;
    });
  }

  /// Opens at the song on, not at the top of what has already played.
  void _showCurrent(ScrollController c) {
    if (_shownCurrent) return;
    _shownCurrent = true;
    if (_index < 1) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!c.hasClients) return;
      c.jumpTo(min(_index * _rowHeight, c.position.maxScrollExtent));
    });
  }

  @override
  Widget build(BuildContext context) {
    final player = widget.player;
    final editable = player.remoteDeviceLabel == null;
    final seen = <String, int>{};
    final keys = [
      for (final t in _queue)
        ValueKey('${t.sha}-${seen[t.sha] = (seen[t.sha] ?? 0) + 1}'),
    ];
    return DraggableScrollableSheet(
      initialChildSize: 0.85,
      minChildSize: 0.4,
      maxChildSize: 0.95,
      expand: false,
      builder: (context, scrollController) {
        _showCurrent(scrollController);
        return SafeArea(
          child: Column(
            children: [
              _Header(
                onClose: () => Navigator.of(context).pop(),
                onClear: !editable || player.upcoming.isEmpty
                    ? null
                    : () => player.setUpcoming(const []),
              ),
              Divider(height: 1, thickness: 0.5, color: Tones.hairline),
              Expanded(
                child: _queue.isEmpty
                    ? Center(
                        child: Padding(
                          padding: EdgeInsets.all(Space.xl),
                          child: Text(
                            'Queue is empty.\nHold a song and choose '
                            '"Add to queue" or "Play next".',
                            textAlign: TextAlign.center,
                            style: TypeScale.body,
                          ),
                        ),
                      )
                    : ReorderableListView.builder(
                        scrollController: scrollController,
                        buildDefaultDragHandles: false,
                        itemExtent: _rowHeight,
                        itemCount: _queue.length,
                        onReorderItem: (from, to) {
                          final first = _index + 1;
                          if (from < first) return;
                          final next = [...player.upcoming];
                          final moved = next.removeAt(from - first);
                          next.insert(max(0, to - first), moved);
                          player.setUpcoming(next);
                        },
                        itemBuilder: (context, i) {
                          final first = _index + 1;
                          return _QueueRow(
                            key: keys[i],
                            index: i,
                            track: _queue[i],
                            isActive: i == _index,
                            played: i < _index,
                            fromRadio:
                                i == _queue.length - 1 &&
                                player.radioNext != null,
                            onPlay: () {
                              player.playAt(i);
                              Navigator.of(context).pop();
                            },
                            onRemove: !editable || i < first
                                ? null
                                : () => player.setUpcoming(
                                    [...player.upcoming]..removeAt(i - first),
                                  ),
                          );
                        },
                      ),
              ),
              Divider(height: 1, thickness: 0.5, color: Tones.hairline),
              // What happens when the queue runs out.
              Padding(
                padding: const EdgeInsets.all(Space.lg)
                    .copyWith(top: Space.md, bottom: Space.md),
                child: player.goesRound
                    ? Align(
                        alignment: Alignment.centerLeft,
                        child: Text(
                          'Then these songs again, in a new order.',
                          style: TypeScale.caption,
                        ),
                      )
                    : const RadioModes(),
              ),
            ],
          ),
        );
      },
    );
  }
}

class _Header extends StatelessWidget {
  const _Header({required this.onClose, required this.onClear});
  final VoidCallback onClose;
  final VoidCallback? onClear;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        Space.sm,
        Space.sm,
        Space.lg,
        Space.sm,
      ),
      child: Row(
        children: [
          IconButton(
            onPressed: onClose,
            icon: Icon(
              Icons.keyboard_arrow_down_rounded,
              color: Tones.textMuted,
            ),
          ),
          const SizedBox(width: Space.sm),
          Expanded(child: Text('Queue', style: TypeScale.title)),
          if (onClear != null)
            TextButton(onPressed: onClear, child: const Text('Clear')),
        ],
      ),
    );
  }
}

class _QueueRow extends StatelessWidget {
  const _QueueRow({
    super.key,
    required this.index,
    required this.track,
    required this.isActive,
    required this.played,
    required this.fromRadio,
    required this.onPlay,
    required this.onRemove,
  });

  final int index;
  final ManifestTrack track;
  final bool isActive;
  final bool played;

  /// Chosen by the radio, not by the listener.
  final bool fromRadio;
  final VoidCallback onPlay;

  /// Null for what has played or is on: only what is to come can change.
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    return Opacity(
      opacity: played ? 0.5 : 1,
      child: Container(
        color: isActive
            ? Tones.primary.withValues(alpha: 0.08)
            : Colors.transparent,
        child: Row(
          children: [
            if (onRemove == null)
              const SizedBox(width: Space.md * 2 + 24)
            else
              ReorderableDragStartListener(
                index: index,
                child: Padding(
                  padding: EdgeInsets.all(Space.md),
                  child: Icon(
                    Icons.drag_handle_rounded,
                    color: Tones.textMuted,
                  ),
                ),
              ),
            Expanded(
              child: InkWell(
                onTap: onPlay,
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: Space.md),
                  child: Row(
                    children: [
                      GeneratedArtwork(
                        title: track.title,
                        artist: track.artistDisplay,
                        size: 44,
                      ),
                      const SizedBox(width: Space.md),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              track.title,
                              style: TypeScale.body.copyWith(
                                fontWeight: isActive
                                    ? FontWeight.w600
                                    : FontWeight.w400,
                                color: isActive ? Tones.primary : Tones.text,
                              ),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                            Text(
                              fromRadio
                                  ? 'Radio · ${track.artistDisplay}'
                                  : track.artistDisplay,
                              style: TypeScale.caption,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            if (onRemove != null)
              IconButton(
                onPressed: onRemove,
                icon: Icon(
                  Icons.close_rounded,
                  color: Tones.textMuted,
                  size: 20,
                ),
                tooltip: 'Remove from queue',
              ),
            const SizedBox(width: Space.sm),
          ],
        ),
      ),
    );
  }
}
