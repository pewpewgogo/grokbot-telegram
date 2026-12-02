import { TelegramToolError } from "../errors.js";
import { mapUnknownError } from "../errors.js";
import { redactSecrets } from "../redact.js";
import type { AccountProfile } from "../domain.js";
import type { CodeDelivery, LoginClient, LoginConnector, QrExport, SendCodeOutcome } from "./client.js";
import { EMAIL_SETUP_MESSAGE, PASSWORD_NEXT, PAYMENT_MESSAGE, QR_NEXT, SIGN_UP_MESSAGE, codeNext } from "./text.js";
import { telegramLoginUrl } from "./qr.js";

const PHONE_TTL_MS = 10 * 60 * 1000;

export interface CodeSent {
  status: "code_sent";
  delivery: CodeDelivery;
  length?: number;
  next_step: string;
}

export interface PasswordRequired {
  status: "password_required";
  hint?: string;
  next_step: string;
}

export interface SignedIn {
  status: "signed_in";
  account: AccountProfile;
}

export interface QrReady {
  status: "qr_ready" | "qr_refreshed";
  login_url: string;
  expires_in_seconds: number;
  next_step: string;
}

export interface QrPending {
  status: "pending";
  expires_in_seconds: number;
  next_step: string;
}

export interface QrCancelled {
  status: "cancelled";
  next_step: string;
}

export type QrWaitResult = PasswordRequired | SignedIn | QrReady | QrPending | QrCancelled;
export type FinishResult = PasswordRequired | SignedIn;

type Phase =
  | { kind: "idle" }
  | {
      kind: "code";
      client: LoginClient;
      phone: string;
      phoneCodeHash: string;
      delivery: CodeDelivery;
      length?: number;
      deadline: number;
    }
  | { kind: "password"; client: LoginClient; hint?: string; deadline: number }
  | { kind: "qr"; client: LoginClient; token: Uint8Array; expires: number; deadline: number };

export interface LoginServiceDeps {
  connect: LoginConnector;
  onAuthorized: (session: string) => Promise<void>;
  /**
   * Adds a new session string to the process-wide list that logs and errors are
   * scrubbed against. Telegram makes that string, so a caller cannot choose it.
   */
  rememberSession: (session: string) => void;
  /** The process-wide list. */
  secrets: () => readonly string[];
  now?: () => number;
}

export class LoginService {
  private phase: Phase = { kind: "idle" };
  private generation = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private abortWait: AbortController | undefined;
  private readonly now: () => number;
  /**
   * What this login has sent to Telegram and what Telegram answered with: the
   * phone number, each code and password, the code hash, the QR token. Errors
   * from the login are scrubbed against it. It belongs to the login and is
   * emptied when the login ends. Nothing a caller passes in reaches the
   * process-wide list, where it would also scrub the audit log, and nothing is
   * kept once it is no longer needed.
   */
  private sent: string[] = [];

  constructor(private readonly deps: LoginServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  pendingKind(): "none" | "code" | "password" | "qr" {
    switch (this.phase.kind) {
      case "idle":
        return "none";
      case "code":
        return "code";
      case "password":
        return "password";
      case "qr":
        return "qr";
      default: {
        const unexpected: never = this.phase;
        return unexpected;
      }
    }
  }

  async cancel(): Promise<void> {
    this.abortWait?.abort();
    await this.run(() => this.discardPhase());
  }

  async startPhone(phone: string): Promise<CodeSent | SignedIn> {
    return this.run(async () => {
      await this.discardPhase();
      this.sent = [];
      const client = await this.deps.connect.connectFresh();
      let owned = true;
      try {
        this.hold(phone);
        const sent = await client.sendCode(phone);
        if (sent.kind === "email_setup_required") {
          owned = false;
          await client.abandon();
          throw new TelegramToolError("AUTH", EMAIL_SETUP_MESSAGE);
        }
        if (sent.kind === "payment_required") {
          owned = false;
          await client.abandon();
          throw new TelegramToolError("AUTH", PAYMENT_MESSAGE);
        }
        if (sent.kind === "already_authorized") {
          owned = false;
          return await this.complete(client, sent.account);
        }
        this.keepCode(client, phone, sent);
        owned = false;
        return codeSent(sent);
      } catch (err) {
        if (owned) await client.abandon().catch(() => undefined);
        throw err;
      }
    });
  }

  async finish(input: { code?: string; password?: string }): Promise<FinishResult> {
    return this.run(async () => {
      await this.expireIfNeeded();
      // With no login in progress nothing below runs, so a value passed in here
      // is neither sent anywhere nor kept.
      try {
        if (this.phase.kind === "code") return await this.finishCode(input);
        if (this.phase.kind === "password") return await this.finishPassword(input.password);
        throw new TelegramToolError(
          "AUTH",
          "There is no login waiting for a code or password. Call login_start or login_qr_start first.",
        );
      } catch (err) {
        const name = rpcName(err);
        if (name !== "PHONE_CODE_EXPIRED" && name !== "PHONE_CODE_HASH_EMPTY") throw err;
        // Scrubbed first: ending the login empties the list the scrub needs.
        const scrubbed = this.scrub(err);
        await this.discardPhase();
        throw scrubbed;
      }
    });
  }

  async startQr(): Promise<QrReady | SignedIn | PasswordRequired> {
    return this.run(async () => {
      await this.discardPhase();
      this.sent = [];
      const client = await this.deps.connect.connectFresh();
      let owned = true;
      try {
        const exported = await client.exportQr();
        const view = await this.acceptQr(client, exported, "qr_ready");
        owned = false;
        return view;
      } catch (err) {
        if (owned) await client.abandon().catch(() => undefined);
        throw err;
      }
    });
  }

  async waitQr(timeoutSeconds: number): Promise<QrWaitResult> {
    const generation = this.generation;
    const deadline = this.now() + timeoutSeconds * 1000;
    while (this.now() < deadline) {
      const snap = await this.run(async () => {
        await this.expireIfNeeded();
        if (this.generation !== generation || this.phase.kind !== "qr") return undefined;
        return { client: this.phase.client, expires: this.phase.expires };
      });
      if (!snap) return cancelled();
      const expiresMs = snap.expires * 1000;
      const waitMs = Math.max(0, Math.min(deadline, expiresMs) - this.now());
      const signal = await this.waitSignal(snap.client, waitMs);
      if (signal === "aborted" || this.generation !== generation) return cancelled();
      const expired = this.now() >= expiresMs;
      if (signal !== "update" && !expired) return this.pendingView();
      const refreshed = await this.run(() => this.refreshQr(generation));
      if (refreshed.status !== "continue") return refreshed;
    }
    return this.pendingView();
  }

  private async finishCode(input: { code?: string; password?: string }): Promise<FinishResult> {
    if (this.phase.kind !== "code") {
      throw new TelegramToolError("AUTH", "There is no login code in progress.");
    }
    if (!input.code) {
      throw new TelegramToolError(
        "INVALID_INPUT",
        "Telegram is waiting for the login code. Collect it with a secure form and pass it as code. Do not include it in the chat.",
      );
    }
    const phase = this.phase;
    this.hold(input.code);
    const signed = await phase.client.signIn(phase.phone, phase.phoneCodeHash, input.code);
    if (signed.kind === "sign_up_required") {
      await this.discardPhase();
      throw new TelegramToolError("AUTH", SIGN_UP_MESSAGE);
    }
    if (signed.kind === "password_required") {
      // Enter this phase before checking a password that arrived with the code.
      // A rejected password can then be retried on its own, without the code.
      this.phase = {
        kind: "password",
        client: phase.client,
        ...(signed.hint ? { hint: signed.hint } : {}),
        deadline: this.now() + PHONE_TTL_MS,
      };
      this.armExpire();
      if (!input.password) return passwordRequired(signed.hint);
      this.hold(input.password);
      const account = await phase.client.checkPassword(input.password);
      return this.complete(phase.client, account);
    }
    return this.complete(phase.client, signed.account);
  }

  private async finishPassword(password: string | undefined): Promise<SignedIn> {
    if (this.phase.kind !== "password") {
      throw new TelegramToolError("AUTH", "Telegram is not asking for a password.");
    }
    if (!password) {
      throw new TelegramToolError("INVALID_INPUT", PASSWORD_NEXT);
    }
    const client = this.phase.client;
    this.hold(password);
    const account = await client.checkPassword(password);
    return this.complete(client, account);
  }

  private async acceptQr(
    client: LoginClient,
    exported: QrExport,
    status: "qr_ready" | "qr_refreshed",
  ): Promise<QrReady | SignedIn | PasswordRequired> {
    if (exported.kind === "signed_in") return this.complete(client, exported.account);
    if (exported.kind === "password_required") {
      this.phase = {
        kind: "password",
        client,
        ...(exported.hint ? { hint: exported.hint } : {}),
        deadline: this.now() + PHONE_TTL_MS,
      };
      this.armExpire();
      return passwordRequired(exported.hint);
    }
    this.hold(Buffer.from(exported.token).toString("base64url"));
    this.phase = {
      kind: "qr",
      client,
      token: exported.token,
      expires: exported.expires,
      deadline: exported.expires * 1000 + 30_000,
    };
    this.armExpire();
    return qrReady(status, exported.token, this.expiresIn(exported.expires));
  }

  private async refreshQr(generation: number): Promise<QrWaitResult | { status: "continue" }> {
    if (this.generation !== generation || this.phase.kind !== "qr") return cancelled();
    const phase = this.phase;
    const exported = await phase.client.exportQr();
    if (exported.kind === "token" && Buffer.from(phase.token).equals(Buffer.from(exported.token))) {
      this.phase = { ...phase, expires: exported.expires, deadline: exported.expires * 1000 + 30_000 };
      this.armExpire();
      return { status: "continue" };
    }
    return this.acceptQr(phase.client, exported, "qr_refreshed");
  }

  private async complete(client: LoginClient, account: AccountProfile): Promise<SignedIn> {
    const session = client.saveSession();
    this.deps.rememberSession(session);
    this.phase = { kind: "idle" };
    this.generation += 1;
    this.clearExpire();
    try {
      await client.disconnect();
    } catch (err) {
      await client.disconnect().catch(() => undefined);
      throw err;
    }
    await this.deps.onAuthorized(session);
    return { status: "signed_in", account };
  }

  private keepCode(client: LoginClient, phone: string, sent: Extract<SendCodeOutcome, { kind: "code" }>): void {
    this.hold(phone);
    this.hold(sent.phoneCodeHash);
    this.phase = {
      kind: "code",
      client,
      phone,
      phoneCodeHash: sent.phoneCodeHash,
      delivery: sent.delivery,
      ...(sent.length !== undefined ? { length: sent.length } : {}),
      deadline: this.now() + PHONE_TTL_MS,
    };
    this.armExpire();
  }

  private async waitSignal(client: LoginClient, waitMs: number): Promise<"update" | "timeout" | "aborted"> {
    if (waitMs <= 0) return "timeout";
    const abort = new AbortController();
    this.abortWait = abort;
    try {
      return await client.waitForQrSignal(waitMs, abort.signal);
    } finally {
      if (this.abortWait === abort) this.abortWait = undefined;
    }
  }

  private pendingView(): QrPending {
    const expires = this.phase.kind === "qr" ? this.expiresIn(this.phase.expires) : 0;
    return {
      status: "pending",
      expires_in_seconds: expires,
      next_step: "The QR code has not been scanned yet. Call login_qr_wait again. If it expires, call login_qr_start.",
    };
  }

  private expiresIn(expires: number): number {
    return Math.max(0, expires - Math.floor(this.now() / 1000));
  }

  private async expireIfNeeded(): Promise<void> {
    if (this.phase.kind === "idle") return;
    if (this.now() < this.phase.deadline) return;
    await this.discardPhase();
  }

  private async discardPhase(): Promise<void> {
    const phase = this.phase;
    this.phase = { kind: "idle" };
    this.generation += 1;
    this.clearExpire();
    this.abortWait?.abort();
    if (phase.kind === "idle") return;
    await phase.client.abandon().catch(() => undefined);
  }

  private armExpire(): void {
    this.clearExpire();
    if (this.phase.kind === "idle") return;
    const generation = this.generation;
    const delay = Math.max(0, this.phase.deadline - this.now());
    const timer = setTimeout(() => {
      void this.run(async () => {
        if (this.generation !== generation) return;
        await this.expireIfNeeded();
      }).catch(() => undefined);
    }, delay);
    timer.unref?.();
    this.timer = timer;
  }

  private clearExpire(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Every entry point runs through here: one call at a time, its error scrubbed
   * against what the login sent, and that list emptied once no login is left.
   */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      try {
        return await fn();
      } catch (err) {
        throw this.scrub(err);
      } finally {
        if (this.phase.kind === "idle") this.sent = [];
      }
    });
  }

  /** Records a value that is about to go to Telegram, or that came back, for the scrub. */
  private hold(value: string | undefined): void {
    const trimmed = value?.trim() ?? "";
    if (trimmed.length < 4 || this.sent.includes(trimmed)) return;
    this.sent.push(trimmed);
  }

  private scrub(err: unknown): TelegramToolError {
    const mapped = mapUnknownError(err);
    return new TelegramToolError(mapped.code, redactSecrets(mapped.message, [...this.deps.secrets(), ...this.sent], 4), {
      ...(mapped.retryAfterSeconds !== undefined ? { retryAfterSeconds: mapped.retryAfterSeconds } : {}),
      cause: err,
    });
  }
}

function codeSent(sent: Extract<SendCodeOutcome, { kind: "code" }>): CodeSent {
  return {
    status: "code_sent",
    delivery: sent.delivery,
    ...(sent.length !== undefined ? { length: sent.length } : {}),
    next_step: codeNext(sent.delivery),
  };
}

function passwordRequired(hint: string | undefined): PasswordRequired {
  return {
    status: "password_required",
    ...(hint ? { hint } : {}),
    next_step: PASSWORD_NEXT,
  };
}

function qrReady(status: "qr_ready" | "qr_refreshed", token: Uint8Array, expiresIn: number): QrReady {
  return {
    status,
    login_url: telegramLoginUrl(token),
    expires_in_seconds: expiresIn,
    next_step: QR_NEXT,
  };
}

function cancelled(): QrCancelled {
  return {
    status: "cancelled",
    next_step: "That login was cancelled. Call login_qr_start or login_start to begin again.",
  };
}

function rpcName(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("errorMessage" in err)) return undefined;
  const raw = err.errorMessage;
  if (typeof raw !== "string") return undefined;
  return raw.replace(/_\d+$/, "");
}
