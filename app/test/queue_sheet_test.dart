import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tunes/core/audio/tune_player.dart';
import 'package:tunes/core/ui/queue_actions.dart';
import 'package:tunes/domain/manifest.dart';
import 'package:tunes/features/queue/queue_sheet.dart';

ManifestTrack _t(String id) =>
    ManifestTrack.fromJson({'sha': id, 'title': id, 'artist': 'someone'});

class _P extends TunePlayer {
  @override
  List<ManifestTrack> queue = [for (final s in 'abcde'.split('')) _t(s)];
  @override
  int index = 1;
  String? elsewhere;
  @override
  String? get remoteDeviceLabel => elsewhere;
  @override
  ManifestTrack? get current => queue[index];
  @override
  void setUpcoming(List<ManifestTrack> next) {
    queue = [...queue.take(index + 1), ...next];
    notifyListeners();
  }

  @override
  void playAt(int i) {
    index = i;
    notifyListeners();
  }

  String get order => queue.map((t) => t.sha).join();

  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

void main() {
  late _P player;
  setUp(() => player = _P());

  Future<void> open(WidgetTester tester) async {
    tester.view.physicalSize = const Size(1200, 2400);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => Column(
              children: [
                TextButton(
                  onPressed: () => QueueSheet.show(context, player: player),
                  child: const Text('queue'),
                ),
                TextButton(
                  onPressed: () => showTrackActions(
                    context,
                    player: player,
                    track: _t('new'),
                  ),
                  child: const Text('song'),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  testWidgets('removing, moving and clearing change what plays next', (
    tester,
  ) async {
    await open(tester);
    await tester.tap(find.text('queue'));
    await tester.pumpAndSettle();
    // Only c, d and e are still to come.
    expect(find.byTooltip('Remove from queue'), findsNWidgets(3));
    await tester.drag(
      find.byIcon(Icons.drag_handle_rounded).last,
      const Offset(0, -200),
    );
    await tester.pumpAndSettle();
    expect(player.order, 'abecd');
    await tester.tap(find.byTooltip('Remove from queue').at(1));
    await tester.pumpAndSettle();
    expect(player.order, 'abed');
    await tester.tap(find.text('Clear'));
    await tester.pumpAndSettle();
    expect(player.order, 'ab');
    expect(tester.takeException(), isNull);
  });

  testWidgets('tapping a song plays it and keeps the queue', (tester) async {
    await open(tester);
    await tester.tap(find.text('queue'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('d'));
    await tester.pumpAndSettle();
    expect(player.current?.sha, 'd');
    expect(player.order, 'abcde');
  });

  testWidgets('Play next says so only when it is true', (tester) async {
    await open(tester);
    await tester.tap(find.text('song'));
    await tester.pumpAndSettle();
    expect(find.text('Edit info'), findsNothing);
    await tester.tap(find.text('Play next'));
    await tester.pumpAndSettle();
    expect(player.queue[2].sha, 'new');
    expect(find.text('"new" will play next'), findsOneWidget);

    player.elsewhere = 'the laptop';
    final before = player.queue.length;
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
    await tester.tap(find.text('song'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Add to queue'));
    await tester.pumpAndSettle();
    expect(player.queue.length, before);
    expect(find.textContaining('playing on the laptop'), findsOneWidget);
  });
}
