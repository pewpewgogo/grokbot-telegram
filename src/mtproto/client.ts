import { Logger, TelegramClient } from "teleproto";
import { TcpTransport, WebSocketTransport, type Transport } from "teleproto/network";
import { StringSession } from "teleproto/sessions";
import { TelegramToolError } from "../errors.js";
import { VERSION } from "../constants.js";

export type MtprotoTransportName = "tcp" | "websocket";

/** TCP probe attempts before a rejected handshake may switch to WebSocket. */
const TCP_PROBE_RETRIES = 1;
const DEFAULT_CONNECTION_RETRIES = 5;

export interface MtprotoClientConfig {
  apiId: number;
  apiHash: string;
  stringSession: string;
  mtproto: MtprotoTransportName;
}

export function parseMtprotoTransport(raw: string | undefined): MtprotoTransportName {
  const value = raw?.trim() || "tcp";
  if (value === "tcp" || value === "websocket") return value;
  throw new TelegramToolError("CONFIG", "TELEGRAM_TRANSPORT must be tcp or websocket.");
}

export function createMtprotoTransport(name: MtprotoTransportName): Transport {
  switch (name) {
    case "tcp":
      return new TcpTransport();
    case "websocket":
      return new WebSocketTransport();
    default: {
      const unexpected: never = name;
      throw new Error(`Unexpected MTProto transport: ${String(unexpected)}`);
    }
  }
}

export function clientParams(mtproto: MtprotoTransportName, connectionRetries = DEFAULT_CONNECTION_RETRIES) {
  return {
    connectionRetries,
    requestRetries: 2,
    floodSleepThreshold: 0,
    autoReconnect: true,
    catchUp: false,
    deviceModel: "Telegram User MCP",
    appVersion: VERSION,
    langCode: "en",
    systemLangCode: "en",
    baseLogger: quietLogger(),
    transport: createMtprotoTransport(mtproto),
  };
}

function quietLogger(): Logger {
  const logger = new Logger();
  logger.setLevel("none" as Logger["logLevel"]);
  return logger;
}

export function createClient(config: MtprotoClientConfig, connectionRetries?: number): TelegramClient {
  return new TelegramClient(
    new StringSession(config.stringSession),
    config.apiId,
    config.apiHash,
    clientParams(config.mtproto, connectionRetries),
  );
}

export function isBrokenTcpHandshake(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const message = "message" in current && typeof current.message === "string" ? current.message : "";
    if (/Invalid (?:intermediate|full) packet length/i.test(message)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/**
 * Opens a client on the requested transport. `tcp` tries a direct socket first.
 * A proxy that answers the MTProto handshake with an invalid packet length is
 * retried once over WebSocket. `websocket` never tries TCP.
 */
export async function openMtprotoClient<T>(
  config: MtprotoClientConfig,
  run: (client: TelegramClient) => Promise<T>,
  onFallback: (message: string) => void,
  options?: { allowFallback?: (err: unknown) => boolean },
): Promise<{ client: TelegramClient; result: T; mtproto: MtprotoTransportName }> {
  const allowFallback = options?.allowFallback ?? isBrokenTcpHandshake;
  const client = createClient(config, config.mtproto === "tcp" ? TCP_PROBE_RETRIES : undefined);
  try {
    const result = await run(client);
    return { client, result, mtproto: config.mtproto };
  } catch (err) {
    await client.disconnect().catch(() => undefined);
    if (config.mtproto !== "tcp" || !allowFallback(err)) throw err;
    onFallback("Direct MTProto TCP was rejected. Retrying over WebSocket.");
    const fallback = createClient({ ...config, mtproto: "websocket" });
    try {
      const result = await run(fallback);
      return { client: fallback, result, mtproto: "websocket" };
    } catch (fallbackErr) {
      await fallback.disconnect().catch(() => undefined);
      throw fallbackErr;
    }
  }
}
