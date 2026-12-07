export class RetryableError extends Error {
  constructor(message: string, public readonly retryAfterMs?: number) {
    super(message);
    this.name = "RetryableError";
  }
}

export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

/** The source message is gone for good: deleted, or no longer audio. Not a
 * transport failure, so nothing about it improves by trying again. */
/** Telegram took the upload but not as audio (7 Dec: a WAV came back as a
 * plain document). It is about that one file, not the connection: the
 * archive pass skips it and carries on. */
export class UploadRejectedError extends PermanentError {
  constructor(message: string) {
    super(message);
    this.name = "UploadRejectedError";
  }
}

export class SourceGoneError extends PermanentError {
  constructor(message: string) {
    super(message);
    this.name = "SourceGoneError";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}