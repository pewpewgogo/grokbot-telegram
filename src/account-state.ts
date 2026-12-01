import type { AppConfig } from "./config.js";
import { fingerprintSession, type StoredCredentials } from "./session-store.js";

export type SecretSource = "environment" | "file" | "none";

export interface ResolvedAccount {
  apiId?: number;
  apiHash?: string;
  apiSource: SecretSource;
  session?: string;
  sessionSource: SecretSource;
}

export function resolveAccount(
  config: Pick<AppConfig, "apiId" | "apiHash" | "stringSession">,
  stored: { credentials?: StoredCredentials; session?: string },
  revokedEnvFingerprints: ReadonlySet<string>,
): ResolvedAccount {
  let apiId: number | undefined;
  let apiHash: string | undefined;
  let apiSource: SecretSource = "none";
  if (config.apiId !== undefined && config.apiHash) {
    apiId = config.apiId;
    apiHash = config.apiHash;
    apiSource = "environment";
  } else if (stored.credentials) {
    apiId = stored.credentials.apiId;
    apiHash = stored.credentials.apiHash;
    apiSource = "file";
  }

  let session: string | undefined;
  let sessionSource: SecretSource = "none";
  const envSession = config.stringSession;
  const envRevoked = Boolean(envSession && revokedEnvFingerprints.has(fingerprintSession(envSession)));
  if (envSession && !envRevoked) {
    session = envSession;
    sessionSource = "environment";
  } else if (stored.session) {
    session = stored.session;
    sessionSource = "file";
  }

  return {
    ...(apiId !== undefined ? { apiId } : {}),
    ...(apiHash ? { apiHash } : {}),
    apiSource,
    ...(session ? { session } : {}),
    sessionSource,
  };
}

export class AccountHolder {
  apiId?: number;
  apiHash?: string;
  apiSource: SecretSource = "none";
  session?: string;
  sessionSource: SecretSource = "none";

  static fromResolved(resolved: ResolvedAccount): AccountHolder {
    const holder = new AccountHolder();
    holder.apiId = resolved.apiId;
    holder.apiHash = resolved.apiHash;
    holder.apiSource = resolved.apiSource;
    holder.session = resolved.session;
    holder.sessionSource = resolved.sessionSource;
    return holder;
  }

  credentials(): { apiId: number; apiHash: string } | undefined {
    if (this.apiId === undefined || !this.apiHash) return undefined;
    return { apiId: this.apiId, apiHash: this.apiHash };
  }

  mtproto(): { apiId: number; apiHash: string; stringSession: string } | undefined {
    const credentials = this.credentials();
    if (!credentials || !this.session) return undefined;
    return { ...credentials, stringSession: this.session };
  }

  signedIn(): boolean {
    return Boolean(this.session);
  }

  adoptFileSession(session: string): void {
    this.session = session;
    this.sessionSource = "file";
  }

  clearSession(): void {
    this.session = undefined;
    this.sessionSource = "none";
  }

  adoptFileCredentials(apiId: number, apiHash: string): void {
    this.apiId = apiId;
    this.apiHash = apiHash;
    this.apiSource = "file";
  }

  clearCredentials(): void {
    this.apiId = undefined;
    this.apiHash = undefined;
    this.apiSource = "none";
  }
}
