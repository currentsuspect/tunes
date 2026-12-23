# Radio link
Tunes on another program's radio. The program starts this one and talks to it over standard input and output; the words
are written down with [the game it was made for](https://github.com/currentsuspect/usiku/blob/main/docs/RADIO.md).

- The first station, **For You**, is Tunes' own radio: `app/lib/core/radio`, with the listening history of the app on
  this computer. The others are your playlists, and the kinds of music there is enough of.
- The app's database is only ever read, from a copy. What is heard here is kept in `~/.local/share/radio-link` and
  counts towards what is chosen here. It does not reach the app's history yet.
- One song waits beside every station. While a chosen one is on its way, a station plays something that fits and is
  already on this computer. Songs are fetched from the box one at a time, so a phone always finds the other place free
  (`tunesd/src/ondemand.ts` allows two).
- Another program can ask a station for a song with a drop in it, as Tunes has marked them in the lyrics
  (`tunesd/src/beats.ts`), and keep it for a moment that deserves one.
- Songs are kept in `~/.cache/radio-link`, 1.5 GB at most.

It talks to a box on this computer (`--box`, `http://127.0.0.1:4780`). Signing in with an invite, for a computer without
a box, is not made yet.

    dart pub get && dart test
    dart compile exe bin/radio_link.dart -o build/radio_link
    ln -s "$PWD/build/radio_link" ~/.local/bin/usiku-radio
