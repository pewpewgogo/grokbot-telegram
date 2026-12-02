import { AccountHolder, type SecretSource } from "./account-state.js";
import type { AppConfig } from "./config.js";
import type { AccountProfile } from "./domain.js";
import { mapUnknownError, TelegramToolError } from "./errors.js";
import type { LoginConnector } from "./login/client.js";
import {
  LoginService,
  type CodeSent,
  type ConfirmRequired,
  type Consent,
  type PasswordRequired,
  type QrReady,
  type QrWaitResult,
  type SignedIn,
} from "./login/service.js";
import {
  API_SETUP_GUIDE,
  LOGIN_TOOLS_OFF,
  LOGIN_TOOLS_OFF_GUIDE,
  ACCOUNT_NOT_ASKED,
  DATA_DIR_UNWRITABLE,
  LOGOUT_CLEANUP_LEFT,
  NO_PROMPT_STATUS,
  PIN_NOT_RECORDED,
  SESSION_UNKNOWN_NO_RECORD,
  SIGN_IN_GUIDE,
  STORED_SESSION_BLOCKS_LOGIN,
  STORED_SESSION_REFUSED,
  STORED_SESSION_REFUSED_TOOLS_OFF,
  storedSessionNoRecord,
  otherAccount,
} from "./login/text.js";
import type { SessionGateway } from "./mtproto/gateway.js";
import { MinInterval } from "./rate-limit.js";
import { redactSecrets, rememberSecret } from "./redact.js";
import { failure, type ToolResult } from "./result.js";
import { usableApiHash, type SessionStore } from "./session-store.js";

export interface LoginStatus {
  signed_in: boolean;
  account?: AccountProfile;
  /** Whether the tools that sign in and log out exist on this machine. The owner decides that in the plugin setup. */
  login_tools: "on" | "off";
  /**
   * The only account the login tools will sign this machine in to, once one is
   * on record. Nothing in a chat can change it.
   */
  pinned_account_id?: string;
  api_configured: boolean;
  api_source: SecretSource;
  session_source: SecretSource;
  pending: "none" | "code" | "password" | "qr" | "confirm";
  next_step: string;
  guide?: readonly string[];
  warnings?: readonly string[];
  session_problem?: string;
}

export interface SavedCredentials {
  saved: true;
  storage: "local_file";
}

export interface LoggedOut {
  status: "logged_out";
  telegram: "revoked" | "local_only" | "not_signed_in";
  credentials: "kept" | "deleted" | "environment";
  note: string;
}

export interface TelegramAccountDeps {
  config: AppConfig;
  store: SessionStore;
  holder: AccountHolder;
  gateway: SessionGateway;
  connector: LoginConnector;
  envSession?: string;
  warnings?: readonly string[];
  /** A clock, for tests of the limits that run on time. */
  now?: () => number;
  /**
   * Records a logout, a login, or a change of stored credentials. The entry
   * never carries a phone number, a code, a password, or a session.
   */
  audit?: (entry: LoginAuditEntry) => void;
}

export type LoginAuditEntry = Record<string, string | number | boolean>;

/**
 * The signed-in account for this process. Login uses a fresh auth key and
 * disconnects it before the gateway connects with the saved session.
 */
export class TelegramAccount {
  readonly login: LoginService;
  private readonly warnings: string[];
  private sessionChanged: () => void = () => undefined;

  constructor(private readonly deps: TelegramAccountDeps) {
    this.warnings = [...(deps.warnings ?? [])];
    const now = deps.now ?? Date.now;
    // Login calls are spaced like messaging calls. They go out on a connection of their own, so they keep their own time.
    const spacing = new MinInterval(deps.config.minIntervalMs, now);
    this.login = new LoginService({
      connect: deps.connector,
      secrets: () => deps.config.secrets,
      rememberSession: (session) => this.remember(session),
      pace: () => spacing.wait(),
      now,
      admit: (account) => this.admit(account),
      onTurnedAway: (entry) => this.audit("login_device_turned_away", entry),
      onAuthorized: async (session, account) => {
        await deps.gateway.close();
        await deps.store.writeSession(session);
        deps.holder.adoptFileSession(session);
        if (deps.envSession) await deps.store.revokeEnvSession(deps.envSession);
        await this.recordFirstAccount(account.id);
        this.sessionChanged();
      },
    });
  }

  /** True when the owner turned the login tools on. Otherwise only login_status exists. */
  get loginTools(): boolean {
    return this.deps.config.loginTools === true;
  }

  /** True when the owner let a logout and a sign-in go ahead on an app that cannot ask the person first. */
  get withoutPrompt(): boolean {
    return this.deps.config.loginWithoutPrompt === true;
  }

  /** True when the owner allowed the code, the password and the api_hash as tool arguments on an app without forms. */
  get secretsInChat(): boolean {
    return this.deps.config.loginSecretsInChat === true;
  }

  /**
   * `app.canAsk` is whether the app that is asking can show a yes or no question.
   * The next step depends on it: the tools it would name refuse on an app that cannot.
   */
  async status(app: { canAsk: boolean } = { canAsk: true }): Promise<ToolResult<LoginStatus>> {
    const view = await this.withPin(this.snapshot(false));
    if (!this.deps.holder.signedIn()) {
      // The steps below name tools. With the tools off they do not exist, so the answer is for the owner instead.
      if (!this.loginTools) {
        return ok({ ...view, signed_in: false, next_step: LOGIN_TOOLS_OFF, guide: LOGIN_TOOLS_OFF_GUIDE });
      }
      // The tools exist, and from this app they would all answer with a refusal.
      if (!app.canAsk && !this.withoutPrompt) return ok({ ...view, signed_in: false, next_step: NO_PROMPT_STATUS });
      const configured = Boolean(this.deps.holder.credentials());
      return ok({
        ...view,
        signed_in: false,
        next_step: configured
          ? "Call login_qr_start, or login_start with a phone number."
          : "Add your api_id and api_hash, then sign in.",
        guide: configured ? SIGN_IN_GUIDE : API_SETUP_GUIDE,
      });
    }
    try {
      const account = await this.deps.gateway.getMe();
      return ok({
        ...view,
        signed_in: true,
        account,
        next_step: "This machine is signed in. Messaging tools can be used.",
      });
    } catch (err) {
      const mapped = mapUnknownError(err);
      return ok({
        ...view,
        signed_in: true,
        session_problem: "Telegram did not accept the stored session.",
        next_step: this.refusedSessionStep(view, app),
        warnings: [...(view.warnings ?? []), redactSecrets(mapped.message, this.deps.config.secrets, 4)],
      });
    }
  }

  /**
   * What to do about a stored session Telegram turned down. It names a step
   * that will work on this machine and from this app: a logout refuses when no
   * account is on record, and when the app cannot show its question.
   */
  private refusedSessionStep(view: LoginStatus, app: { canAsk: boolean }): string {
    if (!this.loginTools) return STORED_SESSION_REFUSED_TOOLS_OFF;
    if (view.pinned_account_id === undefined) return storedSessionNoRecord(this.deps.holder.sessionSource);
    if (!app.canAsk && !this.withoutPrompt) return NO_PROMPT_STATUS;
    return STORED_SESSION_REFUSED;
  }

  credentialsFromEnvironment(): boolean {
    return this.deps.config.apiId !== undefined && Boolean(this.deps.config.apiHash);
  }

  async saveApi(apiIdRaw: string, apiHashRaw: string): Promise<ToolResult<SavedCredentials>> {
    if (this.deps.config.apiId !== undefined && this.deps.config.apiHash) {
      return failure(
        "CONFIG",
        "API credentials are already set in the plugin setup fields. They were not written to disk.",
      );
    }
    const apiIdText = apiIdRaw.trim();
    const apiHash = apiHashRaw.trim();
    if (!/^\d+$/.test(apiIdText) || !Number.isSafeInteger(Number(apiIdText)) || Number(apiIdText) <= 0) {
      return failure("INVALID_INPUT", "api_id must be the numeric id from my.telegram.org. The value was not shown.");
    }
    if (!usableApiHash(apiHash)) {
      return failure("INVALID_INPUT", "api_hash does not look usable. Copy it again from my.telegram.org. It was not shown.");
    }
    const apiId = Number(apiIdText);
    // Only now, after it passed: a refused value is not kept anywhere.
    this.remember(apiHash);
    try {
      await this.deps.store.writeCredentials({ apiId, apiHash });
    } catch (err) {
      // A file-system error names the directory, so its text goes no further than its kind.
      this.audit("api_credentials_not_saved", { error: errorKind(err) });
      return failure("CONFIG", DATA_DIR_UNWRITABLE);
    }
    this.deps.holder.adoptFileCredentials(apiId, apiHash);
    this.audit("api_credentials_saved");
    return ok({ saved: true, storage: "local_file" });
  }

  async loginStart(phone: string, consent: Consent): Promise<ToolResult<CodeSent | SignedIn | ConfirmRequired | AlreadySignedIn>> {
    if (!this.deps.holder.credentials()) {
      return failure("CONFIG", "Telegram api_id and api_hash are not configured. Call login_status and follow the setup steps.");
    }
    if (this.deps.holder.signedIn()) return this.alreadySignedIn();
    try {
      const sent = await this.login.startPhone(phone, consent);
      if (sent.status === "signed_in") return this.signedIn(sent.account);
      if (sent.status === "code_sent") this.audit("login_code_requested");
      return ok(sent);
    } catch (err) {
      return this.fail(err, "login_start");
    }
  }

  async loginFinish(
    input: { code?: string; password?: string },
    consent: Consent,
  ): Promise<ToolResult<PasswordRequired | SignedIn | ConfirmRequired>> {
    try {
      const finished = await this.login.finish(input, consent);
      if (finished.status === "signed_in") return this.signedIn(finished.account);
      return ok(finished);
    } catch (err) {
      return this.fail(err, "login_finish");
    }
  }

  async loginQrStart(consent: Consent): Promise<ToolResult<QrReady | PasswordRequired | SignedIn | ConfirmRequired | AlreadySignedIn>> {
    if (!this.deps.holder.credentials()) {
      return failure("CONFIG", "Telegram api_id and api_hash are not configured. Call login_status and follow the setup steps.");
    }
    if (this.deps.holder.signedIn()) return this.alreadySignedIn();
    try {
      const started = await this.login.startQr(consent);
      if (started.status === "signed_in") return this.signedIn(started.account);
      if (started.status === "qr_ready") this.audit("login_qr_started");
      return ok(started);
    } catch (err) {
      return this.fail(err, "login_qr_start");
    }
  }

  async loginQrWait(timeoutSeconds: number, consent: Consent): Promise<ToolResult<QrWaitResult>> {
    try {
      const waited = await this.login.waitQr(timeoutSeconds, consent);
      if (waited.status === "signed_in") return this.signedIn(waited.account);
      return ok(waited);
    } catch (err) {
      return this.fail(err, "login_qr_wait");
    }
  }

  /** The person's yes or no to the one held sign-in that `id` names. */
  async loginConfirm(id: string, accept: boolean): Promise<ToolResult<SignedIn>> {
    try {
      const confirmed = await this.login.confirm(id, accept);
      return this.signedIn(confirmed.account);
    } catch (err) {
      return this.fail(err, "login_confirm");
    }
  }

  /** Who a logout would log out, for the question that is put to the person. Undefined when Telegram does not say. */
  async accountForLogout(): Promise<AccountProfile | undefined> {
    if (!this.deps.holder.signedIn()) return undefined;
    return this.deps.gateway.getMe().catch(() => undefined);
  }

  /** A login tool stopped on an error nobody expected. The log gets the kind of error, never its text. */
  toolFailed(tool: string, err: unknown): void {
    this.audit("login_tool_failed", { tool, error: errorKind(err) });
  }

  /** A logout the person said no to. It is logged, like one that went ahead. */
  logoutDeclined(): void {
    this.audit("logout_declined");
  }

  async logout(forgetApiCredentials: boolean): Promise<ToolResult<LoggedOut>> {
    await this.login.cancel();
    const active = this.deps.holder.session;
    const source = this.deps.holder.sessionSource;
    let telegram: LoggedOut["telegram"] = "not_signed_in";
    if (active) {
      const unrecorded = await this.recordAccountBeforeLogout(source);
      if (unrecorded) return unrecorded;
      try {
        await this.deps.gateway.logOut();
        telegram = "revoked";
      } catch {
        await this.deps.gateway.close().catch(() => undefined);
        telegram = "local_only";
      }
    } else {
      await this.deps.gateway.close();
    }
    // By now the session is ended at Telegram, or Telegram could not be reached.
    // Whatever goes wrong with the files below, this process stops using the
    // session and says what it could not tidy up. It does not stop half way and
    // go on counting itself signed in.
    let cleaned = true;
    let hadFile = false;
    try {
      hadFile = await this.deps.store.hasSessionFile();
      await this.deps.store.deleteSession();
      if (active && source === "environment") await this.deps.store.revokeEnvSession(active);
    } catch (err) {
      cleaned = false;
      this.audit("logout_cleanup_failed", { error: errorKind(err) });
    }
    this.deps.holder.clearSession();
    this.sessionChanged();

    let credentials: LoggedOut["credentials"] = "kept";
    if (forgetApiCredentials) {
      try {
        await this.deps.store.deleteCredentials();
        if (this.deps.holder.apiSource === "environment") {
          credentials = "environment";
        } else {
          this.deps.holder.clearCredentials();
          credentials = "deleted";
        }
      } catch (err) {
        cleaned = false;
        this.audit("logout_cleanup_failed", { error: errorKind(err) });
      }
    }

    const fileNote =
      hadFile && source !== "file"
        ? " A different session file on this machine was deleted. If that device is still listed, revoke it in Telegram under Settings, Devices."
        : "";
    const telegramNote =
      telegram === "local_only"
        ? " Telegram did not confirm the logout. Check Settings, Devices and revoke Telegram User MCP if it is still listed."
        : "";
    const credentialNote =
      credentials === "environment"
        ? " The api_id and api_hash stay in the plugin setup fields. Clear those fields to remove them."
        : "";
    this.audit("logout", { telegram, credentials, cleaned });
    return ok({
      status: "logged_out",
      telegram,
      credentials,
      note: `${cleaned ? "The local session was removed." : "This machine stopped using the session."}${telegramNote}${fileNote}${credentialNote}${cleaned ? "" : LOGOUT_CLEANUP_LEFT} Nothing secret was included in this result.`,
    });
  }

  /**
   * Called after logout and after a new session is stored. The process-wide send
   * allowlist and deny list cache `me` as one account's id, so they have to be
   * rebuilt before another account is used.
   */
  watchSession(listener: () => void): void {
    this.sessionChanged = listener;
  }

  /** Drops an in-progress login client. Does not close the messaging connection. */
  release(): Promise<void> {
    return this.login.cancel();
  }

  async close(): Promise<void> {
    await this.login.cancel();
    await this.deps.gateway.close();
  }

  private snapshot(signedIn: boolean): LoginStatus {
    const holder = this.deps.holder;
    return {
      signed_in: signedIn,
      login_tools: this.loginTools ? "on" : "off",
      api_configured: Boolean(holder.credentials()),
      api_source: holder.apiSource,
      session_source: holder.sessionSource,
      pending: this.login.pendingKind(),
      next_step: "",
      ...(this.warnings.length > 0 ? { warnings: this.warnings } : {}),
    };
  }

  private async alreadySignedIn(): Promise<ToolResult<AlreadySignedIn>> {
    try {
      const account = await this.deps.gateway.getMe();
      return ok({
        status: "already_signed_in",
        account,
        next_step: "This machine is already signed in. Call logout before starting another login.",
      });
    } catch {
      // Not "call logout": on a machine with no account on record a logout refuses. login_status knows which it is.
      return failure("AUTH", STORED_SESSION_BLOCKS_LOGIN);
    }
  }

  private signedIn(account: AccountProfile): ToolResult<SignedIn & { storage: "local_file" }> {
    this.audit("signed_in", { account_id: account.id });
    // Where the file is stays out of the result. The path is in the server log and the README, for the owner.
    return ok({ status: "signed_in", account, storage: "local_file" });
  }

  private remember(value: string | undefined): void {
    rememberSecret(this.deps.config.secrets, value);
  }

  /**
   * The account this machine is set up for: TELEGRAM_ACCOUNT_ID when the owner
   * set it, otherwise the server's own record. Throws when that record cannot
   * be trusted.
   */
  private async pinnedAccount(): Promise<string | undefined> {
    return this.deps.config.accountId ?? (await this.deps.store.readPin());
  }

  /**
   * Turns down a login for any account but the one on record. A logout makes
   * room for a new sign-in, and without this that sign-in could be for an
   * account somebody else controls: `me` on the send allowlist would then mean
   * their Saved Messages, and the assistant would be reading chats they write.
   */
  private async admit(account: AccountProfile): Promise<void> {
    let pinned: string | undefined;
    try {
      pinned = await this.pinnedAccount();
    } catch (err) {
      this.audit("login_refused", { reason: "account_record_unusable", account_id: account.id });
      throw err;
    }
    if (pinned === undefined || pinned === account.id) return;
    this.audit("login_refused", { reason: "other_account", account_id: account.id, pinned_account_id: pinned });
    throw new TelegramToolError("FORBIDDEN", otherAccount(pinned, account.id));
  }

  /** The first account to sign in becomes the account on record. `admit` already let it through. */
  private async recordFirstAccount(accountId: string): Promise<void> {
    if (this.deps.config.accountId) return;
    try {
      if ((await this.deps.store.readPin()) === undefined) await this.deps.store.writePin(accountId);
    } catch {
      // The session is stored and in use. The record is made at logout instead, which refuses to go ahead without it.
      this.audit("account_record_failed", { account_id: accountId });
    }
  }

  /**
   * A logout is what makes room for another sign-in, so the account has to be on
   * record before its session is revoked. Returns a failure when it cannot be,
   * and the logout then does not happen.
   *
   * A session from the plugin setup is the owner's own choice of account, made
   * outside the chat, so it replaces an older record. A session that was signed
   * in through the tools already matched the record when it was let in.
   */
  private async recordAccountBeforeLogout(source: SecretSource): Promise<ToolResult<never> | undefined> {
    if (this.deps.config.accountId) return undefined;
    let recorded: string | undefined;
    let usable = true;
    try {
      recorded = await this.deps.store.readPin();
    } catch {
      usable = false;
    }
    let me: AccountProfile;
    try {
      me = await this.deps.gateway.getMe();
    } catch (err) {
      // Telegram did not say whose session this is. An account that is already on
      // record is enough to go on. With none, there is no logout, whatever the
      // reason, because a logout is what makes room for the next sign-in.
      if (usable && recorded !== undefined) return undefined;
      const mapped = mapUnknownError(err);
      this.audit("account_record_failed", { reason: "account_not_asked", code: mapped.code });
      // An AUTH answer is not taken to mean the session is gone for good and the
      // logout harmless. The messaging gateway reports AUTH for any failure of a
      // connection's first request, a passing one included.
      if (mapped.code === "AUTH") return failure("AUTH", SESSION_UNKNOWN_NO_RECORD);
      return failure(mapped.code === "FLOOD_WAIT" ? "FLOOD_WAIT" : "TELEGRAM", ACCOUNT_NOT_ASKED, mapped.retryAfterSeconds);
    }
    if (usable && recorded === me.id) return undefined;
    if (usable && recorded !== undefined && source !== "environment") return undefined;
    try {
      await this.deps.store.writePin(me.id);
      return undefined;
    } catch {
      this.audit("account_record_failed", { account_id: me.id });
      return failure("CONFIG", PIN_NOT_RECORDED);
    }
  }

  private async withPin(view: LoginStatus): Promise<LoginStatus> {
    try {
      const pinned = await this.pinnedAccount();
      return pinned ? { ...view, pinned_account_id: pinned } : view;
    } catch (err) {
      const message = err instanceof TelegramToolError ? err.message : "The account record could not be read.";
      return { ...view, warnings: [...(view.warnings ?? []), message] };
    }
  }

  /** One line per event in the server log: what happened, never what was typed. */
  private audit(event: string, fields: LoginAuditEntry = {}): void {
    this.deps.audit?.({ event, ...fields });
  }

  private fail(err: unknown, step: string): ToolResult<never> {
    const mapped = err instanceof TelegramToolError ? err : mapUnknownError(err);
    this.audit("login_failed", { step, code: mapped.code });
    return failure(mapped.code, mapped.message, mapped.retryAfterSeconds);
  }
}

export interface AlreadySignedIn {
  status: "already_signed_in";
  account?: AccountProfile;
  next_step: string;
}

/**
 * What kind of error it was, for the log: a code such as EACCES, or the error's
 * class. Never its message, which for a file error holds the path.
 */
function errorKind(err: unknown): string {
  if (typeof err !== "object" || err === null) return "unknown";
  const code = "code" in err ? err.code : undefined;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  const name = "name" in err ? err.name : undefined;
  return typeof name === "string" && /^[A-Za-z]{1,40}$/.test(name) ? name : "unknown";
}

function ok<T>(data: T): ToolResult<T> {
  return { ok: true, data };
}
