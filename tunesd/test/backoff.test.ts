import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AboutService, type AboutTrack } from "../src/about.js";
import { artistNeeds } from "../src/artistlookup.js";
import { Backoff, kFirstRestMs, kLongestRestMs } from "../src/backoff.js";
import { AboutStore, GeniusAboutClient } from "../src/genius.js";
import { LastfmClient } from "../src/lastfm.js";
import { GeniusClient, LyricChain } from "../src/lyricsources.js";
import { LyricsUnavailable } from "../src/lyrics.js";
import { kRetryPartlyAfterMs, LyricStore, runLyricPass } from "../src/lyricstore.js";

const refusing = () => {
  const seen: RequestInit[] = [];
  const fetcher = (async (_: unknown, init?: RequestInit) => {
    seen.push(init ?? {});
    return new Response(JSON.stringify({ message: "Pro Required", error: 33 }), { status: 403 });
  }) as typeof fetch;
  return { fetcher, seen };
};
const songs = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    sha: String(i).padStart(64, "0"),
    title: `Song ${i}`,
    artist: "Artist",
    album: "Album",
    durationMs: 180000,
  }));

describe("a service that refuses is left alone", () => {
  it("rests after three failures, longer each time, and starts afresh once it answers", () => {
    let now = 0;
    const b = new Backoff(() => now);
    b.failed();
    b.failed();
    expect(b.resting).toBe(false);
    b.failed();
    expect(b.resting).toBe(true);
    now += kFirstRestMs;
    expect(b.resting).toBe(false);
    b.failed();
    now += kFirstRestMs;
    expect(b.resting).toBe(true);
    for (let i = 0; i < 40; i++) b.failed();
    now += kLongestRestMs;
    expect(b.resting).toBe(false);
    b.worked();
    b.failed();
    expect(b.resting).toBe(false);
  });

  it("sends Genius three requests, not one for every song in the library", async () => {
    const dir = await mkdtemp(join(tmpdir(), "backoff-"));
    try {
      const g = refusing();
      const tracks = songs(50) as unknown as AboutTrack[];
      const quiet = { warn: () => {}, info: () => {} } as never;
      const about = new AboutService(
        await new AboutStore(join(dir, "about.json")).load(),
        new GeniusAboutClient(g.fetcher, new Backoff()),
        () => tracks,
        quiet,
      );
      for (let i = 0; i < 5; i++) await about.pass(20, 0);
      expect(g.seen.length).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("tells Last.fm's reason, and stops asking it", async () => {
    const g = refusing();
    const l = new LastfmClient("key", "test", g.fetcher);
    await expect(l.artistInfo("A")).rejects.toThrow(/Pro Required/);
    for (let i = 0; i < 4; i++) await expect(l.artistInfo("A")).rejects.toThrow();
    expect(g.seen.length).toBe(3);
    expect(l.resting).toBe(true);
  });

  it("never says it is a browser to Genius, which refuses programs that do", async () => {
    const g = refusing();
    await new GeniusClient(g.fetcher, new Backoff()).find(songs(1)[0]!).catch(() => null);
    await new GeniusAboutClient(g.fetcher, new Backoff()).artist(1).catch(() => null);
    expect(g.seen.length).toBe(2);
    for (const r of g.seen) expect(new Headers(r.headers).get("user-agent")).not.toMatch(/Mozilla|Chrome/);
  });
});

describe("one source being down does not hold up the library", () => {
  const down = { find: async () => Promise.reject(new LyricsUnavailable("genius 403")) };
  const nothing = { find: async () => null };
  const row = { id: 1, syncedLyrics: "[00:01.00] la", plainLyrics: "la" };

  const withStore = async (body: (s: LyricStore) => Promise<void>) => {
    const dir = await mkdtemp(join(tmpdir(), "partly-"));
    try {
      await body(await new LyricStore(join(dir, "lyrics.json")).load());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it("finds the words of the songs behind two that only Genius might know", () =>
    withStore(async (store) => {
      const lrclib = { candidate: async (o: { title: string }) => (/ [01]$/.test(o.title) ? null : row) };
      const tracks = songs(6);
      const client = new LyricChain(lrclib as never, nothing, down);
      const r = await runLyricPass({ tracks, store, client, gapMs: 0, retryGapMs: 0 });
      expect(r).toEqual({ found: 4, none: 0, upgraded: 0, partly: 2, stoppedEarly: false });
      // Not written off: asked again tomorrow, and not before.
      const sha = tracks[0]!.sha;
      expect(store.needsLookup(sha)).toBe(false);
      expect(store.needsLookup(sha, Date.now() + kRetryPartlyAfterMs + 1000)).toBe(true);
      expect(store.changedSince(0)).not.toContain(sha);
    }));

  it("still stops, and writes nothing, when LRCLIB itself is down", () =>
    withStore(async (store) => {
      const lrclib = { candidate: async () => Promise.reject(new LyricsUnavailable("503")) };
      const client = new LyricChain(lrclib as never, nothing, nothing);
      const tracks = songs(4);
      const r = await runLyricPass({ tracks, store, client, gapMs: 0, retryGapMs: 0 });
      expect(r.stoppedEarly).toBe(true);
      expect(store.get(tracks[0]!.sha)).toBeNull();
    }));

  it("does not rewrite the whole file for every song, except a listener's own words", async () => {
    const dir = await mkdtemp(join(tmpdir(), "partly-"));
    try {
      const file = join(dir, "lyrics.json");
      const store = await new LyricStore(file, 60_000).load();
      const held = async () => Object.keys((JSON.parse(await readFile(file, "utf8")) as { tracks: object }).tracks).length;
      for (const t of songs(10)) await store.setFetched(t.sha, null);
      expect(await held()).toBe(1);
      expect(store.needsLookup(songs(10)[9]!.sha)).toBe(false);
      await store.setUser(songs(11)[10]!.sha, "mine");
      expect(await held()).toBe(11);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("asks about the newest songs first", () =>
    withStore(async (store) => {
      const asked: string[] = [];
      const tracks = songs(3).map((t, i) => ({ ...t, addedAt: `2026-12-0${i + 1}` }));
      const client = { find: async (o: { title: string }) => (asked.push(o.title), { found: null, complete: true }) };
      await runLyricPass({ tracks, store, client, gapMs: 0 });
      expect(asked).toEqual(["Song 2", "Song 1", "Song 0"]);
    }));
});

describe("what to ask about an artist", () => {
  const now = Date.parse("2026-12-24T00:00:00Z");
  const base = { havePicture: false, haveMeta: false, metaCanBeAsked: true, now };

  it("does not look for the same photo again while Last.fm refuses", () => {
    const after = artistNeeds({ ...base, metaCanBeAsked: false, pictureMissedAt: "2026-12-23T00:00:00Z" });
    expect(after).toEqual({ picture: false, meta: false });
  });

  it("asks for whichever half is missing, and again after a week", () => {
    expect(artistNeeds(base)).toEqual({ picture: true, meta: true });
    expect(artistNeeds({ ...base, havePicture: true })).toEqual({ picture: false, meta: true });
    expect(artistNeeds({ ...base, haveMeta: true, pictureMissedAt: "2026-12-10T00:00:00Z" })).toEqual({
      picture: true,
      meta: false,
    });
  });
});
