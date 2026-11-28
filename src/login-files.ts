import { chmod, open, readFile } from "node:fs/promises";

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
 */
export async function performFileLogin(
  config: FileLoginConfig,
  start: (handlers: FileLoginHandlers) => Promise<string>,
  stderr: (line: string) => void,
): Promise<void> {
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

export async function deliverSession(
  session: string,
  sessionOut: string,
  stderr: (line: string) => void,
): Promise<void> {
  if (session.trim().length < 10) {
    throw new Error("Telegram did not return a session string.");
  }
  await writeSecretFile(sessionOut, session.trim());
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
  const read = options.readFile ?? readOptionalText;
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

export async function writeSecretFile(filePath: string, contents: string): Promise<void> {
  const handle = await open(filePath, "w", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
  } finally {
    await handle.close();
  }
  await chmod(filePath, 0o600);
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

async function readOptionalText(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
    if (code === "ENOENT") return undefined;
    throw err;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
