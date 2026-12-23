import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AboutService, type AboutTrack } from "../src/about.js";
import { Backoff } from "../src/backoff.js";
import { AboutStore, GeniusAboutClient, songAboutFrom } from "../src/genius.js";
import { genresFromSongs } from "../src/genres.js";

const names = (songs: string[][]) => genresFromSongs(songs).map((g) => g.name);

describe("an artist's genres, from their songs on Genius", () => {
  it("puts the room before the family, and leaves out places and languages", () => {
    expect(names([["In English", "Underground Rap", "USA", "Atlanta Rap", "Rap", "Rage"]])).toEqual([
      "Rage",
      "Underground",
      "Hip-Hop",
    ]);
    expect(names([["Pop", "Reggae", "Dancehall", "Jamaica"]])).toContain("Reggae");
    expect(names([["In English", "Skit"]])).toEqual([]);
  });

  it("does not let one odd song decide", () => {
    const rap = ["Rap", "Trap"];
    expect(names([rap, rap, rap, ["Pop", "Country", "Neo Soul"]])).toEqual(["Trap", "Hip-Hop"]);
  });

  it("counts a song once, however many cities its rap is from", () => {
    const g = genresFromSongs([["Rap", "Texas Rap", "Gangsta Rap", "R&B"]]);
    expect(g[0]).toEqual({ name: "R&B", family: "R&B & Soul", weight: 1 });
    expect(g[1]!.weight).toBe(0.4);
  });
});

describe("the pass that asks Genius", () => {
  const song = (n: number, primaryArtist: string): AboutTrack => ({
    sha: String(n).padStart(64, "0"),
    title: `Song ${n}`,
    artist: primaryArtist,
    primaryArtist,
    album: "A",
    releaseId: null,
    durationMs: null,
  });
  const genius = () => {
    const asked: string[] = [];
    const fetcher = (async (input: unknown) => {
      const path = decodeURIComponent(String(input)).replace("https://genius.com/api", "");
      asked.push(path);
      const ok = (response: unknown) => new Response(JSON.stringify({ response }));
      const n = /Song (\d+)/.exec(path)?.[1];
      if (n) {
        const who = path.includes("Few") ? "Few" : path.includes("Various") ? "Various Artists" : "Many";
        return ok({ sections: [{ hits: [{ result: { id: Number(n), title: `Song ${n}`, primary_artist: { name: who } } }] }] });
      }
      return ok({ song: { id: Number(/songs\/(\d+)/.exec(path)?.[1]), tags: [{ name: "Rap" }, { name: "Rage" }] } });
    }) as typeof fetch;
    return { fetcher, asked };
  };
  const quiet = { warn: () => {}, info: () => {} } as never;

  it("hears a few songs of everyone before the rest of anyone, then the ones kept without tags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "genres-"));
    try {
      const g = genius();
      const store = await new AboutStore(join(dir, "about.json")).load();
      const tracks = [...Array.from({ length: 8 }, (_, i) => song(i + 1, "Many")), song(20, "Few"), song(30, "Various Artists")];
      const old = songAboutFrom({ id: 1, url: "kept" });
      delete old.tags;
      await store.setSong(tracks[0]!.sha, old);
      const about = new AboutService(store, new GeniusAboutClient(g.fetcher, new Backoff()), () => tracks, quiet);

      await about.pass(6, 0);
      expect(about.genres().get("Few")?.map((x) => x.name)).toEqual(["Rage", "Hip-Hop"]);
      expect(about.genres().get("Many")?.[0]?.name).toBe("Rage");
      expect(store.song(tracks[0]!.sha)?.tags).toBeUndefined();

      await about.pass(20, 0);
      expect(store.song(tracks[0]!.sha)?.tags).toEqual(["Rap", "Rage"]);
      expect(about.genres().has("Various Artists")).toBe(false);
      const total = g.asked.length;
      expect(await about.pass(20, 0)).toEqual({ asked: 0, found: 0 });
      expect(g.asked.length).toBe(total);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
