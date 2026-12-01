import { parseChatList } from "./chat-ref.js";
import {
  DEFAULT_DIALOG_SCAN_CAP,
  DEFAULT_FLOOD_RETRY_SECONDS,
  DEFAULT_MAX_SENDS_PER_HOUR,
  DEFAULT_MIN_INTERVAL_MS,
  MAX_DIALOG_SCAN_CAP,
  MAX_SENDS_PER_HOUR_LIMIT,
  MIN_AUTH_TOKEN_CHARS,
  SERVICE_NOTIFICATIONS_CHAT_ID,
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
  apiId: number;
  apiHash: string;
  stringSession: string;
  transport: TransportMode;
  host: string;
  port: number;
  authToken?: string;
  minIntervalMs: number;
  floodRetryMaxSeconds: number;
  dialogScanCap: number;
  mtproto: MtprotoTransportName;
  /** Chats no tool may read or write. Always includes Telegram's service chat. */
  chatDenylist: string[];
  /** Undefined unless TELEGRAM_ENABLE_WRITES is set: the write tools are then not registered. */
  writes?: WriteSettings;
  secrets: string[];
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim() ?? "";
  if (!value) {
    throw new TelegramToolError(
      "CONFIG",
      `${name} is required. Set it in the environment or in the plugin setup fields. The value is never logged.`,
    );
  }
  return value;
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

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const apiIdRaw = required(env, "TELEGRAM_API_ID");
  if (!/^\d+$/.test(apiIdRaw)) {
    throw new TelegramToolError(
      "CONFIG",
      "TELEGRAM_API_ID must be the numeric api_id from my.telegram.org. The value was missing or not a number.",
    );
  }
  const apiHash = required(env, "TELEGRAM_API_HASH");
  const stringSession = required(env, "TELEGRAM_STRING_SESSION");
  if (stringSession.length < 10 || stringSession.length > 8192) {
    throw new TelegramToolError(
      "CONFIG",
      "TELEGRAM_STRING_SESSION does not look like a StringSession. Generate one with npm run login.",
    );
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

  const secrets = [apiHash, stringSession, authToken].filter((value): value is string => Boolean(value && value.length >= 8));
  const writes = parseWrites(env);

  return {
    apiId: Number(apiIdRaw),
    apiHash,
    stringSession,
    transport,
    host,
    port,
    ...(authToken ? { authToken } : {}),
    chatDenylist: [SERVICE_NOTIFICATIONS_CHAT_ID, ...parseChats(env, "TELEGRAM_CHAT_DENYLIST")],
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
    secrets,
  };
}
