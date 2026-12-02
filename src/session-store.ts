import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { TelegramToolError } from "./errors.js";
import { readPrivateText, writeSecretFile } from "./login-files.js";

const SESSION_FILE = "session";
const CREDENTIALS_FILE = "api-credentials.json";
const REVOKED_FILE = "revoked-env-sessions";
const PIN_FILE = "account-pin";

const UNUSABLE_PIN =
  "The record of which Telegram account this machine is set up for (the file account-pin in the plugin's data directory) cannot be used: it is unreadable, open to other users, or not an account id. No sign-in is accepted until the owner fixes or deletes that file.";

export interface StoredCredentials {
  apiId: number;
  apiHash: string;
}

export interface StoredAccount {
  credentials?: StoredCredentials;
  session?: string;
  revokedEnvFingerprints: Set<string>;
  warnings: string[];
}

/**
 * Letters and digits only, 16 to 128 of them. A stored hash joins the list that
 * logs are scrubbed against, and it is read back into that list at every start.
 * A value with quotes or punctuation in it could be shaped to match part of a
 * log line, so it is refused when it is saved and ignored when it is loaded.
 */
export function usableApiHash(value: string): boolean {
  return /^[A-Za-z0-9]{16,128}$/.test(value);
}

export function fingerprintSession(session: string): string {
  return createHash("sha256").update(session).digest("hex");
}

export class SessionStore {
  constructor(readonly dataDir: string) {}

  async load(): Promise<StoredAccount> {
    const warnings: string[] = [];
    const credentials = await this.readCredentials(warnings);
    const session = await this.readSession(warnings);
    const revokedEnvFingerprints = await this.readRevoked();
    return {
      ...(credentials ? { credentials } : {}),
      ...(session ? { session } : {}),
      revokedEnvFingerprints,
      warnings,
    };
  }

  async writeCredentials(credentials: StoredCredentials): Promise<void> {
    await this.writePrivate(
      this.credentialsPath,
      `${JSON.stringify({ apiId: credentials.apiId, apiHash: credentials.apiHash })}\n`,
    );
  }

  async writeSession(session: string): Promise<void> {
    await this.writePrivate(this.sessionPath, session);
  }

  async deleteSession(): Promise<void> {
    await rm(this.sessionPath, { force: true });
  }

  async deleteCredentials(): Promise<void> {
    await rm(this.credentialsPath, { force: true });
  }

  async revokeEnvSession(session: string): Promise<void> {
    const fingerprint = fingerprintSession(session);
    const current = await this.readRevoked();
    if (current.has(fingerprint)) return;
    current.add(fingerprint);
    await this.writePrivate(this.revokedPath, `${[...current].join("\n")}\n`);
  }

  /**
   * The id of the account this machine is set up for, or undefined when none is
   * recorded yet. A record that cannot be trusted is an error, not an absence:
   * treating it as "no account yet" would let any account sign in.
   */
  async readPin(): Promise<string | undefined> {
    let text: string | undefined;
    try {
      text = await readPrivateText(this.pinPath);
    } catch {
      throw new TelegramToolError("CONFIG", UNUSABLE_PIN);
    }
    if (text === undefined) return undefined;
    const id = text.trim();
    if (!/^[1-9]\d{0,19}$/.test(id)) throw new TelegramToolError("CONFIG", UNUSABLE_PIN);
    return id;
  }

  async writePin(accountId: string): Promise<void> {
    await this.writePrivate(this.pinPath, `${accountId}\n`);
  }

  async hasSessionFile(): Promise<boolean> {
    try {
      const info = await lstat(this.sessionPath);
      return info.isFile() || info.isSymbolicLink();
    } catch (err) {
      if (isMissing(err)) return false;
      throw new TelegramToolError("CONFIG", "The local session file could not be checked. Its contents were not logged.");
    }
  }

  private get sessionPath(): string {
    return path.join(this.dataDir, SESSION_FILE);
  }

  private get credentialsPath(): string {
    return path.join(this.dataDir, CREDENTIALS_FILE);
  }

  private get revokedPath(): string {
    return path.join(this.dataDir, REVOKED_FILE);
  }

  private get pinPath(): string {
    return path.join(this.dataDir, PIN_FILE);
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const info = await lstat(this.dataDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new TelegramToolError("CONFIG", "The Telegram data directory must be a real directory, not a link.");
    }
    if (process.platform !== "win32" && typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new TelegramToolError("CONFIG", "The Telegram data directory belongs to another user.");
    }
    await chmod(this.dataDir, 0o700);
  }

  private async writePrivate(filePath: string, contents: string): Promise<void> {
    await this.ensureDir();
    await writeSecretFile(filePath, contents);
    await chmod(filePath, 0o600);
  }

  private async readCredentials(warnings: string[]): Promise<StoredCredentials | undefined> {
    const text = await this.readText(this.credentialsPath, warnings, "Stored API credentials");
    if (!text) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isCredentials(parsed)) {
        warnings.push("Stored API credentials were ignored because the file is not usable. They were not logged.");
        return undefined;
      }
      return parsed;
    } catch {
      warnings.push("Stored API credentials were ignored because the file is not usable. They were not logged.");
      return undefined;
    }
  }

  private async readSession(warnings: string[]): Promise<string | undefined> {
    const text = await this.readText(this.sessionPath, warnings, "Stored session");
    if (!text) return undefined;
    const session = text.trim();
    if (session.length < 10 || session.length > 8192) {
      warnings.push("Stored session file was ignored because it is not usable. It was not logged.");
      return undefined;
    }
    return session;
  }

  private async readRevoked(): Promise<Set<string>> {
    // A list we cannot trust must stop startup. Ignoring it would reuse a session logout already revoked.
    let text: string | undefined;
    try {
      text = await readPrivateText(this.revokedPath);
    } catch {
      throw new TelegramToolError(
        "CONFIG",
        "The revoked-session list could not be read. The server will not start, so a logged-out session is not reused. Its contents were not logged.",
      );
    }
    const fingerprints = new Set<string>();
    if (!text) return fingerprints;
    for (const line of text.split("\n")) {
      const fingerprint = line.trim();
      if (/^[a-f0-9]{64}$/.test(fingerprint)) fingerprints.add(fingerprint);
    }
    return fingerprints;
  }

  private async readText(filePath: string, warnings?: string[], label?: string): Promise<string | undefined> {
    try {
      return await readPrivateText(filePath);
    } catch (err) {
      if (warnings && label) {
        warnings.push(privateFileWarning(label, err));
        return undefined;
      }
      throw new TelegramToolError("CONFIG", "A local Telegram file could not be read. Its contents were not logged.");
    }
  }
}

function privateFileWarning(label: string, err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  if (/other users/.test(message)) return `${label} was ignored because other users can read it. It was not loaded.`;
  if (/another user/.test(message)) return `${label} was ignored because it belongs to another user. It was not loaded.`;
  if (/not a regular file/.test(message)) return `${label} was ignored because it is not a regular file.`;
  return `${label} could not be read and was ignored. The contents were not logged.`;
}

function isCredentials(value: unknown): value is StoredCredentials {
  if (typeof value !== "object" || value === null) return false;
  if (!("apiId" in value) || !("apiHash" in value)) return false;
  const apiId = value.apiId;
  const apiHash = value.apiHash;
  return typeof apiId === "number" && Number.isSafeInteger(apiId) && apiId > 0 && typeof apiHash === "string" && usableApiHash(apiHash);
}

function isMissing(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
