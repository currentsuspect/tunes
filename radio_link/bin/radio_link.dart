import 'dart:async';
import 'dart:convert';
import 'dart:io';

import '../src/box.dart';
import '../src/history.dart';
import '../src/link.dart';
import '../src/stations.dart';

/// Tunes on another program's radio. See README.md.
Future<void> main(List<String> args) async {
  final home =
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'] ??
      '.';
  String option(String name, String otherwise) {
    final i = args.indexOf('--$name');
    return i >= 0 && i + 1 < args.length ? args[i + 1] : otherwise;
  }

  final data = option('data', '$home/.local/share/radio-link');
  final box = Box(
    Uri.parse(option('box', 'http://127.0.0.1:4780')),
    Directory(option('cache', '$home/.cache/radio-link')),
    store: Directory(option('store', '$home/Music/.tunes-cache/objects')),
  );
  void say(String s) => stdout.writeln(s);
  final listener = Listener.fromApp(
    File(option('app', '$home/.local/share/com.currentsuspect.tunes/tunes.db')),
  );
  if (listener.problem != null)
    stderr.writeln('radio_link: ${listener.problem}');
  final diary = Diary(File('$data/heard.jsonl'));
  try {
    final link = Link(
      box: box,
      dial: Dial(await box.library(), listener, here: diary.read()),
      diary: diary,
      say: say,
    )..introduce();
    unawaited(link.stock());
    // Answers may come out of order: a song on its way never holds up the rest.
    // The end of the input is the other program leaving, so this leaves too.
    await for (final l
        in stdin.transform(utf8.decoder).transform(const LineSplitter())) {
      if (l == 'bye') break;
      if (l.isNotEmpty) unawaited(link.hear(l));
    }
  } on Exception catch (e) {
    say(Link.line(['sorry', 'hello', '', 'Tunes is not reachable: $e']));
  }
  box.close();
  await stdout.flush();
  exit(0);
}
