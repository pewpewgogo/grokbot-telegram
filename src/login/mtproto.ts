import { Api, TelegramClient, events, password } from "teleproto";
import type { AccountProfile } from "../domain.js";
import { TelegramToolError } from "../errors.js";
import { log } from "../logger.js";
import { openMtprotoClient, type MtprotoTransportName } from "../mtproto/client.js";
import type { CodeDelivery, LoginClient, LoginConnector, QrExport, SendCodeOutcome, SignInOutcome } from "./client.js";

export interface MtprotoLoginDeps {
  credentials: () => { apiId: number; apiHash: string } | undefined;
  mtproto: MtprotoTransportName;
  secrets: () => readonly string[];
}

export function createMtprotoLogin(deps: MtprotoLoginDeps): LoginConnector {
  return {
    connectFresh: async () => {
      const credentials = deps.credentials();
      if (!credentials) {
        throw new TelegramToolError(
          "CONFIG",
          "Telegram api_id and api_hash are not configured. Call login_status and follow the setup steps.",
        );
      }
      const opened = await openMtprotoClient(
        { ...credentials, stringSession: "", mtproto: deps.mtproto },
        async (client) => {
          await client.connect();
          return client;
        },
        (message) => log("info", message, { mtproto: "websocket" }, deps.secrets()),
      );
      return new MtprotoLoginClient(opened.client, credentials);
    },
  };
}

class MtprotoLoginClient implements LoginClient {
  private phone: string | undefined;
  private phoneCodeHash: string | undefined;

  constructor(
    private readonly client: TelegramClient,
    private readonly credentials: { apiId: number; apiHash: string },
  ) {}

  async sendCode(phone: string): Promise<SendCodeOutcome> {
    this.phone = phone;
    const sent = await this.client.invoke(
      new Api.auth.SendCode({
        phoneNumber: phone,
        apiId: this.credentials.apiId,
        apiHash: this.credentials.apiHash,
        settings: new Api.CodeSettings({}),
      }),
    );
    if (sent instanceof Api.auth.SentCodeSuccess) {
      return { kind: "already_authorized", account: accountFromAuthorization(sent.authorization) };
    }
    if (sent instanceof Api.auth.SentCodePaymentRequired) return { kind: "payment_required" };
    if (!(sent instanceof Api.auth.SentCode)) {
      throw new TelegramToolError("TELEGRAM", "Telegram returned an unexpected login-code response.");
    }
    this.phoneCodeHash = sent.phoneCodeHash;
    if (sent.type instanceof Api.auth.SentCodeTypeSetUpEmailRequired) return { kind: "email_setup_required" };
    return {
      kind: "code",
      phoneCodeHash: sent.phoneCodeHash,
      ...deliveryOf(sent.type),
    };
  }

  async signIn(phone: string, phoneCodeHash: string, code: string): Promise<SignInOutcome> {
    try {
      const result = await this.client.invoke(
        new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: code }),
      );
      if (result instanceof Api.auth.AuthorizationSignUpRequired) return { kind: "sign_up_required" };
      if (result instanceof Api.auth.Authorization) return { kind: "signed_in", account: profileFromUser(result.user) };
      throw new TelegramToolError("TELEGRAM", "Telegram returned an unexpected sign-in response.");
    } catch (err) {
      if (rpcName(err) !== "SESSION_PASSWORD_NEEDED") throw err;
      return { kind: "password_required", ...(await this.readHint()) };
    }
  }

  async checkPassword(userPassword: string): Promise<AccountProfile> {
    const info = await this.client.invoke(new Api.account.GetPassword());
    const check = await password.computeCheck(info, userPassword);
    const result = await this.client.invoke(new Api.auth.CheckPassword({ password: check }));
    if (!(result instanceof Api.auth.Authorization)) {
      throw new TelegramToolError("TELEGRAM", "Telegram did not accept the two-factor password.");
    }
    return profileFromUser(result.user);
  }

  async exportQr(): Promise<QrExport> {
    try {
      const result = await this.client.invoke(
        new Api.auth.ExportLoginToken({
          apiId: this.credentials.apiId,
          apiHash: this.credentials.apiHash,
          exceptIds: [],
        }),
      );
      return await this.mapQr(result);
    } catch (err) {
      if (rpcName(err) !== "SESSION_PASSWORD_NEEDED") throw err;
      return { kind: "password_required", ...(await this.readHint()) };
    }
  }

  waitForQrSignal(timeoutMs: number, abort: AbortSignal): Promise<"update" | "timeout" | "aborted"> {
    if (abort.aborted) return Promise.resolve("aborted");
    return new Promise((resolve) => {
      const raw = new events.Raw({ types: [Api.UpdateLoginToken] });
      let settled = false;
      const finish = (kind: "update" | "timeout" | "aborted"): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abort.removeEventListener("abort", onAbort);
        this.client.removeEventHandler(onUpdate, raw);
        resolve(kind);
      };
      const onUpdate = (update: object): void => {
        if (update instanceof Api.UpdateLoginToken) finish("update");
      };
      const onAbort = (): void => finish("aborted");
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      timer.unref?.();
      abort.addEventListener("abort", onAbort, { once: true });
      this.client.addEventHandler(onUpdate, raw);
    });
  }

  saveSession(): string {
    const saved = this.client.session.save();
    if (typeof saved !== "string" || saved.trim().length < 10) {
      throw new TelegramToolError("TELEGRAM", "Telegram did not return a session. Nothing was stored.");
    }
    return saved.trim();
  }

  async abandon(): Promise<void> {
    if (this.phone && this.phoneCodeHash) {
      await this.client
        .invoke(new Api.auth.CancelCode({ phoneNumber: this.phone, phoneCodeHash: this.phoneCodeHash }))
        .catch(() => undefined);
    }
    await this.disconnect();
  }

  async revoke(): Promise<boolean> {
    let confirmed = false;
    try {
      await this.client.invoke(new Api.auth.LogOut());
      confirmed = true;
    } catch {
      confirmed = false;
    }
    await this.disconnect();
    return confirmed;
  }

  async disconnect(): Promise<void> {
    await this.client.disconnect().catch(() => undefined);
  }

  private async mapQr(result: Api.auth.TypeLoginToken): Promise<QrExport> {
    if (result instanceof Api.auth.LoginTokenMigrateTo) {
      await this.client._switchDC(result.dcId);
      const imported = await this.client.invoke(new Api.auth.ImportLoginToken({ token: result.token }));
      if (imported instanceof Api.auth.LoginTokenMigrateTo) {
        throw new TelegramToolError("TELEGRAM", "Telegram asked to move the QR login twice. Start the QR code again.");
      }
      return this.mapQr(imported);
    }
    if (result instanceof Api.auth.LoginToken) {
      return { kind: "token", token: Buffer.from(result.token), expires: result.expires };
    }
    if (result instanceof Api.auth.LoginTokenSuccess && result.authorization instanceof Api.auth.Authorization) {
      return { kind: "signed_in", account: profileFromUser(result.authorization.user) };
    }
    throw new TelegramToolError("TELEGRAM", "Telegram returned an unexpected QR login response.");
  }

  private async readHint(): Promise<{ hint: string } | undefined> {
    try {
      const info = await this.client.invoke(new Api.account.GetPassword());
      const hint = typeof info.hint === "string" ? info.hint.trim() : "";
      return hint ? { hint } : undefined;
    } catch {
      return undefined;
    }
  }
}

function accountFromAuthorization(authorization: Api.auth.TypeAuthorization): AccountProfile {
  if (!(authorization instanceof Api.auth.Authorization)) {
    throw new TelegramToolError("TELEGRAM", "Telegram confirmed the login without an account.");
  }
  return profileFromUser(authorization.user);
}

function profileFromUser(user: Api.TypeUser): AccountProfile {
  if (!(user instanceof Api.User)) {
    throw new TelegramToolError("TELEGRAM", "Telegram did not return the signed-in account.");
  }
  return {
    id: String(user.id),
    ...(user.firstName ? { first_name: user.firstName } : {}),
    ...(user.lastName ? { last_name: user.lastName } : {}),
    ...(user.username ? { username: user.username } : {}),
    bot: Boolean(user.bot),
    premium: Boolean(user.premium),
  };
}

function deliveryOf(type: Api.auth.TypeSentCodeType): { delivery: CodeDelivery; length?: number } {
  if (type instanceof Api.auth.SentCodeTypeApp) return { delivery: "app", length: type.length };
  if (type instanceof Api.auth.SentCodeTypeSms || type instanceof Api.auth.SentCodeTypeFirebaseSms) {
    return { delivery: "sms", length: type.length };
  }
  if (type instanceof Api.auth.SentCodeTypeCall) return { delivery: "call", length: type.length };
  if (type instanceof Api.auth.SentCodeTypeFlashCall) return { delivery: "flash_call" };
  if (type instanceof Api.auth.SentCodeTypeMissedCall) return { delivery: "missed_call", length: type.length };
  if (type instanceof Api.auth.SentCodeTypeEmailCode) return { delivery: "email", length: type.length };
  if (type instanceof Api.auth.SentCodeTypeFragmentSms) return { delivery: "fragment", length: type.length };
  return { delivery: "unknown" };
}

function rpcName(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("errorMessage" in err)) return undefined;
  const raw = err.errorMessage;
  return typeof raw === "string" ? raw.replace(/_\d+$/, "") : undefined;
}
