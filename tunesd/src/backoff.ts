/**
 * Knows when a service has stopped answering, so it can be left alone.
 *
 * Without it every pass asked again from the top: Genius was sent 19,180
 * requests in two days and refused each one (24 Dec). After [kTries] failures
 * in a row nothing is sent for a while, and longer each time it still fails,
 * so a service that is down, or done with us, hears from the box a few times
 * a day.
 */
export const kTries = 3;
export const kFirstRestMs = 5 * 60_000;
export const kLongestRestMs = 6 * 3600_000;

export class Backoff {
  private failures = 0;
  private restUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Whether to leave it alone for now. */
  get resting(): boolean {
    return this.now() < this.restUntil;
  }

  worked(): void {
    this.failures = 0;
    this.restUntil = 0;
  }

  failed(): void {
    this.failures += 1;
    if (this.failures < kTries) return;
    const rest = Math.min(kFirstRestMs * 2 ** (this.failures - kTries), kLongestRestMs);
    this.restUntil = this.now() + rest;
  }
}

/** Genius serves both the lyrics and the about pages: one rest for both. */
export const geniusBackoff = new Backoff();
