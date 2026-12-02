import os from "node:os";
import path from "node:path";
import { parseChatList } from "./chat-ref.js";
import {
  BUILT_IN_CHAT_DENYLIST,
  DEFAULT_DIALOG_SCAN_CAP,
  DEFAULT_FLOOD_RETRY_SECONDS,
  DEFAULT_MAX_SENDS_PER_HOUR,
  DEFAULT_MIN_INTERVAL_MS,
  MAX_DIALOG_SCAN_CAP,
  MAX_SENDS_PER_HOUR_LIMIT,
  MIN_AUTH_TOKEN_CHARS,
} from "./constants.js";
import { TelegramToolError } from "./errors.js";
import { parseMtprotoTransport, type MtprotoTransportName } from "./mtproto/client.js";

export type TransportMode = "stdio" | "http";

/** Limits on send_message and forward_message. Present only when writes are enabled. */
export interface WriteSettings {
  /** The only chats that may receive a message, or "any" when the operator chose `*`. */
  allowlist: readonly string[] | "any";
  maxSendsPerHour: number;
  /** Refuse to send when the host app cannot show the person a confirmation prompt. */
  requireHumanConfirm: boolean;
}

export interface AppConfig {
  apiId?: number;
  apiHash?: string;
  stringSession?: string;
  /** Where a session created from the chat is stored. Never sent anywhere. */
  dataDir: string;
  transport: TransportMode;
  host: string;
  port: number;
  authToken?: string;
  minIntervalMs: number;
  floodRetryMaxSeconds: number;
  dialogScanCap: number;
  mtproto: MtprotoTransportName;
  /** Chats no tool may read or write. Always starts with the built-in entries. */
  chatDenylist: string[];
  /** Undefined unless TELEGRAM_ENABLE_WRITES is set: the write tools are then not registered. */
  writes?: WriteSettings;
  /**
   * True when TELEGRAM_ENABLE_LOGIN_TOOLS is set. Without it only login_status is
   * registered, so nothing in a chat can start a login, finish one, store api
   * credentials, or log this machine out.
   */
  loginTools: boolean;
  /**
   * True when TELEGRAM_LOGIN_WITHOUT_PROMPT is set. A logout and a new sign-in
   * are each put to the person as a yes or no question. An app that cannot show
   * that question gets a refusal, unless this is set.
   */
  loginWithoutPrompt: boolean;
  /**
   * True when TELEGRAM_LOGIN_SECRETS_IN_CHAT is set. An app that cannot show a
   * form then takes the login code, the two-factor password and the api_hash as
   * tool arguments, which means the person types them into the chat and the
   * assistant passes them on. Off, such an app can sign in by QR code only.
   */
  loginSecretsInChat: boolean;
  /**
   * TELEGRAM_ACCOUNT_ID: the only account the login tools may sign this machine in
   * to. Without it the server keeps its own record of the account, in the data
   * directory.
   */
  accountId?: string;
  /**
   * Everything logs and error messages are scrubbed against. It grows while the
   * process runs: a stored api_hash and each session the server signs in with are
   * added. Only values the owner or Telegram supplied belong here, never a value
   * that arrived as a tool argument.
   */
  secrets: string[];
  /**
   * The secrets that came from the environment. Fixed at startup. The audit lines
   * for sends and for logins are scrubbed against this list alone, so nothing that
   * happens later can blank what they record.
   */
  envSecrets: readonly string[];
}

/**
 * Reads an optional variable. A blank value reads as unset, and so does a
 * `${NAME}` placeholder that a plugin host passed through without filling in.
 */
function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim() ?? "";
  if (!value || /^\$\{[A-Za-z0-9_]+\}$/.test(value)) return undefined;
  return value;
}

function parseTransport(raw: string | undefined): TransportMode {
  const value = raw?.trim() || "stdio";
  switch (value) {
    case "stdio":
    case "http":
      return value;
    default:
      throw new TelegramToolError("CONFIG", "TELEGRAM_MCP_TRANSPORT must be stdio or http.");
  }
}

function parsePort(raw: string | undefined): number {
  if (!raw?.trim()) return 8787;
  if (!/^\d+$/.test(raw.trim())) {
    throw new TelegramToolError("CONFIG", "TELEGRAM_MCP_PORT must be an integer from 1 to 65535.");
  }
  const port = Number(raw.trim());
  if (port < 1 || port > 65535) {
    throw new TelegramToolError("CONFIG", "TELEGRAM_MCP_PORT must be an integer from 1 to 65535.");
  }
  return port;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string, max: number): number {
  if (!raw?.trim()) return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new TelegramToolError("CONFIG", `${name} must be a non-negative integer up to ${max}.`);
  }
  const value = Number(raw.trim());
  if (value > max) {
    throw new TelegramToolError("CONFIG", `${name} must be a non-negative integer up to ${max}.`);
  }
  return value;
}

function parseFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = optional(env, name)?.toLowerCase();
  if (value === undefined) return false;
  if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
  if (value === "0" || value === "false" || value === "no" || value === "off") return false;
  throw new TelegramToolError("CONFIG", `${name} must be 1 or 0.`);
}

function parseChats(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = optional(env, name);
  if (raw === undefined) return [];
  const chats = parseChatList(raw);
  if (!chats) {
    throw new TelegramToolError(
      "CONFIG",
      `${name} must be a comma separated list of chats: me, a @username, or a numeric id from list_dialogs.`,
    );
  }
  return chats;
}

function parseWrites(env: NodeJS.ProcessEnv): WriteSettings | undefined {
  if (!parseFlag(env, "TELEGRAM_ENABLE_WRITES")) return undefined;
  const raw = optional(env, "TELEGRAM_SEND_ALLOWLIST");
  if (raw === undefined) {
    throw new TelegramToolError(
      "CONFIG",
      "TELEGRAM_ENABLE_WRITES needs TELEGRAM_SEND_ALLOWLIST: the chats this account may message (me, a @username, or a numeric id), or * for any chat.",
    );
  }
  const allowlist = raw === "*" ? "any" : parseChats(env, "TELEGRAM_SEND_ALLOWLIST");
  if (allowlist !== "any" && allowlist.length === 0) {
    throw new TelegramToolError("CONFIG", "TELEGRAM_SEND_ALLOWLIST names no chat. List at least one, or use * for any chat.");
  }
  const maxSendsPerHour = parseNonNegativeInt(
    optional(env, "TELEGRAM_MAX_SENDS_PER_HOUR"),
    DEFAULT_MAX_SENDS_PER_HOUR,
    "TELEGRAM_MAX_SENDS_PER_HOUR",
    MAX_SENDS_PER_HOUR_LIMIT,
  );
  if (maxSendsPerHour < 1) {
    throw new TelegramToolError(
      "CONFIG",
      "TELEGRAM_MAX_SENDS_PER_HOUR must be at least 1. Leave TELEGRAM_ENABLE_WRITES unset to turn sending off.",
    );
  }
  return {
    allowlist,
    maxSendsPerHour,
    requireHumanConfirm: parseFlag(env, "TELEGRAM_REQUIRE_HUMAN_CONFIRM"),
  };
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function resolveDataDir(env: NodeJS.ProcessEnv): string {
  const configured = optional(env, "TELEGRAM_DATA_DIR");
  if (configured) return path.resolve(configured);
  const xdg = optional(env, "XDG_DATA_HOME");
  if (xdg) return path.join(xdg, "telegram-user-mcp");
  return path.join(os.homedir(), ".local", "share", "telegram-user-mcp");
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const apiIdRaw = optional(env, "TELEGRAM_API_ID");
  const apiHash = optional(env, "TELEGRAM_API_HASH");
  const stringSessionRaw = optional(env, "TELEGRAM_STRING_SESSION");
  if (Boolean(apiIdRaw) !== Boolean(apiHash)) {
    throw new TelegramToolError(
      "CONFIG",
      "Set both TELEGRAM_API_ID and TELEGRAM_API_HASH, or leave both empty and save them with save_api_credentials. The values were not logged.",
    );
  }
  let apiId: number | undefined;
  if (apiIdRaw) {
    if (!/^\d+$/.test(apiIdRaw)) {
      throw new TelegramToolError(
        "CONFIG",
        "TELEGRAM_API_ID must be the numeric api_id from my.telegram.org. The value was missing or not a number.",
      );
    }
    apiId = Number(apiIdRaw);
  }
  let stringSession: string | undefined;
  if (stringSessionRaw) {
    if (stringSessionRaw.length < 10 || stringSessionRaw.length > 8192) {
      throw new TelegramToolError(
        "CONFIG",
        "TELEGRAM_STRING_SESSION does not look like a StringSession. Generate one with npm run login, or leave it empty and sign in with the login tools.",
      );
    }
    stringSession = stringSessionRaw;
  }

  const transport = parseTransport(env.TELEGRAM_MCP_TRANSPORT);
  const host = env.TELEGRAM_MCP_HOST?.trim() || "127.0.0.1";
  const port = parsePort(env.TELEGRAM_MCP_PORT);
  const authToken = optional(env, "TELEGRAM_MCP_AUTH_TOKEN");
  if (transport === "http") {
    // A loopback bind is not a boundary: other local processes, other users, and a
    // reverse proxy on the same host all reach it.
    if (!authToken) {
      throw new TelegramToolError(
        "CONFIG",
        "TELEGRAM_MCP_TRANSPORT=http requires TELEGRAM_MCP_AUTH_TOKEN, including on 127.0.0.1. Generate one with: openssl rand -hex 32",
      );
    }
    if (authToken.length < MIN_AUTH_TOKEN_CHARS) {
      throw new TelegramToolError(
        "CONFIG",
        `TELEGRAM_MCP_AUTH_TOKEN must be at least ${MIN_AUTH_TOKEN_CHARS} characters. Generate one with: openssl rand -hex 32`,
      );
    }
  }

  const accountId = optional(env, "TELEGRAM_ACCOUNT_ID");
  if (accountId !== undefined && !/^[1-9]\d{0,19}$/.test(accountId)) {
    throw new TelegramToolError(
      "CONFIG",
      "TELEGRAM_ACCOUNT_ID must be the numeric id of your own Telegram account, as get_me shows it.",
    );
  }

  const secrets = [apiHash, stringSession, authToken].filter((value): value is string => Boolean(value && value.length >= 8));
  const writes = parseWrites(env);

  return {
    ...(apiId !== undefined ? { apiId } : {}),
    ...(apiHash ? { apiHash } : {}),
    ...(stringSession ? { stringSession } : {}),
    dataDir: resolveDataDir(env),
    transport,
    host,
    port,
    ...(authToken ? { authToken } : {}),
    chatDenylist: [...BUILT_IN_CHAT_DENYLIST, ...parseChats(env, "TELEGRAM_CHAT_DENYLIST")],
    ...(writes ? { writes } : {}),
    minIntervalMs: parseNonNegativeInt(env.TELEGRAM_MIN_INTERVAL_MS, DEFAULT_MIN_INTERVAL_MS, "TELEGRAM_MIN_INTERVAL_MS", 60_000),
    floodRetryMaxSeconds: parseNonNegativeInt(
      env.TELEGRAM_FLOOD_RETRY_MAX_SECONDS,
      DEFAULT_FLOOD_RETRY_SECONDS,
      "TELEGRAM_FLOOD_RETRY_MAX_SECONDS",
      30,
    ),
    dialogScanCap: parseNonNegativeInt(
      env.TELEGRAM_DIALOG_SCAN_CAP,
      DEFAULT_DIALOG_SCAN_CAP,
      "TELEGRAM_DIALOG_SCAN_CAP",
      MAX_DIALOG_SCAN_CAP,
    ),
    mtproto: parseMtprotoTransport(optional(env, "TELEGRAM_TRANSPORT")),
    loginTools: parseFlag(env, "TELEGRAM_ENABLE_LOGIN_TOOLS"),
    loginSecretsInChat: parseFlag(env, "TELEGRAM_LOGIN_SECRETS_IN_CHAT"),
    loginWithoutPrompt: parseFlag(env, "TELEGRAM_LOGIN_WITHOUT_PROMPT"),
    ...(accountId ? { accountId } : {}),
    secrets,
    envSecrets: Object.freeze([...secrets]),
  };
}
