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
