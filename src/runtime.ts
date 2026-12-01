import { AccountHolder, resolveAccount } from "./account-state.js";
import { TelegramAccount } from "./account.js";
import { loadConfig, type AppConfig } from "./config.js";
import { log } from "./logger.js";
import { createMtprotoLogin } from "./login/mtproto.js";
import { openGateway, type SessionGateway } from "./mtproto/gateway.js";
import { rememberSecret } from "./redact.js";
import { SessionStore } from "./session-store.js";

export interface Runtime {
  config: AppConfig;
  gateway: SessionGateway;
  account: TelegramAccount;
  close(): Promise<void>;
}

export async function createRuntime(env: NodeJS.ProcessEnv): Promise<Runtime> {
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
  const gateway = openGateway(config, () => holder.mtproto(), () => config.secrets);
  const account = new TelegramAccount({
    config,
    store,
    holder,
    gateway,
    connector: createMtprotoLogin({
      credentials: () => holder.credentials(),
      mtproto: config.mtproto,
      secrets: () => config.secrets,
    }),
    ...(config.stringSession ? { envSession: config.stringSession } : {}),
    warnings: stored.warnings,
  });
  return {
    config,
    gateway,
    account,
    close: () => account.close(),
  };
}
