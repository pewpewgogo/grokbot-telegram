import { mapUnknownError } from "./errors.js";

/**
 * Where a login value comes from when nobody types it: the name of an environment
 * variable, or the path of a file. A field that is typed at a prompt is left out.
 */
export interface UnattendedSources {
  phone?: string;
  code?: string;
  password?: string;
}

export interface LoginStopPolicy {
  /** Hand this to the client as `onError`. Resolving true ends the sign-in. */
  onError: (err: unknown) => Promise<boolean>;
  /** Why the sign-in was stopped, once it has been. */
  reason: () => string | undefined;
}

const DEFAULT_MAX_ATTEMPTS = 3;

const CODE_ERRORS = new Set(["PHONE_CODE_INVALID", "PHONE_CODE_EXPIRED", "PHONE_CODE_EMPTY"]);
const PASSWORD_ERRORS = new Set(["PASSWORD_HASH_INVALID"]);
const PHONE_ERRORS = new Set(["PHONE_NUMBER_INVALID", "PHONE_NUMBER_BANNED", "PHONE_NUMBER_UNOCCUPIED"]);

/**
 * The client's sign-in loop calls the same callback again after every failure, with
 * no delay and no limit, until `onError` says to stop. A value read from an
 * environment variable or a file is the same on every call, so retrying it only
 * repeats the failure against Telegram's login endpoints. This policy stops the loop:
 *
 * - at once on a flood wait, on any failure that is not a Telegram error (a file that
 *   never appeared, a missing password file, a dropped connection), and when the
 *   rejected value did not come from a prompt;
 * - after `maxAttempts` failures otherwise, so a person can still fix a typo.
 */
export function createLoginStopPolicy(options: {
  unattended: UnattendedSources;
  report: (line: string) => void;
  maxAttempts?: number;
}): LoginStopPolicy {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const { unattended } = options;
  const nothingIsTyped = Boolean(unattended.phone && unattended.code && unattended.password);
  let failures = 0;
  let reason: string | undefined;

  const stop = (why: string): boolean => {
    reason = why;
    return true;
  };

  const decide = (err: unknown): boolean => {
    failures += 1;
    const code = loginErrorCode(err);

    const mapped = mapUnknownError(err);
    if (mapped.code === "FLOOD_WAIT" || /FLOOD/.test(code)) {
      const wait = mapped.retryAfterSeconds;
      return stop(
        wait === undefined
          ? `Telegram is rate limiting sign-ins for this number (${code}). Wait before trying again.`
          : `Telegram is rate limiting sign-ins for this number. Wait ${wait} seconds before trying again.`,
      );
    }
    if (!isRpcError(err)) {
      return stop(err instanceof Error && err.message ? err.message : "Login failed.");
    }

    const source = CODE_ERRORS.has(code)
      ? unattended.code
      : PASSWORD_ERRORS.has(code)
        ? unattended.password
        : PHONE_ERRORS.has(code)
          ? unattended.phone
          : undefined;
    if (source) {
      return stop(`Telegram rejected the value from ${source} (${code}). Correct it and run the login again.`);
    }
    if (nothingIsTyped) {
      return stop(`Login failed (${code}). No value is typed at a prompt in this mode, so a retry would send the same values again.`);
    }
    if (failures >= maxAttempts) {
      return stop(`Stopped after ${failures} failed attempts (${code}). Run the login again.`);
    }
    options.report(`Login error: ${code}. Try again.`);
    return false;
  };

  return {
    onError: async (err) => decide(err),
    reason: () => reason,
  };
}

/** The Telegram error code when there is one, otherwise the error's name. Never the message. */
export function loginErrorCode(err: unknown): string {
  if (isRpcError(err)) return err.errorMessage.trim();
  if (err instanceof Error && err.name) return err.name;
  return "unknown";
}

function isRpcError(err: unknown): err is { errorMessage: string } {
  if (typeof err !== "object" || err === null || !("errorMessage" in err)) return false;
  const code = (err as { errorMessage?: unknown }).errorMessage;
  return typeof code === "string" && code.trim().length > 0;
}
