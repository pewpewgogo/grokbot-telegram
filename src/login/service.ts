import { randomUUID } from "node:crypto";
import {
  MAX_LOGIN_CODE_ATTEMPTS,
  MAX_LOGIN_CODES_PER_HOUR,
  MAX_LOGIN_PASSWORD_ATTEMPTS,
  MAX_QR_LOGINS_PER_HOUR,
} from "../constants.js";
import { TelegramToolError } from "../errors.js";
import { mapUnknownError } from "../errors.js";
import { WindowCap } from "../rate-limit.js";
import { redactSecrets } from "../redact.js";
import type { AccountProfile } from "../domain.js";
import type { CodeDelivery, LoginClient, LoginConnector, QrExport, SendCodeOutcome } from "./client.js";
import {
  CODE_ATTEMPTS_USED,
  CODE_MISSING,
  DEVICE_LEFT,
  DEVICE_LOGGED_OUT,
  EMAIL_SETUP_MESSAGE,
  LAST_TRY_FAILED,
  LOGIN_FLOOD_CANCELLED,
  LOGIN_FLOOD_WAIT,
  NOTHING_TO_CONFIRM,
  NO_PROMPT_FOR_LOGIN,
  PASSWORD_ATTEMPTS_USED,
  PASSWORD_MISSING,
  PASSWORD_NEXT,
  PAYMENT_MESSAGE,
  QR_NEXT,
  SIGN_IN_DECLINED,
  SIGN_UP_MESSAGE,
  codeNext,
  codeRequestLimit,
  qrLoginLimit,
  triesLeft,
} from "./text.js";
import { telegramLoginUrl } from "./qr.js";

const PHONE_TTL_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** How long an authorized sign-in waits for the person's yes before it is logged out again. */
const CONFIRM_TTL_MS = 5 * 60 * 1000;
/** The shortest wait before a deadline is looked at again, so two clocks that disagree cannot make a busy loop. */
const RECHECK_FLOOR_MS = 25;
/**
 * The longest. A timer cannot wait more than about 24.8 days: asked for longer,
 * Node fires it after a millisecond. A QR login's deadline comes from Telegram's
 * clock, so on a machine whose own clock is weeks behind, the wait would be that
 * long, and the timer would fire and be set again without pause. An hour at a
 * time is always a wait the timer can keep.
 */
const RECHECK_CEILING_MS = 60 * 60 * 1000;

/**
 * What happens when Telegram has authorized a login, before it becomes this
 * machine's session.
 *
 * - "ask": the app can put a question to the person. The sign-in is held until
 *   they say yes.
 * - "proceed": the app cannot ask, and the owner said to go ahead without the question.
 * - "refuse": the app cannot ask, and nobody said that.
 */
export type Consent = "ask" | "proceed" | "refuse";

/**
 * Why an authorized sign-in was not kept: this machine refused it, the person
 * said no, nobody answered in time, or something else took its place (a new
 * login, a logout, the server closing).
 */
export type TurnedAway = "refused" | "declined" | "lapsed" | "replaced";

export interface CodeSent {
  status: "code_sent";
  delivery: CodeDelivery;
  length?: number;
  next_step: string;
}

export interface PasswordRequired {
  status: "password_required";
  next_step: string;
}

export interface SignedIn {
  status: "signed_in";
  account: AccountProfile;
}

/** Telegram accepted the login. It is not this machine's session until the person confirms it. */
export interface ConfirmRequired {
  status: "confirm_required";
  /**
   * Names this one held sign-in. The question carries it, and so does the
   * answer, so a yes can only keep the sign-in it was given for.
   */
  confirm_id: string;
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

export type QrWaitResult = PasswordRequired | SignedIn | ConfirmRequired | QrReady | QrPending | QrCancelled;
export type FinishResult = PasswordRequired | SignedIn | ConfirmRequired;

interface CodePhase {
  kind: "code";
  client: LoginClient;
  phone: string;
  phoneCodeHash: string;
  delivery: CodeDelivery;
  length?: number;
  /** Codes submitted so far. */
  attempts: number;
  deadline: number;
}

interface PasswordPhase {
  kind: "password";
  client: LoginClient;
  hint?: string;
  /** Passwords submitted so far. */
  attempts: number;
  deadline: number;
}

type Phase =
  | { kind: "idle" }
  | CodePhase
  | PasswordPhase
  | { kind: "qr"; client: LoginClient; token: Uint8Array; expires: number; deadline: number }
  // Authorized at Telegram and waiting for the person's yes. Until then it is not stored and not used.
  | { kind: "confirm"; id: string; client: LoginClient; account: AccountProfile; deadline: number };

export interface LoginServiceDeps {
  connect: LoginConnector;
  /**
   * Decides whether this machine may sign in as the account Telegram just
   * authorized. Throws to turn it down. It runs for every way a login can end:
   * a code, a password, a scanned QR code, and a number that was already authorized.
   */
  admit: (account: AccountProfile) => Promise<void>;
  onAuthorized: (session: string, account: AccountProfile) => Promise<void>;
  /**
   * Adds a new session string to the process-wide list that logs and errors are
   * scrubbed against. Telegram makes that string, so a caller cannot choose it.
   */
  rememberSession: (session: string) => void;
  /** The process-wide list. */
  secrets: () => readonly string[];
  /** Waits until the next call to Telegram may go out. The messaging calls are spaced the same way. */
  pace?: () => Promise<void>;
  /**
   * Told each time a sign-in Telegram had authorized is turned away, with why,
   * and whether Telegram confirmed that the device was logged out again.
   */
  onTurnedAway?: (entry: { reason: TurnedAway; logged_out: boolean }) => void;
  /**
   * Runs `run` after `delayMs` and returns a way to call it off. The default is
   * a timer that does not keep the process alive. A test passes its own, to
   * decide by hand when a timer fires.
   */
  schedule?: (run: () => void, delayMs: number) => () => void;
  now?: () => number;
}

export class LoginService {
  private phase: Phase = { kind: "idle" };
  private generation = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private cancelTimer: (() => void) | undefined;
  private readonly schedule: (run: () => void, delayMs: number) => () => void;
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
  /**
   * No login call goes to Telegram before this time. Telegram sets it, with a
   * flood wait. It belongs to the service, not to one login, so cancelling a
   * login, starting another, or logging out does not clear it.
   */
  private blockedUntil = 0;
  /** The same goes for the hourly caps on new logins. */
  private readonly codeRequests: WindowCap;
  private readonly qrLogins: WindowCap;

  constructor(private readonly deps: LoginServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.schedule = deps.schedule ?? afterDelay;
    this.codeRequests = new WindowCap(MAX_LOGIN_CODES_PER_HOUR, HOUR_MS, this.now);
    this.qrLogins = new WindowCap(MAX_QR_LOGINS_PER_HOUR, HOUR_MS, this.now);
  }

  pendingKind(): "none" | "code" | "password" | "qr" | "confirm" {
    switch (this.phase.kind) {
      case "idle":
        return "none";
      case "code":
        return "code";
      case "password":
        return "password";
      case "qr":
        return "qr";
      case "confirm":
        return "confirm";
      default: {
        const unexpected: never = this.phase;
        return unexpected;
      }
    }
  }

  /**
   * The reminder the account's owner set for the two-factor password. It goes
   * into the form that asks for the password and into no tool result: it is for
   * the person, and a result is read by the assistant.
   */
  passwordHint(): string | undefined {
    return this.phase.kind === "password" ? this.phase.hint : undefined;
  }

  /** The sign-in that is waiting for the person's yes, when there is one. */
  awaitingConfirmation(): ConfirmRequired | undefined {
    return this.phase.kind === "confirm" ? held(this.phase) : undefined;
  }

  async cancel(): Promise<void> {
    this.abortWait?.abort();
    await this.run(async () => {
      await this.discardPhase();
    });
  }

  /**
   * The person's answer to the question about one held sign-in, named by the id
   * the question carried. An answer about a sign-in that is no longer the one
   * held does nothing at all: it keeps nothing and it ends nothing. Without
   * this, a yes given to "sign in as A?" would keep whichever sign-in had taken
   * A's place while the question was on screen.
   */
  async confirm(id: string, accept: boolean): Promise<SignedIn> {
    return this.run(async () => {
      await this.expireIfNeeded();
      if (this.phase.kind !== "confirm" || this.phase.id !== id) throw new TelegramToolError("AUTH", NOTHING_TO_CONFIRM);
      const { client, account } = this.phase;
      if (!accept) {
        const loggedOut = await this.discardPhase("declined");
        throw new TelegramToolError("DECLINED", `${SIGN_IN_DECLINED} ${loggedOut ? DEVICE_LOGGED_OUT : DEVICE_LEFT}`);
      }
      // Checked again: the account on record is what counts at the moment the session is kept.
      await this.admitOrRevoke(client, account, "proceed");
      return this.adopt(client, account);
    });
  }

  async startPhone(phone: string, consent: Consent): Promise<CodeSent | SignedIn | ConfirmRequired> {
    return this.run(async () => {
      // Both checks come before anything is touched, so a refused start leaves a login that is under way alone.
      this.assertNotBlocked();
      const wait = this.codeRequests.waitSeconds();
      if (wait > 0) {
        throw new TelegramToolError("FLOOD_WAIT", codeRequestLimit(this.codeRequests.max), { retryAfterSeconds: wait });
      }
      await this.discardPhase();
      this.sent = [];
      const client = await this.deps.connect.connectFresh();
      let owned = true;
      try {
        this.hold(phone);
        // Counted when it goes out, whatever Telegram then answers.
        this.codeRequests.use();
        await this.pace();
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
          return await this.complete(client, sent.account, consent);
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

  async finish(input: { code?: string; password?: string }, consent: Consent): Promise<FinishResult> {
    return this.run(async () => {
      await this.expireIfNeeded();
      // With no login in progress nothing below runs, so a value passed in here
      // is neither sent anywhere nor kept.
      try {
        if (this.phase.kind !== "code" && this.phase.kind !== "password") {
          throw new TelegramToolError(
            "AUTH",
            "There is no login waiting for a code or password. Call login_start or login_qr_start first.",
          );
        }
        this.assertNotBlocked();
        if (this.phase.kind === "code") return await this.finishCode(input, consent);
        return await this.finishPassword(input.password, consent);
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

  async startQr(consent: Consent): Promise<QrReady | SignedIn | PasswordRequired | ConfirmRequired> {
    return this.run(async () => {
      this.assertNotBlocked();
      const wait = this.qrLogins.waitSeconds();
      if (wait > 0) {
        throw new TelegramToolError("FLOOD_WAIT", qrLoginLimit(this.qrLogins.max), { retryAfterSeconds: wait });
      }
      await this.discardPhase();
      this.sent = [];
      const client = await this.deps.connect.connectFresh();
      let owned = true;
      try {
        this.qrLogins.use();
        await this.pace();
        const exported = await client.exportQr();
        const view = await this.acceptQr(client, exported, "qr_ready", consent);
        owned = false;
        return view;
      } catch (err) {
        if (owned) await client.abandon().catch(() => undefined);
        throw err;
      }
    });
  }

  async waitQr(timeoutSeconds: number, consent: Consent): Promise<QrWaitResult> {
    const generation = this.generation;
    const deadline = this.now() + timeoutSeconds * 1000;
    while (this.now() < deadline) {
      const snap = await this.run(async () => {
        await this.expireIfNeeded();
        // Another wait on the same code got there first and the sign-in is held
        // for the question. This wait reports the same held sign-in, not a
        // cancellation: acting on "cancelled" would start a new login and end it.
        if (this.generation === generation && this.phase.kind === "confirm") return held(this.phase);
        if (this.generation !== generation || this.phase.kind !== "qr") return undefined;
        return { client: this.phase.client, expires: this.phase.expires };
      });
      if (!snap) return cancelled();
      if ("status" in snap) return snap;
      const expiresMs = snap.expires * 1000;
      const waitMs = Math.max(0, Math.min(deadline, expiresMs) - this.now());
      const signal = await this.waitSignal(snap.client, waitMs);
      if (signal === "aborted" || this.generation !== generation) return cancelled();
      const expired = this.now() >= expiresMs;
      if (signal !== "update" && !expired) return this.pendingView();
      const refreshed = await this.run(() => this.refreshQr(generation, consent));
      if (refreshed.status !== "continue") return refreshed;
    }
    return this.pendingView();
  }

  private async finishCode(input: { code?: string; password?: string }, consent: Consent): Promise<FinishResult> {
    if (this.phase.kind !== "code") {
      throw new TelegramToolError("AUTH", "There is no login code in progress.");
    }
    if (!input.code) throw new TelegramToolError("INVALID_INPUT", CODE_MISSING);
    const phase = this.phase;
    const code = input.code;
    this.hold(code);
    const signed = await this.attempt(phase, MAX_LOGIN_CODE_ATTEMPTS, CODE_ATTEMPTS_USED, () =>
      phase.client.signIn(phase.phone, phase.phoneCodeHash, code),
    );
    if (signed.kind === "sign_up_required") {
      await this.discardPhase();
      throw new TelegramToolError("AUTH", SIGN_UP_MESSAGE);
    }
    if (signed.kind === "password_required") {
      // Enter this phase before checking a password that arrived with the code.
      // A rejected password can then be retried on its own, without the code.
      const next: PasswordPhase = {
        kind: "password",
        client: phase.client,
        ...(signed.hint ? { hint: signed.hint } : {}),
        attempts: 0,
        deadline: this.now() + PHONE_TTL_MS,
      };
      this.phase = next;
      this.armExpire();
      if (!input.password) return passwordRequired();
      const password = input.password;
      this.hold(password);
      const account = await this.attempt(next, MAX_LOGIN_PASSWORD_ATTEMPTS, PASSWORD_ATTEMPTS_USED, () =>
        next.client.checkPassword(password),
      );
      return this.complete(next.client, account, consent);
    }
    return this.complete(phase.client, signed.account, consent);
  }

  private async finishPassword(password: string | undefined, consent: Consent): Promise<SignedIn | ConfirmRequired> {
    if (this.phase.kind !== "password") {
      throw new TelegramToolError("AUTH", "Telegram is not asking for a password.");
    }
    if (!password) throw new TelegramToolError("INVALID_INPUT", PASSWORD_MISSING);
    const phase = this.phase;
    this.hold(password);
    const account = await this.attempt(phase, MAX_LOGIN_PASSWORD_ATTEMPTS, PASSWORD_ATTEMPTS_USED, () =>
      phase.client.checkPassword(password),
    );
    return this.complete(phase.client, account, consent);
  }

  /**
   * Sends one code or one password. The try is counted before it goes out. A
   * flood wait gives it back, because Telegram declined to look at the value,
   * and `run` then holds every login call until the wait has passed. Any other
   * failure uses the try up, whatever the reason, and the last try a login
   * allows ends the login. Without this the server passes on as many guesses as
   * it is handed.
   */
  private async attempt<T>(phase: CodePhase | PasswordPhase, max: number, usedUp: string, send: () => Promise<T>): Promise<T> {
    phase.attempts += 1;
    try {
      await this.pace();
      return await send();
    } catch (err) {
      const mapped = mapUnknownError(err);
      if (!(err instanceof TelegramToolError) && mapped.code === "FLOOD_WAIT") {
        phase.attempts -= 1;
        throw err;
      }
      const name = rpcName(err);
      // finish() ends the login for an expired code, with its own message.
      if (name === "PHONE_CODE_EXPIRED" || name === "PHONE_CODE_HASH_EMPTY") throw err;
      const rejected = name === "PHONE_CODE_INVALID" || name === "PHONE_CODE_EMPTY" || name === "PASSWORD_HASH_INVALID";
      const left = max - phase.attempts;
      if (left > 0) {
        if (!rejected) throw err;
        throw new TelegramToolError(mapped.code, `${mapped.message} ${triesLeft(left)}`, { cause: err });
      }
      // Scrubbed first: ending the login empties the list the scrub needs.
      const scrubbed = this.scrub(err);
      await this.discardPhase();
      throw new TelegramToolError(rejected ? "AUTH" : scrubbed.code, rejected ? usedUp : `${scrubbed.message} ${LAST_TRY_FAILED}`, {
        cause: err,
      });
    }
  }

  private async acceptQr(
    client: LoginClient,
    exported: QrExport,
    status: "qr_ready" | "qr_refreshed",
    consent: Consent,
  ): Promise<QrReady | SignedIn | PasswordRequired | ConfirmRequired> {
    if (exported.kind === "signed_in") return this.complete(client, exported.account, consent);
    if (exported.kind === "password_required") {
      this.phase = {
        kind: "password",
        client,
        ...(exported.hint ? { hint: exported.hint } : {}),
        attempts: 0,
        deadline: this.now() + PHONE_TTL_MS,
      };
      this.armExpire();
      return passwordRequired();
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

  private async refreshQr(generation: number, consent: Consent): Promise<QrWaitResult | { status: "continue" }> {
    if (this.generation === generation && this.phase.kind === "confirm") return held(this.phase);
    if (this.generation !== generation || this.phase.kind !== "qr") return cancelled();
    const phase = this.phase;
    this.assertNotBlocked();
    await this.pace();
    const exported = await phase.client.exportQr();
    if (exported.kind === "token" && Buffer.from(phase.token).equals(Buffer.from(exported.token))) {
      this.phase = { ...phase, expires: exported.expires, deadline: exported.expires * 1000 + 30_000 };
      this.armExpire();
      return { status: "continue" };
    }
    return this.acceptQr(phase.client, exported, "qr_refreshed", consent);
  }

  /**
   * The one place a login turns into this machine's session. Every path through
   * the service ends here, so this is where the account is checked and where
   * the person is asked.
   */
  private async complete(client: LoginClient, account: AccountProfile, consent: Consent): Promise<SignedIn | ConfirmRequired> {
    await this.admitOrRevoke(client, account, consent);
    if (consent !== "ask") return this.adopt(client, account);
    // Held, not kept. Nothing is stored and the messaging connection does not use
    // it until the person says yes. If they say no, or say nothing for a few
    // minutes, or anything else ends this login, the device is logged out again.
    const phase = { kind: "confirm" as const, id: randomUUID(), client, account, deadline: this.now() + CONFIRM_TTL_MS };
    this.phase = phase;
    this.armExpire();
    return held(phase);
  }

  /** Lets the account through, or logs the just-authorized connection out at Telegram and throws. */
  private async admitOrRevoke(client: LoginClient, account: AccountProfile, consent: Consent): Promise<void> {
    try {
      await this.deps.admit(account);
      // Anything but a plain yes-or-ask is a refusal, so a caller that passes nothing cannot keep a sign-in.
      if (consent !== "ask" && consent !== "proceed") throw new TelegramToolError("FORBIDDEN", NO_PROMPT_FOR_LOGIN);
    } catch (err) {
      // Telegram has authorized this connection. It is logged out again, not just
      // dropped, so the account is not left with a device that nobody holds. If
      // that does not work, the message says so and the person can remove it.
      this.phase = { kind: "idle" };
      this.generation += 1;
      this.clearExpire();
      const loggedOut = await this.turnAway(client, "refused");
      const mapped = this.scrub(err);
      throw new TelegramToolError(mapped.code, `${mapped.message} ${loggedOut ? DEVICE_LOGGED_OUT : DEVICE_LEFT}`, { cause: err });
    }
  }

  /** Logs an authorized connection out at Telegram, and reports whether Telegram confirmed it. */
  private async turnAway(client: LoginClient, reason: TurnedAway): Promise<boolean> {
    const loggedOut = (await client.revoke().catch(() => false)) === true;
    this.deps.onTurnedAway?.({ reason, logged_out: loggedOut });
    return loggedOut;
  }

  private async adopt(client: LoginClient, account: AccountProfile): Promise<SignedIn> {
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
    await this.deps.onAuthorized(session, account);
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
      attempts: 0,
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
    await this.discardPhase("lapsed");
  }

  /**
   * Ends whatever login is under way. When that was a sign-in waiting for a yes,
   * resolves with whether Telegram confirmed its logout, and undefined otherwise.
   */
  private async discardPhase(reason: TurnedAway = "replaced"): Promise<boolean | undefined> {
    const phase = this.phase;
    this.phase = { kind: "idle" };
    this.generation += 1;
    this.clearExpire();
    this.abortWait?.abort();
    if (phase.kind === "idle") return undefined;
    // A sign-in that was waiting for a yes is already authorized at Telegram, so it
    // is logged out there. Everything that ends a login comes through here: a no,
    // the timer, a new login, a logout, and the process closing.
    if (phase.kind === "confirm") return this.turnAway(phase.client, reason);
    await phase.client.abandon().catch(() => undefined);
    return undefined;
  }

  private armExpire(): void {
    this.clearExpire();
    if (this.phase.kind === "idle") return;
    const generation = this.generation;
    const delay = Math.min(RECHECK_CEILING_MS, Math.max(RECHECK_FLOOR_MS, this.phase.deadline - this.now()));
    this.cancelTimer = this.schedule(() => {
      void this.run(async () => {
        if (this.generation !== generation) return;
        await this.expireIfNeeded();
        // The timer runs on the event loop's clock and the deadline is read from
        // the wall clock, so the timer can fire a moment early and find nothing
        // to do. A login that is still here is watched again. Otherwise a held
        // sign-in would stay authorized until the next login call came along.
        if (this.generation === generation && this.phase.kind !== "idle") this.armExpire();
      }).catch(() => undefined);
    }, delay);
  }

  private clearExpire(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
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
        throw await this.afterFloodWait(err, this.scrub(err));
      } finally {
        if (this.phase.kind === "idle") this.sent = [];
      }
    });
  }

  /**
   * A flood wait from Telegram holds every login call until it has passed, not
   * only the call that met it. A login that would close before the wait is over
   * is ended, since it could not be finished anyway. An error this server made
   * itself, such as its own hourly cap, is not a flood wait from Telegram.
   */
  private async afterFloodWait(err: unknown, scrubbed: TelegramToolError): Promise<TelegramToolError> {
    if (err instanceof TelegramToolError) return scrubbed;
    if (scrubbed.code !== "FLOOD_WAIT" || scrubbed.retryAfterSeconds === undefined) return scrubbed;
    this.blockedUntil = Math.max(this.blockedUntil, this.now() + scrubbed.retryAfterSeconds * 1000);
    if (this.phase.kind === "idle" || this.phase.deadline > this.blockedUntil) return scrubbed;
    await this.discardPhase();
    return new TelegramToolError("FLOOD_WAIT", LOGIN_FLOOD_CANCELLED, {
      retryAfterSeconds: scrubbed.retryAfterSeconds,
      cause: err,
    });
  }

  /** Seconds left of a flood wait from Telegram. Zero when login calls may go out. */
  waitSeconds(): number {
    return Math.max(0, Math.ceil((this.blockedUntil - this.now()) / 1000));
  }

  private assertNotBlocked(): void {
    const left = this.waitSeconds();
    if (left > 0) throw new TelegramToolError("FLOOD_WAIT", LOGIN_FLOOD_WAIT, { retryAfterSeconds: left });
  }

  private pace(): Promise<void> {
    return this.deps.pace?.() ?? Promise.resolve();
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

function afterDelay(run: () => void, delayMs: number): () => void {
  const timer = setTimeout(run, delayMs);
  // A login that is waiting must not keep the process from exiting.
  timer.unref?.();
  return () => clearTimeout(timer);
}

function held(phase: { id: string; account: AccountProfile }): ConfirmRequired {
  return { status: "confirm_required", confirm_id: phase.id, account: phase.account };
}

function passwordRequired(): PasswordRequired {
  return { status: "password_required", next_step: PASSWORD_NEXT };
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
