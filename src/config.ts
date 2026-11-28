import {
  DEFAULT_DIALOG_SCAN_CAP,
  DEFAULT_FLOOD_RETRY_SECONDS,
  DEFAULT_MIN_INTERVAL_MS,
  MAX_DIALOG_SCAN_CAP,
} from "./constants.js";
import { TelegramToolError } from "./errors.js";
import { parseMtprotoTransport, type MtprotoTransportName } from "./mtproto/client.js";

export type TransportMode = "stdio" | "http";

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
  const authToken = env.TELEGRAM_MCP_AUTH_TOKEN?.trim() || undefined;
  if (transport === "http" && !isLoopbackHost(host) && !authToken) {
    throw new TelegramToolError(
      "CONFIG",
      "Refusing to listen beyond loopback without TELEGRAM_MCP_AUTH_TOKEN. Set the token or bind TELEGRAM_MCP_HOST to 127.0.0.1.",
    );
  }

  const secrets = [apiHash, stringSession, authToken].filter((value): value is string => Boolean(value && value.length >= 8));

  return {
    apiId: Number(apiIdRaw),
    apiHash,
    stringSession,
    transport,
    host,
    port,
    ...(authToken ? { authToken } : {}),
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
    mtproto: parseMtprotoTransport(env.TELEGRAM_TRANSPORT),
    secrets,
  };
}
