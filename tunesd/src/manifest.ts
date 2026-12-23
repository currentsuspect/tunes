import type { Genre } from "./genres.js";
import { createHash } from "node:crypto";

import { normalizeArtistName, parseCredits, releaseArtistOf, stripFeatured } from "./credits.js";
import { parseArtistTitle } from "./enrich.js";
import type { ProbeResult } from "./probe.js";

export interface ManifestTrack {
  sha: string;
  size: number;
  codec: string | null;
  sampleRate: number | null;
  channels: number | null;
  bitrate: number | null;
  durationMs: number | null;
  title: string;
  artist: string;
  album: string;
  year: string | null;
  artSha: string | null;
  releaseId: string | null;
  releaseIds: string[];
  trackNumber: number | null;
  discNumber: number | null;
  // Emitted since v4 but previously undeclared here.
  totalTracks: number | null;
  // The act this track belongs to, with guest credits separated out. `artist`
  // stays exactly as the tagger wrote it for display.
  primaryArtist: string;
  featured: string[];
  /**
   * Other objects holding this exact same recording. They stay on disk and
   * stay downloadable by sha — dedupe marks, it never deletes (AGENTS.md).
   */
  dupeShas: string[];
  addedAt: string | null;
  // v4: embedded tag values from ffprobe, exposed so the app can
  // implement a local-wins policy for identity fields.
  embeddedTitle: string | null;
  embeddedArtist: string | null;
  embeddedAlbum: string | null;
  embeddedYear: string | null;
  lyrics: string | null;
  lyricsSource: string | null;
  /** A short stamp of [lyrics] (null when there are none): a device holding
   *  the same stamp has the same words and need not fetch them, which is what
   *  lets the lean manifest leave the words out (leanManifest). */
  lyricsRev?: string | null;
}

export interface ManifestRelease {
  id: string;
  title: string;
  artist: string;
  year: string | null;
  artSha: string | null;
  type: string | null;
  totalTracks: number | null;
  groupId: string | null;
  trackShas: string[];
  tracks: Array<{ sha: string; trackNumber: number | null; discNumber: number | null }>;
}

export interface ManifestArtist {
  name: string;
  artSha: string | null;
  /** Crowd tags, only ever from a provider row whose name matched exactly. */
  tags?: string[];
  /** Provider listener count, as a rough popularity signal. */
  listeners?: number | null;
  /** Clean genres from [tags] (genres.ts), strongest first. What genre
   * mixes and discovery should read; [tags] stay for older apps. */
  genres?: Genre[];
}

export interface ManifestV4 {
  schema: 4;
  generatedAt: string;
  integrity: string;
  tracks: ManifestTrack[];
  releases: ManifestRelease[];
  artists: ManifestArtist[];
}

// Schema 3 was the v3 wire format. Keep the type so callers that import
// ManifestV3 still compile while the app rolls over to v4.
export type ManifestV3 = ManifestV4;

export interface TrackMeta {
  caption: string | null;
  fileName: string | null;
}

export interface TrackEnrichment {
  artist: string | null;
  album: string | null;
  year: string | null;
  artSha: string | null;
  releaseId: string | null;
  releaseType: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  totalTracks: number | null;
  membership: Array<{ id: string; position: number | null; disc: number | null }>;
}

export interface ReleaseLinkMeta {
  title: string;
  type: string | null;
  totalTracks: number | null;
  groupId?: string | null;
  date?: string | null;
}

/** Remembers what a text works out to. A build cleans the same few thousand
 * names and titles over and over; doing it each time held the whole daemon,
 * streams included, for over a second at least once a minute (24 Dec). */
function remembered<T>(work: (s: string) => T, most = 50_000): (s: string) => T {
  const known = new Map<string, T>();
  return (s) => {
    let out = known.get(s);
    if (out === undefined) {
      if (known.size > most) known.clear();
      out = work(s);
      known.set(s, out);
    }
    return out;
  };
}

export const normalize = remembered((s) => s.toLowerCase().replace(/\s+/g, " ").trim());

const norm = normalize;

const CATEGORY_RELEASES = new Set([
  "alt rap", "rap", "hip hop", "hip-hop", "r&b", "rnb", "drill", "afrobeats",
  "house", "techno", "edm", "rock", "pop", "indie", "metal", "jazz", "grime",
  "phonk", "soul", "gospel", "reggae", "dancehall", "amapiano", "trap",
  "ambient", "lo-fi", "lofi", "classical", "drum and bass", "dnb", "garage",
  "synthwave", "vaporwave", "punk", "country", "folk", "blues", "funk",
  "disco", "latin", "k-pop", "j-pop", "soundtrack", "instrumental",
  "remixes", "remix", "greatest hits", "best of", "hits", "singles",
]);

/**
 * An album tag that names a playlist or a bootleg collection rather than a
 * record: "Rap 2020", "Top Hits", "King of Pop (Greatest Hits Mexican
 * Collection) CD1". Songs ripped from playlists and shared on Soulseek carry
 * these, often with the playlist's picture baked in, so the song shows up
 * under the wrong name and someone else's face (24 Oct: Make Believe,
 * Smooth Criminal).
 *
 * The name alone is not enough to overrule a file: callers also require that
 * the library holds only a song or two under it ([PLAYLIST_ALBUM_MAX]), so a
 * real "Greatest Hits" someone owns whole stays as it is.
 */
export function isPlaylistAlbum(title: string): boolean {
  const t = title.trim();
  if (t === "") return false;
  if (isCategoryRelease(t)) return true;
  // A genre or mood and a year: "Rap 2020", "Hip Hop Hits 2019".
  if (/^[a-z&'+\- ]{2,24}\s(hits\s)?(19|20)\d\d$/i.test(t) && !/^\d/.test(t)) return true;
  return /\b(top hits|greatest hits|hits of (the )?(19|20)\d\d|best of (19|20)\d\d|collection|playlist|various artists|now that'?s what|compilation|mixtape vol)\b|\bcd ?\d+\b|\bdisc ?\d+\b/i.test(t);
}

/** At most this many songs under a playlist-looking album, or it is a real
 * album the listener holds and is left alone. */
export const PLAYLIST_ALBUM_MAX = 2;

/** The cover an album shows: the one most of its songs carry. A tie keeps
 * [current] when it is among the leaders, else the lowest sha, so the
 * answer does not change from one build to the next. */
export function albumCover(arts: Array<string | null>, current: string | null): string | null {
  const votes = new Map<string, number>();
  for (const a of arts) if (a != null) votes.set(a, (votes.get(a) ?? 0) + 1);
  if (votes.size === 0) return current;
  const top = Math.max(...votes.values());
  const leaders = [...votes].filter(([, n]) => n === top).map(([a]) => a).sort();
  return current != null && leaders.includes(current) ? current : leaders[0]!;
}

export function isCategoryRelease(title: string): boolean {
  return CATEGORY_RELEASES.has(norm(title));
}

/** A title for comparing: curly and straight quotes are one character, so
 * "AMERIKA’S NEXT TOP PARTY!" and "AMERIKA'S NEXT TOP PARTY!" are one album. */
const sameTitle = remembered((title) => norm(title).replace(/[‘’ʼ`´]/g, "'").replace(/[“”]/g, '"'));

/** Two release dates that can be the same record: equal, or one is only the
 * year of the other ("2025" and "2025-03-14"). Two full dates that differ
 * stay apart, which keeps a same-year deluxe off its standard edition. */
function sameYear(a: string | null, b: string | null): boolean {
  if (a == null || b == null || a === b) return true;
  return (a.length === 4 || b.length === 4) && a.slice(0, 4) === b.slice(0, 4);
}

const titleTokens = remembered((title): readonly string[] =>
  sameTitle(title)
    .split(/[\/\-\s]+/)
    .filter((t) => t.length > 0)
);

function tokenSubset(small: string, big: string): boolean {
  const s = titleTokens(small);
  const b = new Set(titleTokens(big));
  return s.length > 0 && s.every((t) => b.has(t));
}

function fallbackReleaseKey(track: {
  artist: string;
  album: string;
  sha: string;
}): string {
  const artist = norm(track.artist);
  const album = norm(track.album);
  if (artist === "unknown artist" && album === "unknown album") {
    return `sha:${track.sha}`;
  }
  return `name:${artist}|${album}`;
}

/**
 * Which release a track belongs to.
 *
 * SPEC §1.2 puts release metadata at the bottom of the identity hierarchy:
 * MusicBrainz "tells us what something probably is", it never decides what a
 * thing *is*. So when the file states its own album, that answer wins and the
 * track is grouped by (act, album) — keyed on the act rather than the raw
 * credit line, so guests do not split an album apart. A provider release id is
 * only the key when the file said nothing.
 */
function releaseKeyFor(
  track: { primaryArtist: string; album: string; sha: string; artist: string },
  fileStatedAlbum: boolean,
  providerReleaseId: string | null | undefined
): string {
  if (fileStatedAlbum) {
    const act = norm(track.primaryArtist) || norm(track.artist);
    return `name:${act}|${norm(track.album)}`;
  }
  return providerReleaseId ?? fallbackReleaseKey(track);
}

/**
 * How many tracks a release is supposed to contain.
 *
 * The tagger's TOTALTRACKS describes the edition the files actually came from.
 * A provider's total describes whichever edition the provider happened to
 * pick, and the two disagree often enough to matter: HARDSTONE PSYCHO is 16
 * tracks, every one of the 16 files on disk says 16, and the provider said 23
 * — so a complete album reported "7 missing" on the home screen.
 *
 * SPEC §1.2 already puts release metadata at the bottom of the identity
 * hierarchy. This applies the same ordering to the count: file evidence first,
 * a provider only when the files are silent.
 *
 * `fileTotals` must come from the tags themselves. `ManifestTrack.totalTracks`
 * falls back to a provider's number, so counting votes from it would let one
 * provider answer outvote the files.
 *
 * Returns null when nothing credible is left, which the app renders as a plain
 * count rather than a fraction — better to say how many there are than to
 * assert a shortfall we cannot support.
 */
export function resolveTotalTracks(
  owned: number,
  fileTotals: number[],
  providerTotal: number | null
): number | null {
  const votes = new Map<number, number>();
  for (const n of fileTotals) {
    if (!Number.isInteger(n) || n <= 0) continue;
    votes.set(n, (votes.get(n) ?? 0) + 1);
  }
  // Most-stated wins; ties go to the larger number so the answer does not
  // depend on which track happened to be probed first.
  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  for (const [value] of ranked) {
    // A total below what we already hold cannot be describing this edition.
    // The common cause is a multi-disc tagger writing the per-disc count.
    if (value >= owned) return value;
  }
  if (providerTotal != null && providerTotal >= owned) return providerTotal;
  return null;
}

/**
 * The one key for release-level cover art. Exported so the daemon that writes
 * the cache and the manifest that reads it cannot normalise differently — they
 * did at first, and the covers silently never resolved.
 */
/** The stamp of a lyric's words: 12 hex characters of its SHA-1. */
export function lyricsRev(text: string | null): string | null {
  return text == null || text === "" ? null : stamp(text);
}
const stamp = remembered((text) => createHash("sha1").update(text).digest("hex").slice(0, 12), 20_000);

/**
 * The manifest without the lyrics' words, each song keeping its stamp
 * (lyricsRev); devices fetch the words that changed (GET /lyrics-for). The
 * words were 87% of the manifest (13.6 of 16.2 MB, 24 Oct), and every one of
 * them was sent again whenever anything changed.
 */
export function leanManifest<M extends { tracks: ManifestTrack[] }>(m: M): M & { lean: true } {
  return {
    ...m,
    lean: true,
    tracks: m.tracks.map(({ lyrics: _lyrics, ...rest }) => rest as ManifestTrack),
  };
}

export function releaseArtKey(act: string, album: string): string {
  return `${normalizeArtistName(act)}|${normalizeArtistName(album)}`;
}

/**
 * An album's name without its edition note, for its cover: "ADL (Deluxe)",
 * "ADL [Expanded Edition]" and "ADL - Deluxe" are "ADL". Deezer files many
 * deluxe editions under the plain name only, so Yeat's "Griddlë" (tagged
 * ADL (Deluxe)) got no cover while the box held ADL's (24 Oct). The same
 * string back when there is no such note.
 */
export function albumEditionBase(album: string): string {
  const edition =
    /deluxe|expanded|edition|remaster(ed)?|anniversary|bonus|special|extended|complete|version|explicit|clean/i;
  let out = album.trim();
  for (;;) {
    const bracket = /\s*[([]([^)\]]*)[)\]]\s*$/.exec(out);
    if (bracket && edition.test(bracket[1] ?? "")) {
      out = out.slice(0, bracket.index).trim();
      continue;
    }
    const dash = /\s+[-–—]\s+([^-–—]+)$/.exec(out);
    if (dash && edition.test(dash[1] ?? "")) {
      out = out.slice(0, dash.index).trim();
      continue;
    }
    break;
  }
  return out === "" ? album.trim() : out;
}

function releaseArtSha_(
  byKey: Map<string, string>,
  act: string,
  album: string | null
): string | null {
  if (album == null || album === "") return null;
  const exact = byKey.get(releaseArtKey(act, album));
  if (exact != null) return exact;
  // A deluxe wears the standard edition's cover when it has none of its own.
  const base = albumEditionBase(album);
  return base === album.trim() ? null : (byKey.get(releaseArtKey(act, base)) ?? null);
}

/** How far apart two copies' lengths may be and still be one song. */
const SAME_SONG_MS = 2000;

const LOSSLESS = new Set(["flac", "alac", "wavpack", "ape", "tta"]);

function isLossless(codec: string | null): boolean {
  const c = (codec ?? "").toLowerCase();
  return LOSSLESS.has(c) || c.startsWith("pcm_");
}

/** Orders two copies of one song, the one to list first. */
function betterCopy(a: ManifestTrack, b: ManifestTrack): number {
  const la = isLossless(a.codec) ? 1 : 0;
  const lb = isLossless(b.codec) ? 1 : 0;
  if (la !== lb) return lb - la;
  const ba = a.bitrate ?? 0;
  const bb = b.bitrate ?? 0;
  if (ba !== bb) return bb - ba;
  return a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0;
}

export function buildManifest(
  probes: ProbeResult[],
  metaBySha: Map<string, TrackMeta> = new Map(),
  enrichBySha: Map<string, TrackEnrichment> = new Map(),
  objects: Array<{ sha: string; size: number }> = [],
  artists: ManifestArtist[] = [],
  linkMeta: Map<string, ReleaseLinkMeta> = new Map(),
  addedAtBySha: Map<string, string> = new Map(),
  embeddedArtBySha: Map<string, string> = new Map(),
  releaseArtByKey: Map<string, string> = new Map(),
  lyricsBySha: Map<string, { lyrics: string; source: string }> = new Map(),
  goneProbes: ProbeResult[] = [],
  replacedBy: Map<string, string> = new Map()
): ManifestV4 {
  const probeFor = new Map(probes.map((p) => [p.sha, p]));
  for (const obj of objects) {
    // A held file another copy replaces (replacements.json) was left out on
    // purpose; listing it here as an untitled stranger undid that (7 Dec).
    if (replacedBy.has(obj.sha)) continue;
    if (!probeFor.has(obj.sha)) {
      probeFor.set(obj.sha, {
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
        probedAt: "",
      });
    }
  }
  const allProbes = [...probeFor.values()];
  // Songs per album tag, to tell a lone playlist rip from a compilation held
  // whole (isPlaylistAlbum).
  const perAlbumTag = new Map<string, number>();
  for (const p of allProbes) {
    const a = p.tags.album?.trim();
    if (a) perAlbumTag.set(norm(a), (perAlbumTag.get(norm(a)) ?? 0) + 1);
  }
  // Playlist rips put right from MusicBrainz: their album, numbering and
  // album artist are the playlist's, so they stay out of every file vote.
  const playlistRips = new Set<string>();
  const tracks: ManifestTrack[] = allProbes
    .map((p) => {
      const meta = metaBySha.get(p.sha);
      const enrich = enrichBySha.get(p.sha);
      // A playlist's name in the album tag, and MusicBrainz knows the record
      // the song came out on: the record wins, name, year and cover.
      const tagAlbum = p.tags.album?.trim() ?? "";
      const playlistTag =
        tagAlbum !== "" &&
        (enrich?.releaseId?.startsWith("mb:") ?? false) &&
        enrich?.album != null &&
        isPlaylistAlbum(tagAlbum) &&
        (perAlbumTag.get(norm(tagAlbum)) ?? 0) <= PLAYLIST_ALBUM_MAX;
      if (playlistTag) playlistRips.add(p.sha);
      const tagged = Boolean(p.tags.title) || Boolean(p.tags.artist) || Boolean(p.tags.album);
      // Filename parse is the last-resort seed for both title and artist
      // when no embedded tags and no enrich hit. Available even when
      // tags ARE present (e.g. title tagged, artist not), since
      // parseArtistTitle returns null when the filename doesn't have
      // the "Artist - Title" shape.
      const filenameParse = meta?.fileName
        ? parseArtistTitle(meta.fileName)
        : null;
      const captionTitle =
        meta?.caption && meta.caption.trim() !== ""
          ? meta.caption.trim()
          : null;
      let title = p.tags.title?.trim() ?? captionTitle ?? filenameParse?.title ?? "";
      if (title === "" && meta?.fileName) {
        title = meta.fileName.replace(/\.[^.]+$/, "").replace(/\s+/g, " ").trim();
        const dash = title.indexOf(" - ");
        const enrichArtist = enrich?.artist ?? null;
        if (dash > 0 && enrichArtist && norm(title.slice(0, dash)) === norm(enrichArtist)) {
          title = title.slice(dash + 3).trim();
        }
      }
      const tagArtist = p.tags.artist?.trim();
      // Only the spelling: "Juice Wrld" from a playlist rip is "Juice WRLD".
      // A different name is a different claim and the file's stays.
      const artist =
        (playlistTag && tagArtist && enrich?.artist && norm(enrich.artist) === norm(tagArtist)
          ? enrich.artist
          : tagArtist)
        ?? filenameParse?.artist
        ?? enrich?.artist
        ?? "unknown artist";
      const album = playlistTag
        ? enrich!.album!
        : p.tags.album?.trim()
          ?? enrich?.album
          ?? "unknown album";
      const year = playlistTag ? enrich?.year ?? null : p.tags.year ?? enrich?.year ?? null;
      // One album routinely carries a different artist string per track
      // ("Yeat", "Yeat, Don Toliver", "Yeat;Summrs"), which used to shatter it
      // into a release per credit line. Recover the act and the guests.
      const credits = parseCredits(artist);
      const titleCredits = stripFeatured(title);
      const featured = [...credits.featured];
      for (const name of titleCredits.featured) {
        if (!featured.some((f) => f.toLowerCase() === name.toLowerCase())) featured.push(name);
      }
      // A playlist rip's album artist is the playlist's ("Various Artists",
      // "Разные исполнители"), not the record's: Make Believe kept the
      // Russian one after its album was put right (24 Oct).
      const releaseArtist = releaseArtistOf(playlistTag ? null : p.tags.albumArtist ?? null, artist);
      // A genre-compilation match ("Trap", "Phonk") is not a real album, so we
      // drop it — but only when it is the *only* thing we have. The file's own
      // ALBUM tag is ground truth and outranks any network guess about it.
      const categoryRelease =
        enrich?.releaseId != null &&
        isCategoryRelease(enrich?.album ?? "") &&
        !p.tags.album;
      const fileNamedAlbum = Boolean(p.tags.album?.trim()) && !playlistTag;
      const releaseKey = releaseKeyFor(
        { primaryArtist: releaseArtist, album: categoryRelease ? "unknown album" : album, sha: p.sha, artist },
        fileNamedAlbum,
        categoryRelease ? null : enrich?.releaseId
      );
      // Cover art the tagger embedded is always about this exact recording;
      // a release-level cover fetched from a provider is an approximation.
      // A playlist rip's baked-in picture is the playlist's, not the song's.
      const embeddedArtSha = playlistTag ? null : embeddedArtBySha.get(p.sha) ?? null;
      // Last resort: a cover fetched for the release as a whole, for files that
      // carry no picture of their own.
      const releaseArtSha =
        releaseArtSha_(releaseArtByKey, releaseArtist, fileNamedAlbum ? album : null);
      return {
        sha: p.sha,
        size: p.size,
        codec: p.codec,
        sampleRate: p.sampleRate,
        channels: p.channels,
        bitrate: p.bitrate,
        durationMs: p.durationMs,
        title: title !== "" ? title : "untitled",
        artist,
        album: categoryRelease ? "unknown album" : album,
        year,
        // An album the files name gets that album's own cover first: each
        // file's picture is whatever its uploader scanned or cropped, and one
        // album showed seven of them, a library CD case among them (24 Oct).
        artSha:
          (fileNamedAlbum ? releaseArtSha : null) ??
          (categoryRelease ? null : enrich?.artSha ?? null) ??
          embeddedArtSha ??
          releaseArtSha,
        // The id of the release this track is actually grouped into. Keeping a
        // provider id here while grouping by the file's album would leave a
        // track pointing at a release that does not contain it.
        releaseId: releaseKey.startsWith("sha:") ? null : releaseKey,
        // Provider ids stay as cross-references for anything that wants them.
        releaseIds: [
          ...new Set([
            ...(releaseKey.startsWith("sha:") ? [] : [releaseKey]),
            ...(categoryRelease ? [] : enrich?.releaseId != null ? [enrich.releaseId] : []),
            ...(fileNamedAlbum ? [] : (enrich?.membership ?? []).map((m) => m.id)),
          ]),
        ],
        // Track/disc position decides running order inside a release, so the
        // tagger's own numbering wins over a position we inferred from a
        // provider's tracklist.
        // A playlist rip's numbers are its place in the playlist.
        trackNumber: playlistTag ? enrich?.trackNumber ?? null : p.tags.trackNumber ?? enrich?.trackNumber ?? null,
        discNumber: playlistTag ? enrich?.discNumber ?? null : p.tags.discNumber ?? enrich?.discNumber ?? null,
        totalTracks: playlistTag ? enrich?.totalTracks ?? null : p.tags.totalTracks ?? enrich?.totalTracks ?? null,
        primaryArtist: releaseArtist,
        featured,
        dupeShas: [],
        addedAt: addedAtBySha.get(p.sha) ?? null,
        // v4: embedded tag values as discovered by ffprobe. The app's
        // query layer applies a local-wins policy over these.
        embeddedTitle: p.tags.title?.trim() || null,
        embeddedArtist: p.tags.artist?.trim() || null,
        embeddedAlbum: p.tags.album?.trim() || null,
        embeddedYear: p.tags.year ?? null,
        lyrics: lyricsBySha.get(p.sha)?.lyrics ?? null,
        lyricsSource: lyricsBySha.get(p.sha)?.source ?? null,
        lyricsRev: lyricsRev(lyricsBySha.get(p.sha)?.lyrics ?? null),
      };
    })
    .sort((a: ManifestTrack, b: ManifestTrack) => (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0));

  // One row per recording. Files that share an audio hash are the same
  // recording in different wrappers — re-tagged copies of one master, which
  // the object sha cannot see because their metadata blocks differ. Quality is
  // identical by construction here (the audio bytes are the same), so SPEC §5's
  // deterministic tiebreak decides the canonical copy: keep the lower sha256.
  const byAudio = new Map<string, ManifestTrack[]>();
  for (const t of tracks) {
    const probe = probeFor.get(t.sha);
    const audio = probe?.audioSha;
    if (audio == null || audio === "") continue;
    const list = byAudio.get(audio) ?? [];
    list.push(t);
    byAudio.set(audio, list);
  }
  const supersededBy = new Map<string, string>();
  for (const copies of byAudio.values()) {
    if (copies.length < 2) continue;
    const ordered = [...copies].sort((a, b) => (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0));
    const canonical = ordered[0]!;
    canonical.dupeShas = ordered.slice(1).map((c) => c.sha);
    for (const other of ordered.slice(1)) supersededBy.set(other.sha, canonical.sha);
  }
  // The same song in two encodings (7 Dec: NITROUS held as FLAC and as MP3
  // showed every song twice). Different audio bytes, so the pass above cannot
  // see it; the release, disc, track number and title can, with the lengths
  // within two seconds of each other (an extended mix or an edit stays
  // apart). No track number, no merge: a title alone is not enough; nor is a
  // title the file does not state itself. The best
  // copy is listed -- lossless first, then the higher bitrate, then the lower
  // sha -- and the others become its dupeShas, kept and pointed at like any
  // duplicate.
  const bySong = new Map<string, ManifestTrack[]>();
  for (const t of tracks) {
    if (supersededBy.has(t.sha) || t.releaseId == null || t.trackNumber == null) continue;
    if (!t.embeddedTitle) continue; // a title made up from a file name proves nothing
    const key = [t.releaseId, t.discNumber ?? 1, t.trackNumber, sameTitle(t.title)].join("\u0000");
    const list = bySong.get(key) ?? [];
    list.push(t);
    bySong.set(key, list);
  }
  for (const copies of bySong.values()) {
    if (copies.length < 2) continue;
    const ranked = [...copies].sort(betterCopy);
    const best = ranked[0]!;
    for (const other of ranked.slice(1)) {
      if (best.durationMs == null || other.durationMs == null) continue;
      if (Math.abs(best.durationMs - other.durationMs) > SAME_SONG_MS) continue;
      supersededBy.set(other.sha, best.sha);
      for (const s2 of [other.sha, ...other.dupeShas]) {
        if (!best.dupeShas.includes(s2)) best.dupeShas.push(s2);
      }
      best.dupeShas.sort();
    }
  }
  const canonicalTracks =
    supersededBy.size === 0 ? tracks : tracks.filter((t) => !supersededBy.has(t.sha));

  // Copies that can no longer play (their source message is gone, and they
  // are not held anywhere) are not listed, but they are not forgotten either:
  // each points at the listed copy of the same recording through its
  // dupeShas, so a like, a playlist entry or a play count kept under the dead
  // sha follows the song to a copy that plays. Identity is untouched: a dead
  // sha is never handed another file's bytes, it is only resolved to the
  // recording's live copy.
  if (goneProbes.length > 0) {
    const listed = new Map<string, ManifestTrack>();
    for (const [audio, copies] of byAudio) {
      const c = copies.find((t) => !supersededBy.has(t.sha));
      if (c) listed.set(audio, c);
    }
    const bySha = new Map(canonicalTracks.map((t) => [t.sha, t]));
    for (const g of goneProbes) {
      const audio = g.audioSha;
      // A live copy of the same audio first; else a recorded re-sourcing
      // (resource.ts) whose new file is listed.
      let c = audio ? listed.get(audio) : undefined;
      if (!c) {
        const r = replacedBy.get(g.sha);
        c = r ? bySha.get(r) : undefined;
      }
      if (!c || c.sha === g.sha || c.dupeShas.includes(g.sha)) continue;
      c.dupeShas.push(g.sha);
    }
    for (const c of listed.values()) {
      if (c.dupeShas.length > 1) c.dupeShas.sort();
    }
  }

  // Tracks whose album came from the file itself, not from a provider.
  const fileStatedAlbum = new Set(
    allProbes.filter((p) => Boolean(p.tags.album?.trim()) && !playlistRips.has(p.sha)).map((p) => p.sha)
  );
  // What the tagger said the release holds, straight from the tags. Read from
  // the probe rather than from ManifestTrack.totalTracks, which already falls
  // back to a provider's number -- counting votes from that would let one
  // provider answer outvote every file on disk.
  const fileStatedTotal = new Map<string, number>();
  for (const p of allProbes) {
    const n = p.tags.totalTracks;
    if (playlistRips.has(p.sha)) continue;
    if (typeof n === "number" && Number.isInteger(n) && n > 0) {
      fileStatedTotal.set(p.sha, n);
    }
  }
  const tracksForReleases = canonicalTracks;
  const releaseMap = new Map<string, ManifestRelease>();
  // Everyone credited on each release, so a joint album can be recognised even
  // when the tagger rotates the running order of the names track by track.
  const releaseCredits = new Map<string, Set<string>>();
  const creditsOf = (id: string): Set<string> => {
    let set = releaseCredits.get(id);
    if (!set) {
      set = new Set<string>();
      releaseCredits.set(id, set);
    }
    return set;
  };
  const ensureRelease = (
    t: ManifestTrack,
    enrich: TrackEnrichment | undefined,
    id: string,
    meta?: ReleaseLinkMeta
  ): ManifestRelease => {
    let release = releaseMap.get(id);
    if (release) return release;
    release = {
      id,
      title: meta?.title ?? t.album,
      // The act, not the per-track credit line — the merge pass below compares
      // release artists for equality and "Yeat" never equalled "Yeat;Summrs".
      artist: t.primaryArtist || t.artist,
      year: enrich?.year ?? t.year,
      artSha: t.artSha,
      type: meta?.type ?? enrich?.releaseType ?? null,
      totalTracks: meta?.totalTracks ?? enrich?.totalTracks ?? null,
      groupId: meta?.groupId ?? null,
      trackShas: [],
      tracks: [],
    };
    releaseMap.set(id, release);
    return release;
  };
  const addTrackToRelease = (
    release: ManifestRelease,
    sha: string,
    num: number | null,
    disc: number | null
  ) => {
    if (!release.trackShas.includes(sha)) release.trackShas.push(sha);
    if (!release.tracks.some((x) => x.sha === sha)) {
      release.tracks.push({ sha, trackNumber: num, discNumber: disc });
    }
  };
  for (const t of tracksForReleases) {
    const enrich = enrichBySha.get(t.sha);
    const key =
      t.releaseId ?? releaseKeyFor(t, fileStatedAlbum.has(t.sha), enrich?.releaseId);
    const primary = ensureRelease(t, enrich, key);
    if (primary.groupId == null) {
      const meta = linkMeta.get(key);
      if (meta?.groupId != null) primary.groupId = meta.groupId;
    }
    const credited = creditsOf(key);
    for (const name of [t.primaryArtist, ...t.featured]) {
      const clean = norm(name);
      if (clean !== "" && clean !== "unknown artist") credited.add(clean);
    }
    // The track's own numbering, which already prefers the tagger's TRACK/DISC
    // over anything a provider inferred. Passing the provider value here meant
    // a tagged file -- which short-circuits enrichment and so has no provider
    // row -- contributed null, and the running order fell through to sha order.
    addTrackToRelease(primary, t.sha, t.trackNumber, t.discNumber);
    if (primary.artSha == null) primary.artSha = t.artSha;
    if (primary.totalTracks == null) {
      const meta = linkMeta.get(key);
      if (meta?.totalTracks != null) primary.totalTracks = meta.totalTracks;
    }
    // Membership crosslinks place a track inside a provider's release. When the
    // file already names its album that is just a second, competing home for
    // the same track, so it would show up as a phantom extra album.
    for (const m of fileStatedAlbum.has(t.sha) ? [] : enrich?.membership ?? []) {
      let member = releaseMap.get(m.id);
      if (!member) {
        const meta = linkMeta.get(m.id);
        member = ensureRelease(t, undefined, m.id, meta);
      }
      // Position within *that* provider release, falling back to the file's own.
      addTrackToRelease(member, t.sha, m.position ?? t.trackNumber, m.disc ?? t.discNumber);
      if (member.artSha == null) member.artSha = t.artSha;
      if (member.totalTracks == null) {
        const meta = linkMeta.get(m.id);
        if (meta?.totalTracks != null) member.totalTracks = meta.totalTracks;
      }
    }
  }
  const merged = new Map<string, ManifestRelease>();
  for (const r of releaseMap.values()) {
    merged.set(r.id, { ...r, trackShas: [...r.trackShas] });
  }
  // Absorbed release id -> surviving release id. Merging without this leaves
  // the absorbed release's tracks naming an id that no longer exists.
  const redirected = new Map<string, string>();
  const leadBySha = new Map(tracks.map((t) => [t.sha, t.primaryArtist || t.artist]));
  let mergedAnything = true;
  while (mergedAnything) {
    mergedAnything = false;
    const ids = [...merged.keys()];
    for (const id of ids) {
      const r = merged.get(id);
      if (!r) continue;
      for (const [oid, other] of merged) {
        if (oid === id) continue;
        // Same act, or the same album credited to an overlapping cast. The
        // second case is a joint album: CONGLOMERATE lists "Fimiguerrero, Len",
        // "Len, Fimiguerrero" and "Lancey Foux, Fimiguerrero, Len" across its
        // tracks, which is one record, not three. Disjoint casts stay apart, so
        // two different albums that happen to share a title are unaffected.
        const sameAct = other.artist === r.artist;
        const jointAlbum =
          sameTitle(other.title) === sameTitle(r.title) &&
          [...creditsOf(r.id)].some((n) => creditsOf(other.id).has(n));
        if (!sameAct && !jointAlbum) continue;
        if (!sameYear(other.year, r.year)) continue;
        const rSmaller = r.trackShas.length <= other.trackShas.length;
        const small = rSmaller ? r : other;
        const big = rSmaller ? other : r;
        if (small.trackShas.length === 0) continue;
        const bothUnknown =
          small.title === "unknown album" && big.title === "unknown album";
        const exactTitle = sameTitle(small.title) === sameTitle(big.title);
        if (small.trackShas.length > 8 && !bothUnknown && !exactTitle) continue;
        if (!bothUnknown && !tokenSubset(small.title, big.title)) continue;
        for (const sha of small.trackShas) {
          if (!big.trackShas.includes(sha)) big.trackShas.push(sha);
        }
        for (const tr of small.tracks) {
          if (!big.tracks.some((x) => x.sha === tr.sha)) big.tracks.push(tr);
        }
        big.totalTracks = Math.max(
          big.totalTracks ?? 0,
          small.totalTracks ?? 0,
          big.trackShas.length
        );
        const bigCast = creditsOf(big.id);
        for (const n of creditsOf(small.id)) bigCast.add(n);
        if (jointAlbum && !sameAct) {
          // The act that leads most of its songs owns it: "all 4 the best"
          // is tagged "Jadagrace, PARTYOF2, SWIM" on a PARTYOF2 record, and
          // was split off as hers (24 Oct). With no such act, credit the
          // whole cast, deterministically, so the card does not claim a
          // joint record belongs to whichever name sorted first.
          const leads = new Map<string, number>();
          for (const sha of big.trackShas) {
            const lead = leadBySha.get(sha);
            if (lead) leads.set(lead, (leads.get(lead) ?? 0) + 1);
          }
          const [top, n] = [...leads].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? ["", 0];
          if (n * 2 > big.trackShas.length) {
            big.artist = top;
          } else {
            const names = new Set<string>();
            for (const part of [...leads.keys(), ...big.artist.split(", "), ...small.artist.split(", ")]) {
              const name = part.trim();
              if (name !== "") names.add(name);
            }
            big.artist = [...names].sort((x, y) => x.localeCompare(y)).join(", ");
          }
        }
        redirected.set(small.id, big.id);
        merged.delete(small.id);
        mergedAnything = true;
        break;
      }
    }
  }
  if (redirected.size > 0) {
    const resolve = (id: string): string => {
      let current = id;
      for (let hops = 0; hops < redirected.size + 1; hops++) {
        const next = redirected.get(current);
        if (next == null) break;
        current = next;
      }
      return current;
    };
    for (const t of tracks) {
      if (t.releaseId != null) t.releaseId = resolve(t.releaseId);
      t.releaseIds = [...new Set(t.releaseIds.map(resolve))];
    }
  }
  // One album, one cover: the one most of its songs wear. Songs fetched at
  // different times from different people carry different crops and scans
  // of the same sleeve, and the album, the player and Home each showed a
  // different one (HARDSTONE PSYCHO, 24 Oct). An album the files name has
  // its official cover on every song already (above), so this settles the
  // ones where no official cover was found.
  const trackBySha = new Map(tracks.map((t) => [t.sha, t]));
  for (const r of merged.values()) {
    const own = r.trackShas
      .map((sha) => trackBySha.get(sha))
      .filter((t): t is ManifestTrack => t != null && t.releaseId === r.id);
    const art = albumCover(own.map((t) => t.artSha), r.artSha);
    if (art == null) continue;
    r.artSha = art;
    for (const t of own) t.artSha = art;
  }
  // A track with no cover of its own wears its release's. Files of one
  // album often carry art on only some tracks (The Carters' EVERYTHING IS
  // LOVE: 1 of 9), and the phone drew blank squares for the rest.
  for (const r of merged.values()) {
    if (r.artSha == null) continue;
    for (const sha of r.trackShas) {
      const t = trackBySha.get(sha);
      if (t && t.artSha == null) t.artSha = r.artSha;
    }
  }
  const releases = [...merged.values()]
    .sort((a, b) =>
      a.artist !== b.artist ? a.artist.localeCompare(b.artist) : a.title.localeCompare(b.title)
    )
    .map((r) => {
      const fallbackRows = r.tracks.length > 0
        ? r.tracks
        : [...r.trackShas].map((sha) => {
            const t = tracks.find((x) => x.sha === sha);
            return {
              sha,
              trackNumber: t?.trackNumber ?? null,
              discNumber: t?.discNumber ?? null,
            };
          });
      const sorted = [...fallbackRows].sort((a, b) => {
        const da = a.discNumber ?? 1;
        const db = b.discNumber ?? 1;
        if (da !== db) return da - db;
        const na = a.trackNumber ?? 999;
        const nb = b.trackNumber ?? 999;
        if (na !== nb) return na - nb;
        return a.sha < b.sha ? -1 : 1;
      });
      const groupId = r.groupId ?? linkMeta.get(r.id)?.groupId ?? null;
      const shas = sorted.map((x) => x.sha);
      // Recomputed here, after the merge pass has settled which tracks belong
      // to this release. The merge takes the largest total it has seen, which
      // is how a 16-track album ended up claiming 23.
      const totalTracks = resolveTotalTracks(
        shas.length,
        shas.flatMap((sha) => {
          const n = fileStatedTotal.get(sha);
          return n == null ? [] : [n];
        }),
        r.totalTracks
      );
      return { ...r, groupId, totalTracks, trackShas: shas, tracks: sorted };
    });

  const integrityBody = JSON.stringify({ schema: 4, tracks: canonicalTracks, releases });
  const integrity = createHash("sha256").update(integrityBody).digest("hex").slice(0, 16);

  return {
    schema: 4,
    generatedAt: new Date().toISOString(),
    integrity,
    tracks: canonicalTracks,
    releases,
    artists: [...artists].sort((a, b) => a.name.localeCompare(b.name)),
  };
}