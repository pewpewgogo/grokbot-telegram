import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_INTERVAL_MS = 500;

export interface FileLoginConfig {
  apiId: string;
  apiHash: string;
  phone: string;
  codeFile: string;
  sessionOut: string;
  passwordFile?: string;
  timeoutMs: number;
  intervalMs: number;
}

export interface FileLoginHandlers {
  phoneNumber: () => Promise<string>;
  phoneCode: () => Promise<string>;
  password: () => Promise<string>;
}

export function readFileLoginConfig(env: NodeJS.ProcessEnv): FileLoginConfig | undefined {
  const codeFile = env.TELEGRAM_CODE_FILE?.trim() ?? "";
  const sessionOut = env.TELEGRAM_SESSION_OUT?.trim() ?? "";
  const passwordFile = env.TELEGRAM_PASSWORD_FILE?.trim() ?? "";
  if (!codeFile && !sessionOut && !passwordFile) return undefined;
  if (!codeFile || !sessionOut) {
    throw new Error("File login requires TELEGRAM_CODE_FILE and TELEGRAM_SESSION_OUT.");
  }
  const apiId = requiredEnv(env, "TELEGRAM_API_ID");
  if (!/^\d+$/.test(apiId)) {
    throw new Error("TELEGRAM_API_ID must be the numeric id from my.telegram.org.");
  }
  return {
    apiId,
    apiHash: requiredEnv(env, "TELEGRAM_API_HASH"),
    phone: requiredEnv(env, "TELEGRAM_PHONE"),
    codeFile,
    sessionOut,
    ...(passwordFile ? { passwordFile } : {}),
    timeoutMs: positiveInt(env.TELEGRAM_LOGIN_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, "TELEGRAM_LOGIN_TIMEOUT_MS"),
    intervalMs: positiveInt(env.TELEGRAM_LOGIN_POLL_MS, DEFAULT_INTERVAL_MS, "TELEGRAM_LOGIN_POLL_MS"),
  };
}

/**
 * Asks Telegram for a login code through `start`, then waits until the code
 * file (and, if Telegram asks, the password file) contains a value.
 * The session string is written to `sessionOut` and is not passed to `stderr`.
 *
 * The three paths are checked before `start` runs, so a problem with them is
 * reported before Telegram is asked for a code.
 */
export async function performFileLogin(
  config: FileLoginConfig,
  start: (handlers: FileLoginHandlers) => Promise<string>,
  stderr: (line: string) => void,
): Promise<void> {
  await checkLoginFiles(config);
  const session = await start({
    phoneNumber: async () => config.phone,
    phoneCode: async () => {
      stderr(`Telegram requested a login code. Waiting for ${config.codeFile}.\n`);
      return pollFileForText(config.codeFile, {
        timeoutMs: config.timeoutMs,
        intervalMs: config.intervalMs,
      });
    },
    password: async () => {
      if (!config.passwordFile) {
        throw new Error(
          "Telegram asked for a two-factor password. Set TELEGRAM_PASSWORD_FILE to a file that contains it.",
        );
      }
      stderr(`Telegram asked for the two-factor password. Waiting for ${config.passwordFile}.\n`);
      return pollFileForText(config.passwordFile, {
        timeoutMs: config.timeoutMs,
        intervalMs: config.intervalMs,
      });
    },
  });
  await deliverSession(session, config.sessionOut, stderr);
}

/**
 * Checks the file-login paths before anything is sent to Telegram.
 *
 * - The session path must be in an existing directory. Anything already at that
 *   path must be this user's own, because it is about to be replaced.
 * - The code file may exist only if it is empty. A code left over from an earlier
 *   login would be submitted at once and rejected.
 * - The code and password files, when present, must be private to this user.
 */
export async function checkLoginFiles(
  config: Pick<FileLoginConfig, "codeFile" | "sessionOut" | "passwordFile">,
): Promise<void> {
  await assertSessionPathUsable(config.sessionOut);
  const leftover = (await readPrivateText(config.codeFile))?.trim();
  if (leftover) {
    throw new Error(
      `${config.codeFile} already contains a value. Empty or delete it, and write the code only after Telegram sends it.`,
    );
  }
  if (config.passwordFile) await readPrivateText(config.passwordFile);
}

export async function deliverSession(
  session: string,
  sessionOut: string,
  stderr: (line: string) => void,
): Promise<void> {
  if (session.trim().length < 10) {
    throw new Error("Telegram did not return a session string.");
  }
  try {
    await writeSecretFile(sessionOut, session.trim());
  } catch (err) {
    // The sign-in itself succeeded, so Telegram now lists a device nobody holds the key for.
    throw new Error(
      `Signed in, but the session could not be saved to ${sessionOut} (${errorCode(err) ?? "write failed"}). ` +
        'Remove the "Telegram User MCP" device in Telegram under Settings, Devices, then run the login again.',
    );
  }
  stderr(`Session written to ${sessionOut} with mode 600. It was not printed.\n`);
}

export async function pollFileForText(
  filePath: string,
  options: {
    intervalMs?: number;
    timeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    readFile?: (filePath: string) => Promise<string | undefined>;
  } = {},
): Promise<string> {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  const read = options.readFile ?? readPrivateText;
  const deadline = now() + timeoutMs;
  for (;;) {
    const text = (await read(filePath))?.trim();
    if (text) return text;
    if (now() >= deadline) {
      throw new Error(`Timed out waiting for a value in ${filePath}.`);
    }
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
}

/**
 * Writes a secret so that it only ever lands in a file this process created.
 *
 * The contents go to a new file beside the target, created with an exclusive open
 * and mode 600, which is then renamed over the target. An exclusive open fails if
 * anything is already at the path, and a rename replaces a symbolic link rather
 * than following it. A file or link that someone else placed at the target is
 * therefore never written through.
 */
export async function writeSecretFile(filePath: string, contents: string): Promise<void> {
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents, "utf8");
    } finally {
      await handle.close();
    }
    await rename(temporary, filePath);
  } catch (err) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Reads a code or password file, or returns undefined when it does not exist yet.
 * Refuses a file that other users can read or that another user owns. The check is
 * made on the open handle, so the file that is checked is the file that is read.
 */
export async function readPrivateText(filePath: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
  try {
    assertPrivate(filePath, await handle.stat());
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function assertPrivate(filePath: string, stats: Stats): void {
  if (!stats.isFile()) {
    throw new Error(`${filePath} is not a regular file.`);
  }
  // Windows has no owner and mode bits to check; access there is governed by ACLs.
  if (process.platform === "win32") return;
  if (!ownedByThisUser(stats)) {
    throw new Error(`${filePath} belongs to another user. Use a file you created, in a directory only you can write to.`);
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new Error(`${filePath} can be read by other users. Create it under umask 077, or run chmod 600 on it.`);
  }
}

async function assertSessionPathUsable(sessionOut: string): Promise<void> {
  const directory = path.dirname(sessionOut);
  const parent = await stat(directory).catch(() => undefined);
  if (!parent?.isDirectory()) {
    throw new Error(`${directory} is not an existing directory. Create it before running the login.`);
  }
  let existing;
  try {
    existing = await lstat(sessionOut);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return;
    throw err;
  }
  if (existing.isDirectory()) {
    throw new Error(`${sessionOut} is a directory. Set TELEGRAM_SESSION_OUT to a file path.`);
  }
  if (process.platform !== "win32" && !ownedByThisUser(existing)) {
    throw new Error(`${sessionOut} already exists and belongs to another user. Choose a path in a directory only you can write to.`);
  }
}

function ownedByThisUser(stats: Stats): boolean {
  return typeof process.getuid !== "function" || stats.uid === process.getuid();
}

function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim() ?? "";
  if (!value) throw new Error(`${name} is required for file login.`);
  return value;
}

function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw?.trim()) return fallback;
  if (!/^\d+$/.test(raw.trim()) || Number(raw.trim()) < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return Number(raw.trim());
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
