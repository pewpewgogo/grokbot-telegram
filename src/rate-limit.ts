import { mapUnknownError, TelegramToolError } from "./errors.js";

export class MinInterval {
  private nextAt = 0;

  constructor(
    private readonly gapMs: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = delay,
  ) {}

  async wait(): Promise<void> {
    if (this.gapMs <= 0) return;
    const start = this.now();
    const scheduled = Math.max(start, this.nextAt);
    this.nextAt = scheduled + this.gapMs;
    const waitMs = scheduled - start;
    if (waitMs > 0) await this.sleep(waitMs);
  }
}

/** At most `max` uses in any window of `windowMs`. */
export class WindowCap {
  private readonly used: number[] = [];

  constructor(
    readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds until another use is allowed. Zero when one is allowed now. */
  waitSeconds(): number {
    const cutoff = this.now() - this.windowMs;
    while (this.used.length > 0 && (this.used[0] ?? 0) <= cutoff) this.used.shift();
    if (this.used.length < this.max) return 0;
    const oldest = this.used[0] ?? this.now();
    return Math.max(1, Math.ceil((oldest + this.windowMs - this.now()) / 1000));
  }

  use(): void {
    this.used.push(this.now());
  }
}

export async function withFloodRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxAutoWaitSeconds: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<T> {
  const sleep = options.sleep ?? delay;
  try {
    return await fn();
  } catch (err) {
    const mapped = mapUnknownError(err);
    const wait = mapped.retryAfterSeconds;
    if (
      mapped.code === "FLOOD_WAIT" &&
      wait !== undefined &&
      wait <= options.maxAutoWaitSeconds
    ) {
      await sleep(wait * 1000);
      try {
        return await fn();
      } catch (retryErr) {
        throw mapUnknownError(retryErr);
      }
    }
    throw mapped;
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isTelegramToolError(err: unknown): err is TelegramToolError {
  return err instanceof TelegramToolError;
}
