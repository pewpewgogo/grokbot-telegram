import type { AccountProfile } from "../domain.js";

export type CodeDelivery = "app" | "sms" | "call" | "flash_call" | "missed_call" | "email" | "fragment" | "unknown";

export type SendCodeOutcome =
  | { kind: "code"; phoneCodeHash: string; delivery: CodeDelivery; length?: number }
  | { kind: "email_setup_required" }
  | { kind: "payment_required" }
  | { kind: "already_authorized"; account: AccountProfile };

export type SignInOutcome =
  | { kind: "signed_in"; account: AccountProfile }
  | { kind: "password_required"; hint?: string }
  | { kind: "sign_up_required" };

export type QrExport =
  | { kind: "token"; token: Uint8Array; expires: number }
  | { kind: "signed_in"; account: AccountProfile }
  | { kind: "password_required"; hint?: string };

/**
 * One unauthorized MTProto connection used only for login.
 * It must use a fresh auth key, never the saved session.
 */
export interface LoginClient {
  sendCode(phone: string): Promise<SendCodeOutcome>;
  signIn(phone: string, phoneCodeHash: string, code: string): Promise<SignInOutcome>;
  checkPassword(password: string): Promise<AccountProfile>;
  exportQr(): Promise<QrExport>;
  /** Resolves on UpdateLoginToken, when the timer fires, or when abort fires. Does not request a new token. */
  waitForQrSignal(timeoutMs: number, abort: AbortSignal): Promise<"update" | "timeout" | "aborted">;
  saveSession(): string;
  abandon(): Promise<void>;
  /**
   * For a login Telegram accepted and this machine then turned down. Logs the
   * new authorization out at Telegram, so no device is left listed that nobody
   * holds the key for, and disconnects. Resolves true only when Telegram
   * confirmed the logout: the caller tells the person when it did not.
   */
  revoke(): Promise<boolean>;
  disconnect(): Promise<void>;
}

export interface LoginConnector {
  connectFresh(): Promise<LoginClient>;
}
