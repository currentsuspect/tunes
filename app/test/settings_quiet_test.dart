import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:tunes/core/data/database.dart';
import 'package:tunes/core/data/settings_store.dart';

void main() {
  test(
    'saving the place in a song redraws nothing, and is still kept',
    () async {
      final db = TunesDatabase.forTesting(NativeDatabase.memory());
      addTearDown(db.close);
      final settings = SettingsStore(db);
      await settings.load();
      var told = 0;
      settings.addListener(() => told++);

      await settings.setLastPlayedSha('a');
      await settings.setLastPosition(const Duration(seconds: 5));
      await settings.setLastPosition(const Duration(seconds: 10));
      expect(told, 0);
      await settings.setGapless(true);
      expect(told, 1);

      final again = SettingsStore(db);
      await again.load();
      expect(again.lastPlayedSha, 'a');
      expect(again.lastPosition, const Duration(seconds: 10));
    },
  );
}
