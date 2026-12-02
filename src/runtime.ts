import { AccountHolder, resolveAccount } from "./account-state.js";
import { TelegramAccount } from "./account.js";
import { guardChats, type AccountGuardedGateway } from "./chat-guard.js";
import { loadConfig, type AppConfig } from "./config.js";
import { log } from "./logger.js";
import type { LoginConnector } from "./login/client.js";
import { createMtprotoLogin } from "./login/mtproto.js";
import { openGateway, type GatewayCredentials, type SessionGateway } from "./mtproto/gateway.js";
import { rememberSecret } from "./redact.js";
import { SessionStore } from "./session-store.js";
import { WriteControls } from "./tools/writes.js";

export interface Runtime {
  config: AppConfig;
  /** The messaging gateway behind the deny list. Every messaging tool goes through it, so no tool can reach a blocked chat. */
  gateway: AccountGuardedGateway;
  /**
   * Undefined unless TELEGRAM_ENABLE_WRITES is set. Without write controls the
   * send, forward, and mark-read tools are never registered.
   */
  writes: WriteControls | undefined;
  account: TelegramAccount;
  close(): Promise<void>;
}

/**
 * The two things that reach Telegram. A test passes its own, so that everything
 * else here is wired exactly as it is in production.
 */
export interface TelegramConnections {
  gateway?: (credentials: () => GatewayCredentials | undefined) => SessionGateway;
  connector?: LoginConnector;
  /** A clock, for tests of the limits that run on time. */
  now?: () => number;
}

export async function createRuntime(env: NodeJS.ProcessEnv, connections: TelegramConnections = {}): Promise<Runtime> {
  const config = loadConfig(env);
  const store = new SessionStore(config.dataDir);
  const stored = await store.load();
  for (const warning of stored.warnings) log("info", warning, {}, config.secrets);
  if (stored.credentials) rememberSecret(config.secrets, stored.credentials.apiHash);
  if (stored.session) rememberSecret(config.secrets, stored.session);
  const resolved = resolveAccount(config, stored, stored.revokedEnvFingerprints);
  if (resolved.apiHash) rememberSecret(config.secrets, resolved.apiHash);
  if (resolved.session) rememberSecret(config.secrets, resolved.session);
  const holder = AccountHolder.fromResolved(resolved);
  const session =
    connections.gateway?.(() => holder.mtproto()) ?? openGateway(config, () => holder.mtproto(), () => config.secrets);
  const account = new TelegramAccount({
    config,
    store,
    holder,
    gateway: session,
    connector:
      connections.connector ??
      createMtprotoLogin({
        credentials: () => holder.credentials(),
        mtproto: config.mtproto,
        secrets: () => config.secrets,
      }),
    ...(config.stringSession ? { envSession: config.stringSession } : {}),
    warnings: stored.warnings,
    ...(connections.now ? { now: connections.now } : {}),
    // Scrubbed against the environment's secrets only, like the audit line for a send.
    audit: (entry) => log("info", "telegram login", entry, config.envSecrets),
  });

  const gateway = guardChats(session, config.chatDenylist);
  // An audit line is built from ids the server resolved itself. It is scrubbed
  // against the environment's secrets only, which are fixed at startup, so no
  // value that turns up later can blank the chat or the tool it names.
  const writes = config.writes
    ? new WriteControls(config.writes, gateway, {
        audit: (entry) => log("info", "telegram write", entry, config.envSecrets),
      })
    : undefined;
  // The allowlist and the deny list cache `me` as one account's id, and a draft
  // names a chat on the account that made it. Both are dropped when the account changes.
  account.watchSession(() => {
    gateway.resetAccountPolicies();
    writes?.resetAccount();
  });

  return {
    config,
    gateway,
    writes,
    account,
    close: () => account.close(),
  };
}
