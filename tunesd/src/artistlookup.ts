/**
 * What is still worth asking about an artist, in the sweep that fills in
 * photos and tags. The two are remembered apart: when Last.fm began refusing
 * the key, every artist without a photo was searched on Deezer again every
 * few minutes, because the sweep would not write down "no photo" while
 * Last.fm could not be asked (24 Dec).
 */
const kAskAgainMs = 7 * 24 * 3600_000;

export function artistNeeds(a: {
  havePicture: boolean;
  haveMeta: boolean;
  /** When nobody had a picture, and when Last.fm had no such artist. */
  pictureMissedAt?: string;
  metaMissedAt?: string;
  /** False without a key, and while Last.fm is being left alone. */
  metaCanBeAsked: boolean;
  now?: number;
}): { picture: boolean; meta: boolean } {
  const now = a.now ?? Date.now();
  const lately = (at: string | undefined) => at != null && now - Date.parse(at) < kAskAgainMs;
  return {
    picture: !a.havePicture && !lately(a.pictureMissedAt),
    meta: !a.haveMeta && a.metaCanBeAsked && !lately(a.metaMissedAt),
  };
}
