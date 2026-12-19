import { genresFromTags } from "./genres.js";
import { archiveAll, archiveChatFrom, evictable, liveShas, needsArchive, sightingChats } from "./archive.js";
import { completeAlbums, partialAlbums } from "./complete.js";
import { loadReplacements, resourceLost } from "./resource.js";
import { SlskdApi, slskdConfig } from "./soulseek.js";
import { Getter } from "./getter.js";
import { auditDue, auditSources } from "./audit.js";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { loadEnv } from "./env.js";
import type { ArtistDiscography } from "./discography.js";
import {
  loadDiscographies,
  missingFromCollection,
  persistDiscographies,
} from "./discography.js";
import { parseCredits, releaseArtistOf, sameArtistName } from "./credits.js";
import { DiscogsClient, MusicBrainzClient, parseArtistTitle, songTitleKey, SpotifyClient, storeCoverBytes } from "./enrich.js";
import { enrichBackoffMs, enrichRetryDue } from "./enrich.js";
import type { EnrichAttempt, EnrichmentEntry } from "./enrich.js";
import { FetchEngine } from "./fetch.js";
import type { ChannelConfig } from "./fetch.js";
import { makeLogger } from "./logger.js";
import { albumEditionBase, buildManifest, isCategoryRelease, leanManifest, isPlaylistAlbum, normalize, PLAYLIST_ALBUM_MAX, releaseArtKey } from "./manifest.js";
import type { ManifestV3, ReleaseLinkMeta, TrackEnrichment } from "./manifest.js";
import { DeezerClient, DeezerUnavailable } from "./deezer.js";
import { LastfmClient, LastfmUnavailable } from "./lastfm.js";
import { LyricStore, runLyricPass, type LyricTarget } from "./lyricstore.js";
import { LrclibClient } from "./lyrics.js";
import { GeniusClient, LyricChain, NeteaseClient } from "./lyricsources.js";
import { extractEmbeddedArt, PROBE_VERSION, probeFile } from "./probe.js";
import type { ProbeResult } from "./probe.js";
import { ManifestServer } from "./serve.js";
import { publishCloud } from "./cloudpublish.js";
import { publishAudioFile, selectAudioToBackfill, selectNewRows } from "./cloudpublish.js";
import { AudioPusher } from "./audiopush.js";
import { coalesce, playableOnly, Wake } from "./ingest.js";
import { OnDemandFetcher } from "./ondemand.js";
import { ClipMaker } from "./clip.js";
import { analyzeBeats, BeatStore } from "./beats.js";
import { AboutService, type AboutTrack } from "./about.js";
import { AboutStore, GeniusAboutClient } from "./genius.js";
import { LINUX, UpdateFeed } from "./updates.js";
import { State } from "./state.js";
import { ObjectStore } from "./store.js";
import { MtprotoClient } from "./telegram/mtproto.js";
import { PermanentError, sleep } from "./telegram/ports.js";

function channelsFromEnv(env: NodeJS.ProcessEnv): ChannelConfig[] {
  const raw = env["TUNESD_CHANNELS"];
  const list = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const out: ChannelConfig[] = [];
  for (const item of list) {
    const eq = item.indexOf("=");
    const id = Number(eq > 0 ? item.slice(0, eq) : item);
    if (!Number.isFinite(id)) throw new Error(`invalid TUNESD_CHANNELS entry: ${item}`);
    out.push({ id, title: eq > 0 ? item.slice(eq + 1) : String(id), enabled: true });
  }
  return out;
}

function normTitle(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function bareTitle(s: string): string {
  const stripped = s.replace(/\s*\(.*?\)\s*/g, " ").replace(/\s*\(.*$/, " ");
  return normTitle(stripped);
}
function normName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function readSession(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0] ?? "serve";
  const scanCadenceMs = Number(process.env["TUNESD_SCAN_CADENCE_MS"] ?? 300_000);
  const immediate = !args.includes("--no-immediate");

  try {
    const env = loadEnv();
    const log = makeLogger(env.logLevel);
    const channels = channelsFromEnv(process.env);
    // A BYOB box (docs/BYOB.md) usually reads no channel: its songs come from gets, and it only uploads to the
    // archive group. So no channels is fine when there is an archive to upload to; with neither, nothing would ever
    // arrive or be kept, which is a mistake worth stopping on (found by the 25 Oct dry run).
    if (channels.length === 0 && !process.env["TUNESD_ARCHIVE_CHAT"]) {
      throw new Error("TUNESD_CHANNELS required: <chatId>=<title>,... (or TUNESD_ARCHIVE_CHAT for a box that reads none)");
    }
    await mkdir(env.dataDir, { recursive: true });

    const state = await new State(join(env.dataDir, "state.json")).load();
    const store = new ObjectStore(env.dataDir);
    const client = new MtprotoClient(
      { apiId: env.apiId, apiHash: env.apiHash, session: readSession(env.sessionFile) },
      log
    );
    // Filled in once publishing and the audio pusher exist (below); the engine
    // reads it at call time.
    const ingestHooks: { onDownloaded?: (d: { sha: string; size: number }) => void } = {};
    const engine = new FetchEngine(client, store, state, { dataDir: env.dataDir, fetch: env.fetch }, log, ingestHooks);
    // ORIGIN step 1: serve misses from Telegram through the fetcher instead
    // of 404. Same session the daemon already serves from -- a tap is
    // human-low-frequency and counts against the same daily cap.
    const onDemand = new OnDemandFetcher(client, store, state, {
      dailyCapFiles: env.fetch.dailyCapFiles,
    }, log);

    const probeCache = new Map<string, ProbeResult>();
    // Probe results are keyed by content hash, so they never go stale for a
    // given object. Without persisting them a restart blanked every track to
    // "unknown artist"/"unknown album" until the whole library was re-read,
    // and re-ran ffprobe over every file to learn what it already knew.
    const probeFile_ = join(env.dataDir, "probe.json");
    try {
      const raw = JSON.parse(await readFile(probeFile_, "utf8")) as {
        version?: number;
        entries: Record<string, ProbeResult>;
      };
      if (raw.version === PROBE_VERSION) {
        for (const [sha, p] of Object.entries(raw.entries ?? {})) probeCache.set(sha, p);
      }
    } catch {
      // fresh start
    }
    const persistProbes = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.probe-${process.pid}.tmp`);
      await writeFile(
        tmp,
        JSON.stringify({ version: PROBE_VERSION, entries: Object.fromEntries(probeCache) }, null, 1)
      );
      await rename(tmp, probeFile_);
    };
    const enrichFile = join(env.dataDir, "enrich.json");
    const enrich = new Map<string, EnrichmentEntry>();
    try {
      const raw = JSON.parse(await readFile(enrichFile, "utf8")) as {
        entries: Record<string, EnrichmentEntry>;
      };
      for (const [sha, e] of Object.entries(raw.entries ?? {})) {
        enrich.set(sha, { ...e, membership: e.membership ?? [] });
      }
    } catch {
      // fresh start
    }
    const persistEnrich = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.enrich-${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify({ entries: Object.fromEntries(enrich) }, null, 1));
      await rename(tmp, enrichFile);
    };
    // sha -> cover sha, for art lifted out of the file itself. Persisted so a
    // restart does not re-run ffmpeg over the whole library.
    const embeddedArtFile = join(env.dataDir, "embedded-art.json");
    const embeddedArt = new Map<string, string>();
    try {
      const raw = JSON.parse(await readFile(embeddedArtFile, "utf8")) as {
        art: Record<string, string>;
      };
      for (const [sha, artSha] of Object.entries(raw.art ?? {})) embeddedArt.set(sha, artSha);
    } catch {
      // fresh start
    }
    const persistEmbeddedArt = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.embedded-art-${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify({ art: Object.fromEntries(embeddedArt) }, null, 1));
      await rename(tmp, embeddedArtFile);
    };
    const enrichAttemptsFile = join(env.dataDir, "enrich-attempts.json");
    const enrichAttempts = new Map<string, EnrichAttempt>();
    try {
      const raw = JSON.parse(await readFile(enrichAttemptsFile, "utf8")) as {
        entries: Record<string, EnrichAttempt>;
      };
      for (const [sha, a] of Object.entries(raw.entries ?? {})) enrichAttempts.set(sha, a);
    } catch {
      // fresh start
    }
    const persistEnrichAttempts = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.enrich-attempts-${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify({ entries: Object.fromEntries(enrichAttempts) }, null, 1));
      await rename(tmp, enrichAttemptsFile);
    };
    // A pass that leaves a track unresolved must say so, or the next pass cannot
    // tell it apart from a track nobody has looked at yet (SPEC §4: never retry hot).
    const noteEnrichAttempt = async (sha: string) => {
      const prev = enrichAttempts.get(sha);
      enrichAttempts.set(sha, {
        attempts: (prev?.attempts ?? 0) + 1,
        lastAttemptAt: new Date().toISOString(),
      });
      await persistEnrichAttempts();
    };
    const clearEnrichAttempt = async (sha: string) => {
      if (enrichAttempts.delete(sha)) await persistEnrichAttempts();
    };
    // "<act>|<album>" -> cover sha, for releases whose files carry no picture at
    // all. CHROMAKOPIA's 13 tracks each hold one audio stream and nothing else.
    const releaseArtFile = join(env.dataDir, "release-art.json");
    const releaseArt = new Map<string, string>();
    const releaseArtMisses = new Map<string, string>();
    try {
      const raw = JSON.parse(await readFile(releaseArtFile, "utf8")) as {
        art: Record<string, string>;
        misses?: Record<string, string>;
      };
      for (const [k, v] of Object.entries(raw.art ?? {})) releaseArt.set(k, v);
      for (const [k, v] of Object.entries(raw.misses ?? {})) releaseArtMisses.set(k, v);
    } catch {
      // fresh start
    }
    const persistReleaseArt = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.release-art-${process.pid}.tmp`);
      await writeFile(
        tmp,
        JSON.stringify(
          { art: Object.fromEntries(releaseArt), misses: Object.fromEntries(releaseArtMisses) },
          null,
          1
        )
      );
      await rename(tmp, releaseArtFile);
    };
    const linkMetaFile = join(env.dataDir, "linkmeta.json");
    const linkMeta = new Map<string, ReleaseLinkMeta>();
    try {
      const raw = JSON.parse(await readFile(linkMetaFile, "utf8")) as {
        releases: Record<string, ReleaseLinkMeta>;
      };
      for (const [id, r] of Object.entries(raw.releases ?? {})) linkMeta.set(id, r);
    } catch {
      // fresh start
    }
    const persistLinkMeta = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.linkmeta-${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify({ releases: Object.fromEntries(linkMeta) }, null, 1));
      await rename(tmp, linkMetaFile);
    };
    const discographyFile = join(env.dataDir, "discography.json");
    const discographies = await loadDiscographies(discographyFile);
    let lastDiscographySweep = 0;
    // When each album's track list was last asked for, and how many of its
    // songs there were then (see the order pass in runEnrichPass).
    const orderCheckedFile = join(env.dataDir, "release-order.json");
    const orderChecked = new Map<string, { at: string; songs: number }>();
    try {
      const raw = JSON.parse(await readFile(orderCheckedFile, "utf8")) as {
        checked?: Record<string, { at: string; songs: number }>;
      };
      for (const [k, v] of Object.entries(raw.checked ?? {})) orderChecked.set(k, v);
    } catch {
      // None yet.
    }
    const persistOrderChecked = async () => {
      const tmp = join(env.dataDir, `.release-order-${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify({ checked: Object.fromEntries(orderChecked) }));
      await rename(tmp, orderCheckedFile);
    };

    const releaseGroupShas = (): Map<string, string[]> => {
      const groups = new Map<string, string[]>();
      for (const e of enrich.values()) {
        if (!e.releaseId) continue;
        const list = groups.get(e.releaseId) ?? [];
        list.push(e.sha);
        groups.set(e.releaseId, list);
      }
      return groups;
    };

    const tryReleaseMembership = async (
      parsed: { artist: string; title: string },
      sha: string
    ): Promise<{
      releaseId: string;
      album: string;
      type: string | null;
      position: number;
      discNumber: number;
    } | null> => {
      const mbReleases = new Map<string, string[]>();
      for (const e of enrich.values()) {
        if (e.artist === parsed.artist && e.releaseId?.startsWith("mb:")) {
          const list = mbReleases.get(e.releaseId) ?? [];
          list.push(e.sha);
          mbReleases.set(e.releaseId, list);
        }
      }
      const candidates = [...mbReleases.entries()]
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 3);
      for (const [releaseId, _shas] of candidates) {
        const release = await mb.releaseWithRecordings(releaseId.slice(3));
        if (!release) continue;
        for (const t of release.tracks) {
          if (t.position <= 0) continue;
          const titleOk =
            bareTitle(t.title) === bareTitle(parsed.title) ||
            normTitle(t.title) === normTitle(parsed.title);
          const artistOk = t.artist == null || normName(t.artist) === normName(parsed.artist);
          const durMs = probeCache.get(sha)?.durationMs ?? null;
          const durOk = t.lengthMs == null || durMs == null || Math.abs(t.lengthMs - durMs) <= 4000;
          if (titleOk && artistOk && durOk) {
            return {
              releaseId: releaseId.slice(3),
              album: release.title,
              type: release.type,
              position: t.position,
              discNumber: t.discNumber,
            };
          }
        }
      }
      return null;
    };

    const mb = new MusicBrainzClient(
      "tunes/0.1 ( https://github.com/currentsuspect/tunes )",
      env.dataDir
    );
    const spotifyId = process.env["TUNESD_SPOTIFY_ID"];
    const spotifySecret = process.env["TUNESD_SPOTIFY_SECRET"];
    const spotify = spotifyId && spotifySecret
      ? new SpotifyClient(spotifyId, spotifySecret)
      : null;
    const discogsToken = process.env["TUNESD_DISCOGS_TOKEN"];
    const discogs = discogsToken
      ? new DiscogsClient(discogsToken, "tunes/0.1 ( https://github.com/currentsuspect/tunes )")
      : null;
    const lastfmKey = process.env["TUNESD_LASTFM_KEY"];
    const lastfm = lastfmKey
      ? new LastfmClient(lastfmKey, "tunes/0.1 ( https://github.com/currentsuspect/tunes )")
      : null;
    if (!spotify) log.warn({ event: "ENRICH_SPOTIFY_DISABLED" });
    if (!discogs) log.warn({ event: "ENRICH_DISCOGS_DISABLED" });
    if (!lastfm) log.warn({ event: "ENRICH_LASTFM_DISABLED" });
    // No key, no account, no auth. tunesd-side only: the app still talks to
    // nothing but the user-configured tunesd (SPEC §1.5, §2.4).
    const deezer = new DeezerClient("tunes/0.1 ( https://github.com/currentsuspect/tunes )");

    // name -> crowd tags + popularity, kept out of enrich.json because it is
    // about the artist, not the file.
    // Lyrics: found by the daemon, or typed by a listener, and served to every
    // phone through the manifest (see lyricstore.ts).
    const beatStore = await new BeatStore(join(env.dataDir, "beats.json")).load();
    // What Genius knows about the music (genius.ts, about.ts): the Roon
    // pass's song, album, artist and person pages.
    let aboutTracks: AboutTrack[] = [];
    const about = new AboutService(
      await new AboutStore(join(env.dataDir, "about.json")).load(),
      new GeniusAboutClient(),
      () => aboutTracks,
      log
    );
    let aboutPassRunning = false;
    const aboutPass = async (): Promise<void> => {
      if (aboutPassRunning) return;
      aboutPassRunning = true;
      try {
        const r = await about.pass(20);
        if (r.asked > 0) log.info({ event: "ABOUT_PASS", ...r });
      } catch (e) {
        log.warn({ event: "ABOUT_PASS_FAILED", err: String(e).slice(0, 200) });
      } finally {
        aboutPassRunning = false;
      }
    };
    const lyricStore = (await new LyricStore(join(env.dataDir, "lyrics.json")).load()).useBeats(beatStore);
    const lrclib = new LrclibClient();
    const lyricChain = new LyricChain(lrclib, new NeteaseClient(), new GeniusClient());

    const artistMetaFile = join(env.dataDir, "artist-meta.json");
    const artistMeta = new Map<string, { tags: string[]; listeners: number | null; fetchedAt: string }>();
    try {
      const raw = JSON.parse(await readFile(artistMetaFile, "utf8")) as {
        artists: Record<string, { tags: string[]; listeners: number | null; fetchedAt: string }>;
      };
      for (const [name, m] of Object.entries(raw.artists ?? {})) artistMeta.set(name, m);
    } catch {
      // fresh start
    }
    const persistArtistMeta = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.artist-meta-${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify({ artists: Object.fromEntries(artistMeta) }, null, 1));
      await rename(tmp, artistMetaFile);
    };
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    // Covers fetched per cycle for albums we do not have. The rail shows a
    // handful at a time, so there is nothing to gain from fetching a whole
    // catalogue at once, and the negative cache means a run that finds
    // nothing does not repeat for a week.
    const MISSING_ART_PER_CYCLE = 12;
    // Official covers for albums held, looked up per pass.
    const RELEASE_ART_PER_CYCLE = 40;
    const artistsFile = join(env.dataDir, "artists.json");
    const artists = new Map<string, string>();
    try {
      const raw = JSON.parse(await readFile(artistsFile, "utf8")) as {
        artists: Record<string, string>;
      };
      for (const [name, sha] of Object.entries(raw.artists ?? {})) artists.set(name, sha);
    } catch {
      // fresh start
    }
    const persistArtists = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.artists-${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify({ artists: Object.fromEntries(artists) }, null, 1));
      await rename(tmp, artistsFile);
    };
    const artistImageFor = async (artistId: string, artistName: string) => {
      if (artists.has(artistName)) return;
      const url = await spotify?.artistImage(artistId);
      if (!url) return;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) return;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length < 1000) return;
        const { sha } = await storeCoverBytes(env.dataDir, bytes);
        artists.set(artistName, sha);
        log.info({ event: "ARTIST_IMAGE", artist: artistName, sha: sha.slice(0, 8) });
        await persistArtists();
      } catch {
        // never fail enrichment over an artist image
      }
    };
    // Names Spotify could not resolve. Without this only *successes* were
    // remembered, so an unmatchable name was looked up again on every single
    // call — two API round trips each, forever.
    const artistMissFile = join(env.dataDir, "artist-misses.json");
    const artistMisses = new Map<string, string>();
    try {
      const raw = JSON.parse(await readFile(artistMissFile, "utf8")) as {
        misses: Record<string, string>;
      };
      for (const [name, at] of Object.entries(raw.misses ?? {})) artistMisses.set(name, at);
    } catch {
      // fresh start
    }
    const persistArtistMisses = async () => {
      await mkdir(env.dataDir, { recursive: true });
      const tmp = join(env.dataDir, `.artist-misses-${process.pid}.tmp`);
      await writeFile(tmp, JSON.stringify({ misses: Object.fromEntries(artistMisses) }, null, 1));
      await rename(tmp, artistMissFile);
    };
    /** Stores an artist photo from a URL. Shared by the Spotify and Last.fm paths. */
    const storeArtistImage = async (url: string, artistName: string): Promise<boolean> => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) return false;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length < 1000) return false;
        const { sha } = await storeCoverBytes(env.dataDir, bytes);
        artists.set(artistName, sha);
        await persistArtists();
        return true;
      } catch {
        return false;
      }
    };
    const backfillArtistPhotos = async () => {
      // Deezer needs no credentials, so the sweep always has at least one
      // provider to try.
      const names = new Set<string>();
      // parseCredits, not splitArtistNames: a credit line separates its names
      // with commas as often as semicolons, and querying a provider for the
      // whole of "Fimiguerrero, Lancey Foux, Len" can only ever miss.
      const addCredit = (raw: string | null | undefined) => {
        if (raw == null || raw.trim() === "") return;
        const { primary, featured } = parseCredits(raw);
        for (const name of [primary, ...featured]) {
          if (name !== "") names.add(name);
        }
      };
      for (const t of probeCache.values()) {
        addCredit(t.tags.artist);
        addCredit(t.tags.albumArtist);
      }
      for (const e of enrich.values()) addCredit(e.artist);
      let missed = false;
      let metaChanged = false;
      let spotifyReported = false;
      let lastfmReported = false;
      let deezerReported = false;
      for (const name of names) {
        if (name === "unknown artist") continue;
        const havePicture = artists.has(name);
        // Last.fm's answer is remembered as missed apart from the picture:
        // a name with a photo whose Last.fm row never matched ("Beyoncé
        // Knowles" answers as Beyoncé) was asked again every pass, 27 names
        // ~600 times a day each (24 Oct).
        const metaMissedAt = artistMisses.get(`lastfm:${name}`);
        const metaMissed =
          metaMissedAt != null && Date.now() - Date.parse(metaMissedAt) < WEEK_MS;
        const haveMeta = artistMeta.has(name) || metaMissed || !lastfm;
        if (havePicture && haveMeta) continue;
        const missedAt = artistMisses.get(name);
        if (missedAt != null && Date.now() - Date.parse(missedAt) < WEEK_MS && haveMeta) continue;
        const pictureMissed = missedAt != null && Date.now() - Date.parse(missedAt) < WEEK_MS;

        let resolved = havePicture;
        let couldNotLook = false;

        // Tags and popularity from Last.fm. Only accepted when the row it
        // answered with is actually this artist: asked for "Len" it returns the
        // 90s Canadian band, and asked for "Travis Scott" a near-namesake.
        if (!haveMeta && lastfm) {
          try {
            const info = await lastfm.artistInfo(name);
            if (info != null) {
              if (sameArtistName(info.name, name)) {
                artistMeta.set(name, {
                  tags: info.tags.slice(0, 6),
                  listeners: info.listeners,
                  fetchedAt: new Date().toISOString(),
                });
                metaChanged = true;
              } else {
                log.info({ event: "ARTIST_NAME_MISMATCH", source: "lastfm", asked: name, got: info.name });
                artistMisses.set(`lastfm:${name}`, new Date().toISOString());
                missed = true;
              }
            } else {
              artistMisses.set(`lastfm:${name}`, new Date().toISOString());
              missed = true;
            }
          } catch (e) {
            if (!(e instanceof LastfmUnavailable)) throw e;
            if (!lastfmReported) {
              log.warn({ event: "LASTFM_UNAVAILABLE", err: String(e) });
              lastfmReported = true;
            }
            couldNotLook = true;
          }
        }

        // The picture was looked for this week and nobody had one.
        if (!resolved && pictureMissed) continue;

        if (!resolved && spotify) {
          try {
            const id =
              (await spotify.searchArtistId(name)) ?? (await spotify.artistIdFromTrack(name));
            if (id) {
              await artistImageFor(id, name);
              resolved = artists.has(name);
            }
          } catch (e) {
            // Could not consult Spotify at all. Recording this as "no such
            // artist" would bake a transport failure into a week-long lie.
            if (!spotifyReported) {
              log.warn({ event: "SPOTIFY_UNAVAILABLE", err: String(e) });
              spotifyReported = true;
            }
            couldNotLook = true;
          }
        }

        // Deezer is the working picture source. Last.fm has served one grey
        // star for every artist since 2019, so it is not tried for images.
        if (!resolved) {
          try {
            const candidates = await deezer.searchArtistCandidates(name);
            const match = candidates.find((c) => sameArtistName(c.name, name));
            if (match?.pictureUrl) {
              resolved = await storeArtistImage(match.pictureUrl, name);
              if (resolved) {
                log.info({ event: "ARTIST_IMAGE", source: "deezer", artist: name });
              }
            } else if (candidates.length > 0 && match == null) {
              log.info({
                event: "ARTIST_NAME_MISMATCH",
                source: "deezer",
                asked: name,
                got: candidates[0]?.name ?? null,
              });
            }
          } catch (e) {
            if (!(e instanceof DeezerUnavailable)) throw e;
            if (!deezerReported) {
              log.warn({ event: "DEEZER_UNAVAILABLE", err: String(e) });
              deezerReported = true;
            }
            couldNotLook = true;
          }
        }

        if (resolved) {
          if (artistMisses.delete(name)) missed = true;
          continue;
        }
        // Only a real "nobody has a picture of this artist" is worth caching.
        if (couldNotLook) continue;
        artistMisses.set(name, new Date().toISOString());
        missed = true;
      }
      if (metaChanged) await persistArtistMeta();
      if (missed) await persistArtistMisses();
    };

    let enrichPassRunning = false;
    const runEnrichPass = async () => {
      if (enrichPassRunning) return;
      enrichPassRunning = true;
      try {
      const metaBySha = state.allSeenMeta();
      const objects = await store.listObjects();
      const probedBefore = probeCache.size;
      for (const obj of objects) {
        if (probeCache.has(obj.sha)) continue;
        try {
          probeCache.set(obj.sha, await probeFile(obj.sha, obj.size, store.pathOf(obj.sha)));
        } catch {
          log.warn({ event: "PROBE_FAILED", sha: obj.sha });
          probeCache.set(obj.sha, {
            sha: obj.sha,
            size: obj.size,
            codec: null,
            sampleRate: null,
            channels: null,
            bitrate: null,
            durationMs: null,
            tags: {},
            hasEmbeddedArt: false,
            audioSha: null,
            probedAt: new Date().toISOString(),
          });
        }
      }
      if (probeCache.size !== probedBefore) await persistProbes();
      // Lift cover art out of the files that carry it. Costs one ffmpeg
      // stream-copy per object, once ever — the result is content-addressed
      // into the same cover store the providers write to.
      for (const obj of objects) {
        if (embeddedArt.has(obj.sha)) continue;
        if (!probeCache.get(obj.sha)?.hasEmbeddedArt) continue;
        const bytes = await extractEmbeddedArt(store.pathOf(obj.sha));
        if (!bytes) continue;
        const { sha: artSha } = await storeCoverBytes(env.dataDir, bytes);
        embeddedArt.set(obj.sha, artSha);
        await persistEmbeddedArt();
        log.info({
          event: "ART_EMBEDDED",
          sha: obj.sha.slice(0, 8),
          artSha: artSha.slice(0, 8),
          bytes: bytes.length,
        });
      }
      // Every album the files name gets its official cover, one lookup per
      // album. Not only bare ones: files of one album carry whatever picture
      // their uploader had, and HARDSTONE PSYCHO wore seven, one a scan of a
      // library CD (24 Oct). Archived songs count too, so the probe cache is
      // read rather than the store. Bounded per pass; the rest follow.
      const bareReleases = new Map<string, { artist: string; album: string }>();
      for (const probe of probeCache.values()) {
        if (bareReleases.size >= RELEASE_ART_PER_CYCLE) break;
        const album = probe.tags.album?.trim();
        const artist = probe.tags.artist?.trim();
        if (!album || !artist) continue;
        if (isPlaylistAlbum(album) || isCategoryRelease(album)) continue;
        const act = releaseArtistOf(probe.tags.albumArtist ?? null, artist);
        if (act === "") continue;
        const key = releaseArtKey(act, album);
        if (releaseArt.has(key)) continue;
        const missedAt = releaseArtMisses.get(key);
        if (missedAt != null && Date.now() - Date.parse(missedAt) < WEEK_MS) continue;
        if (!bareReleases.has(key)) bareReleases.set(key, { artist: act, album });
      }
      let releaseArtChanged = false;
      let releaseArtReported = false;
      for (const [key, { artist, album }] of bareReleases) {
        try {
          const candidates = await deezer.searchAlbumCandidates(artist, album);
          // Both names must match: a cover is a claim about which record this
          // is, and the wrong one is worse than none.
          let match = candidates.find(
            (c) => sameArtistName(c.artist, artist) && normName(c.title) === normName(album)
          );
          // A deluxe or expanded edition Deezer only knows by its plain name
          // ("ADL (Deluxe)" is "ADL" there) takes that cover, matched just as
          // strictly against the plain name.
          const base = albumEditionBase(album);
          if (match == null && base !== album.trim()) {
            match = (await deezer.searchAlbumCandidates(artist, base)).find(
              (c) => sameArtistName(c.artist, artist) && normName(c.title) === normName(base)
            );
          }
          if (match?.coverUrl == null) {
            releaseArtMisses.set(key, new Date().toISOString());
            releaseArtChanged = true;
            if (candidates.length > 0) {
              log.info({
                event: "RELEASE_ART_MISMATCH",
                asked: `${artist} — ${album}`,
                got: `${candidates[0]?.artist ?? "?"} — ${candidates[0]?.title ?? "?"}`,
              });
            }
            continue;
          }
          const res = await fetch(match.coverUrl, { signal: AbortSignal.timeout(20_000) });
          if (!res.ok) continue;
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.length < 1000) continue;
          const { sha } = await storeCoverBytes(env.dataDir, bytes);
          releaseArt.set(key, sha);
          releaseArtMisses.delete(key);
          releaseArtChanged = true;
          log.info({
            event: "RELEASE_ART",
            source: "deezer",
            release: `${artist} — ${album}`,
            artSha: sha.slice(0, 8),
          });
        } catch (e) {
          if (!(e instanceof DeezerUnavailable)) throw e;
          if (!releaseArtReported) {
            log.warn({ event: "DEEZER_UNAVAILABLE", err: String(e) });
            releaseArtReported = true;
          }
          break;
        }
      }
      if (releaseArtChanged) await persistReleaseArt();

      // Artist photos are network work: they belong on the pass timer, never
      // in the /manifest request path where the app waits on them. Run them
      // before the release-ordering loop so its long rate-limit sleeps cannot
      // starve the artist list.
      await backfillArtistPhotos();
      // Songs per album tag, for the playlist-rip check below. Every song the
      // box knows, archived ones too: counting only the local cache would
      // call a compilation held whole a lone rip.
      const albumTagCounts = new Map<string, number>();
      for (const p of probeCache.values()) {
        const a = p.tags.album?.trim();
        if (a) albumTagCounts.set(normalize(a), (albumTagCounts.get(normalize(a)) ?? 0) + 1);
      }
      // A lone song under a playlist's name ("Rap 2020", "...Collection
      // CD1"): its tags are trusted for the song, not the record. Ask
      // MusicBrainz which record it came out on; the manifest puts that
      // record's name, year and cover over the playlist's (isPlaylistAlbum).
      // True when the song was one and is now looked up.
      const fixPlaylistRip = async (sha: string, probe: ProbeResult): Promise<boolean> => {
        const tagAlbum = probe.tags.album?.trim() ?? "";
        if (
          probe.tags.title &&
          probe.tags.artist &&
          isPlaylistAlbum(tagAlbum) &&
          (albumTagCounts.get(normalize(tagAlbum)) ?? 0) <= PLAYLIST_ALBUM_MAX
        ) {
          // The song's own artist, never the album artist: a playlist's is
          // "Various Artists" (or "Разные исполнители", Make Believe's), and
          // MusicBrainz knows no song by them.
          const act = probe.tags.artist.trim();
          const first = await mb.firstAlbum(act, probe.tags.title.trim());
          if (first) {
            // The record's sleeve: any edition's, then this edition's, then
            // Deezer's for an album of exactly that name and artist (the
            // Cover Art Archive has nothing for some, Death Race for Love
            // among them).
            let cover = (await mb.fetchGroupCover(first.groupId)) ?? (await mb.fetchCover(first.releaseId));
            if (!cover) {
              try {
                const who = first.artist || act;
                const dz = (await deezer.searchAlbumCandidates(who, first.title)).find(
                  // Edition notes aside: Deezer lists it as "Death Race For
                  // Love (Bonus Track Version)".
                  (c) => sameArtistName(c.artist, who) && songTitleKey(c.title) === songTitleKey(first.title)
                );
                if (dz?.coverUrl) {
                  const res = await fetch(dz.coverUrl, { signal: AbortSignal.timeout(20_000) });
                  const bytes = res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
                  if (bytes && bytes.length >= 1000) cover = await storeCoverBytes(env.dataDir, bytes);
                }
              } catch {
                // Deezer out of reach: the record's name still goes in; the
                // cover is looked for again when the entry goes stale.
              }
            }
            enrich.set(sha, {
              sha: sha,
              artist: first.artist || null,
              album: first.title,
              year: first.year,
              artSha: cover?.sha ?? null,
              releaseId: `mb:${first.releaseId}`,
              releaseType: first.type,
              trackNumber: null,
              discNumber: null,
              totalTracks: null,
              membership: [],
              source: "musicbrainz",
              enrichedAt: new Date().toISOString(),
            });
            log.info({
              event: "ENRICH_PLAYLIST_RIP",
              sha: sha.slice(0, 8),
              tagged: tagAlbum,
              record: first.title,
              cover: cover != null,
            });
            await persistEnrich();
            await clearEnrichAttempt(sha);
            return true;
          }
        }
        return false;
      };
      // The same for songs whose file is only in the Telegram archive now:
      // the lookup needs the tags, not the file, and the local store is a
      // cache that keeps only the newest few gigabytes (Make Believe, from
      // September, was never looked at).
      const local = new Set(objects.map((o) => o.sha));
      for (const [sha, p] of probeCache) {
        if (local.has(sha)) continue;
        if (enrich.get(sha)?.releaseId?.startsWith("mb:")) continue;
        if (!isPlaylistAlbum(p.tags.album?.trim() ?? "")) continue;
        if (!enrichRetryDue(enrichAttempts.get(sha), Date.now())) continue;
        if (!(await fixPlaylistRip(sha, p))) await noteEnrichAttempt(sha);
      }
      for (const obj of objects) {
        const existing = enrich.get(obj.sha);
        const stale = existing && Date.now() - Date.parse(existing.enrichedAt) > WEEK_MS;
        const needsReleaseId = existing && !existing.releaseId;
        const categoryStuck = existing && isCategoryRelease(existing.album ?? "");
        if (existing && !stale && !needsReleaseId && !categoryStuck) continue;
        // Unresolved tracks back off instead of re-running the cascade every pass.
        if (!enrichRetryDue(enrichAttempts.get(obj.sha), Date.now())) continue;
        if (categoryStuck) {
          const stuckMeta = metaBySha.get(obj.sha);
          const stuckSeed = stuckMeta?.fileName ?? stuckMeta?.caption ?? "";
          const stuckParsed = parseArtistTitle(stuckSeed);
          if (stuckParsed) {
            const member = await tryReleaseMembership(stuckParsed, obj.sha);
            if (member) {
              enrich.set(obj.sha, {
                sha: obj.sha,
                artist: stuckParsed.artist,
                album: member.album,
                year: null,
                artSha: null,
                releaseId: `mb:${member.releaseId}`,
                releaseType: member.type,
                trackNumber: member.position,
                discNumber: member.discNumber,
                totalTracks: null,
                                membership: [],
                                source: "musicbrainz",
                enrichedAt: new Date().toISOString(),
              });
              log.info({
                event: "ENRICH_REPARENT",
                sha: obj.sha.slice(0, 8),
                title: stuckParsed.title,
                into: member.album,
                track: member.position,
              });
              await persistEnrich();
              await clearEnrichAttempt(obj.sha);
              continue;
            }
          }
        }

        const probe = probeCache.get(obj.sha)!;
        const tagged = Boolean(probe.tags.title) || Boolean(probe.tags.artist) || Boolean(probe.tags.album);
        // A lone song under a playlist's name ("Rap 2020", "...Collection
        // CD1"): its tags are trusted for the song, not the record. Ask
        // MusicBrainz which record it came out on; the manifest puts that
        // record's name, year and cover over the playlist's (isPlaylistAlbum).
        if (tagged && (await fixPlaylistRip(obj.sha, probe))) continue;
        if (tagged) {
          enrich.set(obj.sha, {
            sha: obj.sha,
            artist: null,
            album: null,
            year: null,
            artSha: null,
            releaseId: null,
            releaseType: null,
            trackNumber: null,
            discNumber: null,
            totalTracks: null,
                        membership: [],
                        source: null,
            enrichedAt: new Date().toISOString(),
          });
          await noteEnrichAttempt(obj.sha);
          continue;
        }
        const meta = metaBySha.get(obj.sha);
        const seed = meta?.fileName ?? meta?.caption ?? "";
        const parsed = parseArtistTitle(seed);
        if (!parsed) {
          enrich.set(obj.sha, {
            sha: obj.sha,
            artist: null,
            album: null,
            year: null,
            artSha: null,
            releaseId: null,
            releaseType: null,
            trackNumber: null,
            discNumber: null,
            totalTracks: null,
                        membership: [],
                        source: null,
            enrichedAt: new Date().toISOString(),
          });
          await noteEnrichAttempt(obj.sha);
          continue;
        }
        const hit = await mb.searchRecording(parsed);
        if (hit && hit.album) {
          const cover = await mb.fetchCover(hit.album.releaseId);
          if (cover)
            log.info({ event: "ENRICH_ART", sha: obj.sha.slice(0, 8), artSha: cover.sha.slice(0, 8) });
          enrich.set(obj.sha, {
            sha: obj.sha,
            artist: hit.artist,
            album: hit.album.title,
            year: hit.album.year,
            artSha: cover?.sha ?? null,
            releaseId: `mb:${hit.album.releaseId}`,
            releaseType: hit.album.primaryType ?? null,
            trackNumber: null,
            discNumber: null,
            totalTracks: null,
                        membership: [],
                        source: "musicbrainz",
            enrichedAt: new Date().toISOString(),
          });
          log.info({
            event: "ENRICH_OK",
            source: "musicbrainz",
            sha: obj.sha.slice(0, 8),
            artist: hit.artist,
            album: hit.album.title,
          });
          await persistEnrich();
          await clearEnrichAttempt(obj.sha);
          continue;
        }
        if (spotify) {
          const sp = await spotify.search(parsed);
          if (sp) {
            let artSha: string | null = null;
            if (sp.artUrl) {
              try {
                const res = await fetch(sp.artUrl, { signal: AbortSignal.timeout(15_000) });
                if (res.ok) {
                  const bytes = new Uint8Array(await res.arrayBuffer());
                  if (bytes.length > 1000) {
                    artSha = (await storeCoverBytes(env.dataDir, bytes)).sha;
                  }
                }
              } catch {
                artSha = null;
              }
            }
            enrich.set(obj.sha, {
              sha: obj.sha,
              artist: sp.artist,
              album: sp.album,
              year: sp.year,
              artSha,
              releaseId: sp.albumId != null ? `sp:${sp.albumId}` : null,
              releaseType: sp.albumType ?? null,
              trackNumber: sp.trackNumber,
              discNumber: null,
              totalTracks: null,
                            membership: [],
                            source: "spotify",
              enrichedAt: new Date().toISOString(),
            });
            log.info({
              event: "ENRICH_OK",
              source: "spotify",
              sha: obj.sha.slice(0, 8),
              artist: sp.artist,
              album: sp.album,
              year: sp.year,
              artSha: artSha?.slice(0, 8) ?? null,
            });
            if (sp.artistId) await artistImageFor(sp.artistId, sp.artist);
            await persistEnrich();
            await clearEnrichAttempt(obj.sha);
            continue;
          }
        }
        const member = await tryReleaseMembership(parsed, obj.sha);
        if (member) {
          enrich.set(obj.sha, {
            sha: obj.sha,
            artist: parsed.artist,
            album: member.album,
            year: null,
            artSha: null,
            releaseId: `mb:${member.releaseId}`,
            releaseType: member.type,
            trackNumber: member.position,
            discNumber: member.discNumber,
            totalTracks: null,
                        membership: [],
                        source: "musicbrainz",
            enrichedAt: new Date().toISOString(),
          });
          log.info({
            event: "ENRICH_REPARENT",
            sha: obj.sha.slice(0, 8),
            title: parsed.title,
            into: member.album,
            track: member.position,
          });
          await persistEnrich();
          await clearEnrichAttempt(obj.sha);
          continue;
        }
        if (discogs) {
          const dg = await discogs.search(parsed);
          if (dg) {
            let artSha: string | null = null;
            if (dg.artUrl) {
              try {
                const res = await fetch(dg.artUrl, { signal: AbortSignal.timeout(15_000) });
                if (res.ok) {
                  const bytes = new Uint8Array(await res.arrayBuffer());
                  if (bytes.length > 1000) {
                    artSha = (await storeCoverBytes(env.dataDir, bytes)).sha;
                  }
                }
              } catch {
                artSha = null;
              }
            }
            enrich.set(obj.sha, {
              sha: obj.sha,
              artist: dg.artist,
              album: dg.album,
              year: dg.year,
              artSha,
              releaseId: dg.albumId,
              releaseType: null,
              trackNumber: null,
              discNumber: null,
              totalTracks: null,
                            membership: [],
                            source: "discogs",
              enrichedAt: new Date().toISOString(),
            });
            log.info({
              event: "ENRICH_OK",
              source: "discogs",
              sha: obj.sha.slice(0, 8),
              artist: dg.artist,
              album: dg.album,
              year: dg.year,
            });
            await persistEnrich();
            await clearEnrichAttempt(obj.sha);
            continue;
          }
        }
        await noteEnrichAttempt(obj.sha);
        const attempt = enrichAttempts.get(obj.sha)!;
        log.info({
          event: "ENRICH_MISS",
          sha: obj.sha.slice(0, 8),
          parsed,
          attempts: attempt.attempts,
          retryInMs: enrichBackoffMs(attempt.attempts),
        });
      }

      const releaseGroups = releaseGroupShas();
      for (const [releaseId, shas] of releaseGroups) {
        if (!releaseId.startsWith("mb:")) continue;
        // Each album's track list is asked for once a week, or sooner when a
        // song of it arrives. Every pass used to ask for all of them, a second
        // apart, and one MusicBrainz could not answer was retried (12 s wait
        // each time) 217 times in a day (24 Oct).
        const checked = orderChecked.get(releaseId);
        if (
          checked != null &&
          checked.songs === shas.length &&
          Date.now() - Date.parse(checked.at) < WEEK_MS
        ) {
          continue;
        }
        let release = await mb.releaseWithRecordings(releaseId.slice(3));
        if (!release) {
          await sleep(12_000);
          release = await mb.releaseWithRecordings(releaseId.slice(3));
        }
        orderChecked.set(releaseId, { at: new Date().toISOString(), songs: shas.length });
        await persistOrderChecked();
        if (!release) {
          log.warn({ event: "ENRICH_ORDER_SKIP", release: releaseId.slice(0, 12) });
          continue;
        }
        await sleep(1_000);
        if (release.tracks.length > 0) {
          linkMeta.set(releaseId, {
            title: release.title,
            type: release.type,
            totalTracks: release.tracks.length,
            groupId: release.groupId,
            date: release.date,
          });
          await persistLinkMeta();
        }
        let changed = false;
        for (const sha of shas) {
          const entry = enrich.get(sha);
          if (entry && entry.totalTracks == null && release.tracks.length > 0) {
            enrich.set(sha, { ...entry, totalTracks: release.tracks.length });
            changed = true;
          }
          const e = enrich.get(sha);
          if (!e || e.trackNumber != null) continue;
          const probe = probeCache.get(sha);
          const meta = metaBySha.get(sha);
          const probeTitle = probe?.tags.title;
          const metaTitle = meta?.fileName
            ? meta.fileName.replace(/\.[^.]+$/, "").replace(/\s+/g, " ").trim()
            : null;
          const parsedTitle = metaTitle ? parseArtistTitle(metaTitle) : null;
          const title =
            probeTitle ??
            (parsedTitle && e.artist && normName(parsedTitle.artist) === normName(e.artist)
              ? parsedTitle.title
              : metaTitle);
          const durMs = probe?.durationMs ?? null;
          const candidates = [
            title,
            parsedTitle?.title ?? null,
            probeTitle,
            metaTitle,
          ].filter((t): t is string => t != null);
          const match = release.tracks.find((t) => {
            const titleOk = candidates.some(
              (c) =>
                bareTitle(t.title) === bareTitle(c) ||
                normTitle(t.title) === normTitle(c)
            );
            const durOk =
              t.lengthMs == null ||
              durMs == null ||
              Math.abs(t.lengthMs - durMs) <= 4000;
            return titleOk && durOk;
          });
          if (match && match.position > 0) {
            enrich.set(sha, {
              ...e,
              trackNumber: match.position,
              discNumber: match.discNumber,
            });
            changed = true;
            log.info({
              event: "ENRICH_ORDER",
              release: releaseId.slice(0, 12),
              track: match.position,
              title: match.title,
            });
          }
        }
        for (const [sha, e] of enrich) {
          if (!e.album || e.releaseId === releaseId) continue;
          const existing = e.membership.find((m) => m.id === releaseId);
          const probe = probeCache.get(sha);
          const meta = metaBySha.get(sha);
          const probeTitle = probe?.tags.title;
          const metaTitle = meta?.fileName
            ? meta.fileName.replace(/\.[^.]+$/, "").replace(/\s+/g, " ").trim()
            : null;
          const parsedTitle = metaTitle ? parseArtistTitle(metaTitle) : null;
          const title = probeTitle ?? parsedTitle?.title ?? metaTitle;
          if (!title) continue;
          const durMs = probe?.durationMs ?? null;
          const candidates = [
            title,
            parsedTitle?.title ?? null,
            probeTitle,
            metaTitle,
          ].filter((t): t is string => t != null);
          const match = release.tracks.find((t) => {
            const titleOk = candidates.some(
              (c) =>
                bareTitle(t.title) === bareTitle(c) ||
                normTitle(t.title) === normTitle(c)
            );
            const durOk =
              t.lengthMs == null ||
              durMs == null ||
              Math.abs(t.lengthMs - durMs) <= 4000;
            return titleOk && durOk;
          });
          if (match && match.position > 0) {
            if (
              existing &&
              existing.position === match.position &&
              existing.disc === match.discNumber
            ) {
              continue;
            }
            enrich.set(sha, {
              ...e,
              membership: existing
                ? e.membership.map((m) =>
                    m.id === releaseId
                      ? { id: releaseId, position: match.position, disc: match.discNumber }
                      : m
                  )
                : [
                    ...e.membership,
                    { id: releaseId, position: match.position, disc: match.discNumber },
                  ],
            });
            changed = true;
            log.info({
              event: "ENRICH_CROSSLINK",
              release: releaseId.slice(0, 12),
              track: match.position,
            });
          }
        }
        if (changed) await persistEnrich();
      }

      const refreshDiscographies = async () => {
        if (Date.now() - lastDiscographySweep < 3_600_000) return;
        lastDiscographySweep = Date.now();
        const names = [
          ...new Set(
            [...enrich.values()].map((e) => e.artist).filter((n): n is string => n != null)
          ),
        ];
        let changed = false;
        for (const name of names) {
          const cached = discographies.get(normName(name));
          if (cached && Date.now() - cached.fetchedAt < 7 * 86_400_000) continue;
          const d = await mb.artistDiscography(name);
          if (!d) continue;
          discographies.set(normName(name), { ...d, name, fetchedAt: Date.now() });
          changed = true;
          log.info({
            event: "DISC_GROUP_SYNCED",
            artist: normName(name).slice(0, 20),
            groups: d.groups.length,
          });
        }
        if (changed) await persistDiscographies(discographyFile, discographies);
      };
      await refreshDiscographies();

      // Covers for records we do not have. Without them the suggestion rail
      // is a wall of generated tiles; a real sleeve is what makes it read as
      // "go and get this". Stored in the same release-art map, keyed the same
      // way, so a cover fetched here is already in place if the album later
      // arrives.
      const refreshMissingArtwork = async (): Promise<void> => {
        const manifest = await manifestBuilder();
        const perArtist = new Map<string, number>();
        for (const t of manifest.tracks) {
          const act = (t.primaryArtist || t.artist || "").trim();
          if (act !== "") perArtist.set(act, (perArtist.get(act) ?? 0) + 1);
        }
        const wanted = missingFromCollection(
          [...perArtist].map(([name, tracks]) => ({ name, tracks })),
          discographies,
          manifest.releases,
          { limit: MISSING_ART_PER_CYCLE * 5 }
        );
        let changed = false;
        let reported = false;
        let fetched = 0;
        for (const g of wanted) {
          // Bounded per cycle: this is a nice-to-have rail, and the whole
          // catalogue of every act would be hundreds of lookups at once.
          if (fetched >= MISSING_ART_PER_CYCLE) break;
          const key = releaseArtKey(g.forArtist, g.title);
          if (releaseArt.has(key)) continue;
          const missedAt = releaseArtMisses.get(key);
          if (missedAt != null && Date.now() - Date.parse(missedAt) < WEEK_MS) {
            continue;
          }
          try {
            const candidates = await deezer.searchAlbumCandidates(
              g.forArtist,
              g.title
            );
            // Both names must match. A cover is a claim about which record
            // this is, and the wrong sleeve is worse than none -- more so
            // here, where the cover is the only thing identifying an album
            // the owner has never seen.
            const match = candidates.find(
              (c) =>
                sameArtistName(c.artist, g.forArtist) &&
                normName(c.title) === normName(g.title)
            );
            if (match?.coverUrl == null) {
              releaseArtMisses.set(key, new Date().toISOString());
              changed = true;
              continue;
            }
            const res = await fetch(match.coverUrl, {
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) continue;
            const bytes = new Uint8Array(await res.arrayBuffer());
            if (bytes.length < 1000) continue;
            const { sha } = await storeCoverBytes(env.dataDir, bytes);
            releaseArt.set(key, sha);
            releaseArtMisses.delete(key);
            changed = true;
            fetched += 1;
            log.info({
              event: "MISSING_ART",
              source: "deezer",
              release: `${g.forArtist} — ${g.title}`,
              artSha: sha.slice(0, 8),
            });
          } catch (e) {
            if (!(e instanceof DeezerUnavailable)) throw e;
            // Transport down: stop, and record nothing. A miss cached now
            // would read as "this album has no cover" for a week.
            if (!reported) {
              log.warn({ event: "DEEZER_UNAVAILABLE", err: String(e) });
              reported = true;
            }
            break;
          }
        }
        if (changed) await persistReleaseArt();
      };
      await refreshMissingArtwork();

      } finally {
        enrichPassRunning = false;
      }
    };

    let lastDropped = -1;
    // What the last manifest left out because no copy could play; the
    // Soulseek pass (resource.ts) looks for these.
    let lastGoneProbes: ProbeResult[] = [];
    const replacementsFile = join(env.dataDir, "replacements.json");
    const manifestBuilder = async () => {
      const metaBySha = state.allSeenMeta();
      const objects = await store.listObjects();
      const artistNames = new Set([...artists.keys(), ...artistMeta.keys()]);
      const artistList = [...artistNames].map((name) => {
        const meta = artistMeta.get(name);
        return {
          name,
          artSha: artists.get(name) ?? null,
          ...(meta && meta.tags.length > 0 ? { tags: meta.tags } : {}),
          ...(meta && meta.listeners != null ? { listeners: meta.listeners } : {}),
          ...(meta && meta.tags.length > 0 ? { genres: genresFromTags(meta.tags) } : {}),
        };
      });
      const enrichForManifest = new Map<string, TrackEnrichment>();
      for (const [sha, e] of enrich) {
        enrichForManifest.set(sha, {
          artist: e.artist,
          album: e.album,
          year: e.year,
          artSha: e.artSha,
          releaseId: e.releaseId,
          releaseType: e.releaseType,
          trackNumber: e.trackNumber,
          discNumber: e.discNumber,
          totalTracks: e.totalTracks,
          membership: e.membership,
        });
      }
      // Only list what can be played: held here, or sourced from a channel we
      // still ingest from. Hidden, never deleted (see playableOnly).
      // A source Telegram has said is gone does not count (see audit.ts).
      // Neither does R2: it is the fetch worker's evicting cache, and the
      // publish ledger kept saying "held" for copies long since evicted
      // (all 42 gone-source copies it claimed were missing, 16 Oct).
      const liveShas = new Set(state.liveSightingsFor(channelIds).map((r) => r.sha));
      const allProbes = [...probeCache.values()];
      // Loaded before anything below reads it (redundant files are left out
      // of the playable list; replacements point lost copies at live ones).
      const replacements = await loadReplacements(replacementsFile);
      const { kept: playableUnfiltered, dropped } = playableOnly(
        allProbes,
        (sha) => store.has(sha),
        liveShas
      );
      const playableProbes = playableUnfiltered.filter((p) => replacements.redundant[p.sha] == null);
      const keptShas = new Set(playableProbes.map((p) => p.sha));
      const goneProbes = allProbes.filter((p) => !keptShas.has(p.sha));
      lastGoneProbes = goneProbes;
      const replacedBy = new Map(Object.entries(replacements.bySha).map(([lost, r]) => [lost, r.sha]));
      // Redundant re-sourced files stand behind the copy already listed.
      for (const [file, target] of Object.entries(replacements.redundant)) replacedBy.set(file, target);
      if (dropped !== lastDropped) {
        lastDropped = dropped;
        log.info({ event: "MANIFEST_HIDES_UNPLAYABLE", count: dropped });
      }
      const built = buildManifest(
        playableProbes,
        metaBySha,
        enrichForManifest,
        objects,
        artistList,
        linkMeta,
        state.allAddedAt(),
        embeddedArt,
        releaseArt,
        lyricStore.forManifest(),
        goneProbes,
        replacedBy
      );
      // The library as the about pages and their pass see it (about.ts).
      aboutTracks = built.tracks;
      return built;
    };

    // Publish watermarks: rows newer than rowsSince, manifest when its
    // integrity moves. rowsSince is kept on disk: kept in memory, every
    // restart re-sent all ~2,600 rows, and a day of restarts and retries went
    // over D1's free write cap (24 Oct). Once a week the full set goes
    // anyway, so a row the edge lost comes back; rows it has cost nothing
    // (the edge ignores them).
    const watermarkFile = join(env.dataDir, "publish-watermark.json");
    const FULL_EVERY_MS = 7 * 24 * 3600_000;
    let rowsSince: string | null = null;
    let fullSentAt = 0;
    try {
      const saved = JSON.parse(await readFile(watermarkFile, "utf8")) as { rowsSince?: string; fullSentAt?: number };
      if (typeof saved.fullSentAt === "number" && Date.now() - saved.fullSentAt < FULL_EVERY_MS) {
        rowsSince = typeof saved.rowsSince === "string" ? saved.rowsSince : null;
        fullSentAt = saved.fullSentAt;
      }
    } catch {
      // None yet, or unreadable: send the full set once.
    }
    const saveWatermark = async () => {
      try {
        await writeFile(`${watermarkFile}.tmp`, JSON.stringify({ rowsSince, fullSentAt }));
        await rename(`${watermarkFile}.tmp`, watermarkFile);
      } catch (e) {
        log.warn({ event: "WATERMARK_SAVE_FAILED", err: String(e).slice(0, 160) });
      }
    };
    let lastIntegrity: string | null = null;

    // The channels read, plus the archive chat even when it is not read: a BYOB box archives into the shared group
    // without scanning it (archive.ts sightingChats). Scanning itself only ever covers `channels`.
    const archiveChat = archiveChatFrom(process.env, channels.map((c) => String(c.id)));
    const channelIds = sightingChats(
      channels.map((c) => String(c.id)),
      archiveChat,
    );
    const publishNow = async (): Promise<void> => {
      if (!env.publishUrl || !env.publishKey) return;
      try {
        const manifest = await manifestBuilder();
        const integrity = (manifest as { integrity?: unknown }).integrity ?? null;
        if (rowsSince !== null && Date.now() - fullSentAt >= FULL_EVERY_MS) rowsSince = null;
        const { rows, watermark } = selectNewRows(state.sightingsFor(channelIds), rowsSince);
        const manifestChanged = typeof integrity === "string" && integrity !== lastIntegrity;
        if (rows.length === 0 && !manifestChanged) return;
        const done = await publishCloud({
          url: env.publishUrl,
          key: env.publishKey,
          manifest,
          lean: leanManifest(manifest),
          rows,
          log,
        });
        if (done !== null) {
          const wasFull = rowsSince === null;
          const moved = watermark !== rowsSince;
          rowsSince = watermark;
          if (wasFull) fullSentAt = Date.now();
          if (moved || wasFull) await saveWatermark();
          if (manifestChanged && typeof integrity === "string") lastIntegrity = integrity;
        }
      } catch (e) {
        log.warn({ event: "PUBLISH_FAILED", err: String(e).slice(0, 200) });
      }
    };
    // As each file lands, show it: at most one publish per 30 s, never two at
    // once, and one trailing publish so the last file is never left unshown.
    // The download pacing is untouched; this only changes when results appear.
    const publishSoon = coalesce(publishNow, 30_000);

    // A play that finds its source gone shows the live copy next manifest.
    onDemand.onGone = () => publishSoon.request();

    // Every source checked about once a week, a few minutes after start so it
    // never competes with the first scan. Reads only; see audit.ts.
    let auditRunning = false;
    const auditIfDue = async (): Promise<void> => {
      if (auditRunning || !auditDue(state.data.auditedAt, new Date())) return;
      auditRunning = true;
      try {
        const r = await auditSources(client, state, log, { channelIds });
        if (r.gone > 0) publishSoon.request();
      } finally {
        auditRunning = false;
      }
      await resourceIfConfigured();
    };

    // Songs with no copy left are looked for on Soulseek (slskd), one at a
    // time, capped per day. Off unless slskd is configured.
    const slsk = slskdConfig();
    let resourceRunning = false;
    // Set once the getter exists (below, with the server).
    let gettersBusy: () => boolean = () => false;
    let getsWaiting: () => boolean = () => false;
    const resourceIfConfigured = async (): Promise<void> => {
      // A get on request is using the downloads folder this pass clears.
      if (!slsk || resourceRunning || gettersBusy()) return;
      resourceRunning = true;
      try {
        const m = await manifestBuilder();
        const pointed = new Set(m.tracks.flatMap((t) => t.dupeShas));
        // Songs lost to a deleted message (audit, play) first: those were
        // playing until recently. Then the ones hidden for longer, whose only
        // source was a channel no longer ingested.
        const recentlyGone = new Set(
          state.sightingsFor(channelIds).filter((r) => state.isGone(String(r.chat), r.msg)).map((r) => r.sha)
        );
        const norm = (x: string | null | undefined) => (x ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "");
        const listed = m.tracks.map((t) => ({
          sha: t.sha,
          artist: norm(t.primaryArtist || t.artist),
          title: norm(t.title),
          durationMs: t.durationMs ?? null,
        }));
        const inLibrary = (w: { artist: string; title: string; durationMs?: number | null }) => {
          const a = norm(w.artist.split(/[,;/&]| feat/i)[0]);
          const ti = norm(w.title);
          const hit = listed.find(
            (t) =>
              t.title === ti &&
              (t.artist.includes(a) || a.includes(t.artist)) &&
              (w.durationMs == null || t.durationMs == null || Math.abs(t.durationMs - w.durationMs) <= 3000)
          );
          return hit?.sha ?? null;
        };
        const lost = lastGoneProbes
          .filter((p) => !pointed.has(p.sha))
          .sort((a, b) => Number(recentlyGone.has(b.sha)) - Number(recentlyGone.has(a.sha)));
        const commit = async (path: string, size: number) => {
          const staging = await store.beginStaging();
          await rename(path, staging.path);
          return (await staging.done(size)).sha;
        };
        let foundAny = false;
        if (lost.length > 0) {
        log.info({ event: "SOULSEEK_PASS", lost: lost.length });
        const r = await resourceLost(lost, {
          api: new SlskdApi(slsk.url, slsk.apiKey),
          downloadsDir: join(env.dataDir, "soulseek", "downloads"),
          probe: (path, size) => probeFile("pending", size, path),
          commit: async (path, size) => {
            const staging = await store.beginStaging();
            await rename(path, staging.path);
            return (await staging.done(size)).sha;
          },
          ledgerPath: replacementsFile,
          log,
          inLibrary,
          shouldYield: () => getsWaiting(),
        });
        log.info({ event: "SOULSEEK_PASS_DONE", ...r });
        if (r.found > 0) foundAny = true;
        }
        // Then albums held in part: their missing songs (complete.ts).
        const albums = partialAlbums(m.releases);
        if (albums.length > 0) {
          const c = await completeAlbums(albums, {
            deezer,
            api: new SlskdApi(slsk.url, slsk.apiKey),
            downloadsDir: join(env.dataDir, "soulseek", "downloads"),
            probe: (path, size) => probeFile("pending", size, path),
            commit,
            inLibrary: (w) =>
              inLibrary({ artist: w.artist, title: w.title, durationMs: w.durationMs ?? null }),
            ledgerPath: replacementsFile,
            log,
            shouldYield: () => getsWaiting(),
          });
          log.info({ event: "COMPLETE_PASS_DONE", ...c });
          if (c.found > 0) foundAny = true;
        }
        if (foundAny) {
          await runEnrichPass();
          publishSoon.request();
          // New songs are only here until the archive pass sends them up.
          void archiveAndPrune();
        }
      } catch (e) {
        log.error({ event: "SOULSEEK_PASS_FAILED", err: String(e) });
      } finally {
        resourceRunning = false;
      }
    };
    setTimeout(() => void resourceIfConfigured(), 6 * 60_000).unref?.();
    setInterval(() => void resourceIfConfigured(), 6 * 60 * 60_000).unref?.();
    setTimeout(() => void auditIfDue(), 3 * 60_000).unref?.();
    setInterval(() => void auditIfDue(), 6 * 60 * 60_000).unref?.();

    // Telegram is the library's home and the box a cache (archive.ts). Songs
    // only held here go up to the archive channel; then the store is held to
    // TUNESD_CACHE_MAX_BYTES, evicting only what Telegram still holds.
    const cacheMax = Number(process.env["TUNESD_CACHE_MAX_BYTES"] ?? NaN);
    let archiveRunning = false;
    // Songs Telegram would not take as audio (archiveAll fills it): left out
    // until the next restart, not uploaded and deleted again every hour.
    const archiveRejected = new Set<string>();
    const archiveAndPrune = async (): Promise<void> => {
      if (archiveRunning) return;
      archiveRunning = true;
      try {
        if (Number.isFinite(archiveChat) && channelIds.includes(String(archiveChat))) {
          const live = liveShas(state, channelIds);
          const redundant = new Set([...Object.keys((await loadReplacements(replacementsFile)).redundant), ...archiveRejected]);
          const todo = needsArchive(
            await store.listObjects(),
            live,
            (sha) => probeCache.get(sha)?.audioSha ?? undefined,
            redundant,
          );
          if (todo.length > 0) {
            log.info({ event: "ARCHIVE_PASS", todo: todo.length });
            const r = await archiveAll(
              {
                store,
                state,
                tg: client,
                archiveChat,
                meta: (sha) => {
                  const p = probeCache.get(sha);
                  return p
                    ? { title: p.tags?.title, artist: p.tags?.artist, album: p.tags?.album, durationMs: p.durationMs ?? undefined, codec: p.codec ?? undefined }
                    : undefined;
                },
                log,
                sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
                rejected: archiveRejected,
              },
              todo,
              { max: 40, pauseMs: 20_000 },
            );
            log.info({ event: "ARCHIVE_PASS_DONE", ...r });
            if (r.uploaded > 0) publishSoon.request();
          }
        }
        if (Number.isFinite(cacheMax) && cacheMax > 0) {
          const r = await store.prune(cacheMax, evictable(state, channelIds));
          if (r.removed > 0) log.info({ event: "CACHE_PRUNED", ...r });
        }
      } catch (e) {
        log.error({ event: "ARCHIVE_PASS_FAILED", err: String(e) });
      } finally {
        archiveRunning = false;
      }
    };
    setTimeout(() => void archiveAndPrune(), 12 * 60_000).unref?.();
    setInterval(() => void archiveAndPrune(), 60 * 60_000).unref?.();

    // New audio goes up to R2 from the local copy straight away, so a friend's
    // first play of it is a cache hit rather than a cold Telegram fetch.
    const audioLedgerFile = join(env.dataDir, "audio-published.json");
    const audioLedger: Record<string, string> = {};
    try {
      const raw = JSON.parse(await readFile(audioLedgerFile, "utf8")) as { audio?: Record<string, string> };
      Object.assign(audioLedger, raw.audio ?? {});
    } catch {
      void undefined; // first run
    }
    // publishAudioFile appends /audio/<sha> itself, so the base is the
    // /internal prefix (…/internal/publish -> …/internal), not …/internal/audio.
    const audioBase = env.publishUrl?.replace(/\/publish\/?$/, "") ?? "";
    const audioPusher =
      env.publishUrl && env.publishKey && audioBase !== env.publishUrl && audioBase !== ""
        ? new AudioPusher(audioLedger, {
            log,
            read: async (sha) => {
              if (!store.has(sha)) return null;
              return new Uint8Array(await readFile(store.pathOf(sha)));
            },
            put: (sha, bytes) =>
              publishAudioFile({
                baseUrl: audioBase,
                key: env.publishKey as string,
                sha,
                bytes,
                log,
              }),
            save: async (ledger) => {
              await writeFile(audioLedgerFile, JSON.stringify({ audio: ledger }, null, 1));
            },
          })
        : null;
    // Whatever the box holds that R2 has not been sent, newest first.
    const queueAudioBacklog = async (): Promise<void> => {
      if (!audioPusher) return;
      const held = await store.listObjects();
      const dated = await Promise.all(
        held.map(async (o) => {
          try {
            return { sha: o.sha, at: (await stat(store.pathOf(o.sha))).mtimeMs };
          } catch {
            return { sha: o.sha, at: 0 };
          }
        })
      );
      audioPusher.enqueue(selectAudioToBackfill(dated.sort((a, b) => b.at - a.at).map((d) => d.sha), audioLedger, () => true));
    };
    ingestHooks.onDownloaded = ({ sha }) => {
      audioPusher?.enqueue([sha]);
      publishSoon.request();
    };

    // Telegram tells us about new posts; the poll below is only the safety net.
    const wake = new Wake({ settleMs: 5_000, minGapMs: 20_000 });

    // Fetch lyrics for tracks that have none, a few at a time. Not awaited by
    // the cycle: a slow or absent LRCLIB must never delay the scan schedule.
    let lyricPassRunning = false;
    /** A song's audio from the box's own copy in R2, to a temp file, for
     *  reading its moments; null when it is not there or cannot be had. */
    const readFromR2 = async (sha: string): Promise<string | null> => {
      try {
        const res = await fetch(`${audioBase}/audio/${sha}`, {
          headers: { authorization: `Bearer ${env.publishKey}` },
          signal: AbortSignal.timeout(120_000),
        });
        if (!res.ok) return null;
        const dir = join(env.dataDir, "tmp-beats");
        await mkdir(dir, { recursive: true });
        const file = join(dir, sha);
        await writeFile(file, new Uint8Array(await res.arrayBuffer()));
        return file;
      } catch {
        return null;
      }
    };

    const fetchLyrics = async (): Promise<void> => {
      if (lyricPassRunning) return;
      lyricPassRunning = true;
      try {
        const m = await manifestBuilder();
        const targets: LyricTarget[] = m.tracks.map((t) => ({
          sha: t.sha,
          title: t.title,
          artist: t.primaryArtist ?? t.artist,
          album: t.album,
          durationMs: t.durationMs,
        }));
        const r = await runLyricPass({
          tracks: targets,
          store: lyricStore,
          client: lyricChain,
          limit: 40,
        });
        if (r.found > 0 || r.none > 0 || r.upgraded > 0 || r.stoppedEarly) {
          log.info({ event: "LYRICS_PASS", ...r });
        }
      } catch (e) {
        log.warn({ event: "LYRICS_PASS_FAILED", err: String(e).slice(0, 200) });
      }
      // Where each timed song hits (beats.ts), for the ones held here: ~2 s
      // of ffmpeg each, a few at a time so a scan is never held up long.
      try {
        let read = 0;
        let moments = 0;
        // Songs held here are read from disk; the rest from the box's own
        // copy in R2, a few a pass, so the whole library gets its moments
        // without fetching anything from Telegram (24 Oct).
        let fromR2 = 0;
        for (const sha of lyricStore.needingBeats()) {
          if (read >= 20) break;
          let path: string | null = null;
          let temp = false;
          if (store.has(sha)) {
            path = store.pathOf(sha);
          } else if (fromR2 < 6 && audioLedger[sha] && env.publishKey && audioBase) {
            path = await readFromR2(sha);
            temp = path != null;
            if (temp) fromR2++;
          }
          if (!path) continue;
          // A file ffmpeg cannot read is recorded as having no moments, so
          // it is not tried again every pass.
          const m = await analyzeBeats(path).catch((e: unknown) => {
            log.warn({ event: "BEATS_READ_FAILED", sha, err: String(e).slice(0, 200) });
            return { drops: [], breaks: [], pulse: [], quiet: [] };
          });
          if (temp) await rm(path, { force: true });
          await beatStore.set(sha, m);
          read++;
          if (m.drops.length || m.breaks.length) moments++;
        }
        if (read > 0) {
          log.info({ event: "BEATS_PASS", read, withMoments: moments });
          publishSoon.request();
        }
      } catch (e) {
        log.warn({ event: "BEATS_PASS_FAILED", err: String(e).slice(0, 200) });
      } finally {
        lyricPassRunning = false;
      }
    };

    const run = async (): Promise<void> => {
      wake.started();
      const result = await engine.runCycle(channels);
      log.info({
        event: "CYCLE_DONE",
        channels: result.channels,
        aborted: result.aborted,
        reason: result.reason,
      });
      // Best effort and not awaited: the scan schedule is ban-safety, publishing
      // must not shift it, and a failure only logs.
      void fetchLyrics();
      publishSoon.request();
      void queueAudioBacklog().catch((e) =>
        log.warn({ event: "AUDIO_BACKLOG_FAILED", err: String(e).slice(0, 160) })
      );
      return;
    };

    if (mode === "serve") {
      let shuttingDown = false;
      const shutdown = (sig: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        log.info({ event: "SHUTDOWN", signal: sig });
        void client
          .disconnect()
          .then(() => process.exit(0))
          .catch(() => process.exit(0));
      };
      process.on("SIGINT", () => shutdown("SIGINT"));
      process.on("SIGTERM", () => shutdown("SIGTERM"));
      log.info({ event: "TUNESD_START", channels: channels.map((c) => c.id) });
      // A promise that fails with nobody waiting on it (a fire-and-forget
      // pass, a timer) would end the process under Node's default: everyone's
      // queued gets and every in-memory watermark with it, for an error that
      // concerned one background task. Said loudly, and the daemon carries on.
      process.on("unhandledRejection", (reason) => {
        log.error({ event: "UNHANDLED_REJECTION", err: String(reason).slice(0, 300) });
      });

      // App updates. Null without a token, and the server simply reports "no
      // update" — a daemon that only serves music is unaffected.
      const updates = env.updateToken
        ? new UpdateFeed(
            env.updateRepo,
            env.updateToken,
            join(env.dataDir, "updates"),
            log,
          )
        : null;
      // The computer's build, from the same releases (updates.ts LINUX).
      const linuxUpdates = env.updateToken
        ? new UpdateFeed(
            env.updateRepo,
            env.updateToken,
            join(env.dataDir, "updates"),
            log,
            fetch,
            LINUX,
          )
        : null;
      if (updates) {
        // Not awaited: the library must not wait on GitHub to start serving.
        void updates.poll();
        void linuxUpdates?.poll();
        const updateTimer = setInterval(() => {
          void updates.poll();
          void linuxUpdates?.poll();
        }, env.updatePollMs);
        // Otherwise the interval keeps the process alive through a shutdown
        // that has already finished everything else.
        updateTimer.unref();
      }
      // Songs got on request from search (getter.ts). Same checks and store
      // as the background passes, which wait for a get and vice versa.
      const getterNorm = (x: string | null | undefined) =>
        (x ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "");
      let getterReleases = new Map<string, ManifestV3["releases"][number]>();
      let getterListed: Array<{ sha: string; artist: string; title: string; durationMs: number | null }> = [];
      const refreshListed = async () => {
        const m = await manifestBuilder();
        getterReleases = new Map(m.releases.map((r) => [r.id, r]));
        getterListed = m.tracks.map((t) => ({
          sha: t.sha,
          artist: getterNorm(t.primaryArtist || t.artist),
          title: getterNorm(t.title),
          durationMs: t.durationMs ?? null,
        }));
      };
      await refreshListed().catch(() => undefined);
      setInterval(() => void refreshListed().catch(() => undefined), 60_000).unref?.();
      const getter = slsk
        ? new Getter({
            api: new SlskdApi(slsk.url, slsk.apiKey),
            downloadsDir: join(env.dataDir, "soulseek", "downloads"),
            probe: (path, size) => probeFile("pending", size, path),
            commit: async (path, size) => {
              const staging = await store.beginStaging();
              await rename(path, staging.path);
              return (await staging.done(size)).sha;
            },
            inLibrary: (w) => {
              const a = getterNorm(w.artist.split(/[,;/&]| feat/i)[0]);
              const ti = getterNorm(w.title);
              const hit = getterListed.find(
                (t) =>
                  t.title === ti &&
                  (t.artist.includes(a) || a.includes(t.artist)) &&
                  (w.durationMs == null || t.durationMs == null || Math.abs(t.durationMs - w.durationMs) <= 3000)
              );
              return hit?.sha ?? null;
            },
            afterCommit: async () => {
              await runEnrichPass();
              await refreshListed();
              publishSoon.request();
              void archiveAndPrune();
            },
            deezer,
            release: (id) => getterReleases.get(id) ?? null,
            passRunning: () => resourceRunning,
            statePath: join(env.dataDir, "soulseek", "gets.json"),
            log,
          })
        : null;
      gettersBusy = () => getter?.busy ?? false;
      getsWaiting = () => getter?.waiting ?? false;

      const server = new ManifestServer(
        store,
        join(env.dataDir, "covers"),
        manifestBuilder,
        env.port,
        log,
        () => discographies,
        (q) => mb.searchArtists(q),
        (q) => mb.searchReleaseGroups(q),
        async (name) => {
          const d = await mb.artistDiscography(name);
          if (!d) return null;
          const entry: ArtistDiscography = { ...d, name, fetchedAt: Date.now() };
          discographies.set(normName(name), entry);
          await persistDiscographies(discographyFile, discographies);
          return entry;
        },
        () => releaseArt,
        env.host,
        updates,
        onDemand,
        lyricStore,
        // A listener's lyrics go to the edge soon, not at the next scan.
        () => publishSoon.request(),
        getter,
        new ClipMaker(join(env.dataDir, "tmp-clips")),
        linuxUpdates,
        about
      );
      await server.start();
      // Lyrics are asked for on their own beat as well as after each scan: a
      // pass is forty tracks, and a library of a thousand should not wait
      // forty scans for them. The first one starts soon after launch.
      setTimeout(() => void fetchLyrics(), 15_000).unref();
      setInterval(() => void fetchLyrics(), 120_000).unref();
      // Genius, at a walk: 20 songs every 3 minutes, a few seconds apart, so
      // the library's credits fill in over a day or so (about.ts).
      setTimeout(() => void aboutPass(), 60_000).unref();
      setInterval(() => void aboutPass(), 180_000).unref();
      void runEnrichPass()
        .then(() => publishSoon.request())
        .catch((e) => log.error({ event: "ENRICH_PASS_ERROR", err: String(e) }));
      const enrichTimer = setInterval(() => {
        void runEnrichPass()
          .then(() => publishSoon.request())
          .catch((e) => log.error({ event: "ENRICH_PASS_ERROR", err: String(e) }));
      }, 90_000);
      process.on("exit", () => clearInterval(enrichTimer));

      if (immediate) {
        try {
          await run();
        } catch (e) {
          log.error({ event: "CYCLE_FAILED", err: String(e) });
        }
      }
      for (const ch of channels) {
        void client
          .watchChannel(ch.id, () => wake.poke())
          .catch((e) => log.warn({ event: "WATCH_FAILED", channel: ch.id, err: String(e).slice(0, 160) }));
      }
      while (!shuttingDown) {
        const why = await wake.wait(scanCadenceMs);
        if (why === "push") log.info({ event: "SCAN_WAKE", reason: "telegram-push" });
        if (shuttingDown) break;
        try {
          await run();
        } catch (e) {
          if (e instanceof PermanentError) {
            log.error({ event: "FATAL", err: String(e) });
            process.exit(1);
          }
          log.error({ event: "CYCLE_FAILED", err: String(e) });
          await sleep(60_000);
        }
      }
    } else if (mode === "once") {
      await run();
      await client.disconnect();
    } else {
      throw new Error(`unknown mode: ${mode}`);
    }
  } catch (e) {
    console.error(String(e));
    process.exit(1);
  }
}

void main();