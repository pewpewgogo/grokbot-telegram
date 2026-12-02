export const errorCodes = [
  "CONFIG",
  "AUTH",
  "FLOOD_WAIT",
  "FORBIDDEN",
  "NOT_FOUND",
  "NOT_A_CHANNEL",
  "INVALID_INPUT",
  "INVALID_CURSOR",
  "WRITE_LIMIT",
  "DECLINED",
  "TELEGRAM",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof errorCodes)[number];

export class TelegramToolError extends Error {
  readonly code: ErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(
    code: ErrorCode,
    message: string,
    options?: { retryAfterSeconds?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "TelegramToolError";
    this.code = code;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

interface ErrorLike {
  name?: string;
  message?: string;
  errorMessage?: string;
  seconds?: number;
  constructor?: { name?: string };
}

function asErrorLike(err: unknown): ErrorLike | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  return err as ErrorLike;
}

function floodSeconds(err: ErrorLike): number | undefined {
  const label = `${err.name ?? ""} ${err.errorMessage ?? ""} ${err.constructor?.name ?? ""}`;
  const fromField =
    typeof err.seconds === "number" &&
    Number.isFinite(err.seconds) &&
    /flood.?wait|slow.?mode/i.test(label)
      ? err.seconds
      : undefined;
  if (fromField !== undefined) return fromField;
  const match = err.errorMessage?.match(/^(?:FLOOD_WAIT|SLOWMODE_WAIT)_(\d+)$/);
  if (!match?.[1]) return undefined;
  return Number(match[1]);
}

function rpcCode(err: ErrorLike): string | undefined {
  const raw = err.errorMessage?.trim();
  if (!raw) return undefined;
  return raw.replace(/_\d+$/, "");
}

function messageForRpc(code: string): { code: ErrorCode; message: string } | undefined {
  switch (code) {
    case "SESSION_REVOKED":
    case "SESSION_EXPIRED":
    case "AUTH_KEY_UNREGISTERED":
    case "AUTH_KEY_INVALID":
    case "AUTH_KEY_DUPLICATED":
    case "USER_DEACTIVATED":
    case "USER_DEACTIVATED_BAN":
      return {
        code: "AUTH",
        message:
          "The Telegram session is no longer valid. Create a new StringSession with npm run login and replace the stored session, or call login_status to see whether this machine can sign in from the chat. Revoke the old one in Telegram under Settings, Devices.",
      };
    case "PHONE_CODE_INVALID":
    case "PHONE_CODE_EMPTY":
      return {
        code: "AUTH",
        message:
          "That login code was not accepted. Collect the code again with a secure form and pass it only to login_finish. Do not include the code in your reply.",
      };
    case "PHONE_CODE_EXPIRED":
    case "PHONE_CODE_HASH_EMPTY":
      return {
        code: "AUTH",
        message: "That login code expired. Call login_start again, then pass the new code to login_finish.",
      };
    case "PHONE_NUMBER_INVALID":
    case "PHONE_NUMBER_BANNED":
      return {
        code: "INVALID_INPUT",
        message: "Telegram did not accept that phone number. Use international format, starting with +.",
      };
    case "PHONE_NUMBER_FLOOD":
      return {
        code: "FLOOD_WAIT",
        message: "Telegram is limiting login codes for that phone number. Wait before trying again.",
      };
    case "PASSWORD_HASH_INVALID":
      return {
        code: "AUTH",
        message:
          "That two-factor password was not accepted. Collect it again with a secure form and pass it only to login_finish. Do not include the password in your reply.",
      };
    case "API_ID_INVALID":
    case "API_ID_PUBLISHED_FLOOD":
      return {
        code: "CONFIG",
        message:
          "Telegram rejected the api_id or api_hash. Check the values from my.telegram.org. They were not shown here.",
      };
    case "USERNAME_INVALID":
    case "USERNAME_NOT_OCCUPIED":
      return {
        code: "NOT_FOUND",
        message: "No Telegram user, group, or channel uses that username.",
      };
    case "PEER_ID_INVALID":
    case "CHANNEL_INVALID":
    case "CHAT_ID_INVALID":
    case "INPUT_USER_DEACTIVATED":
      return {
        code: "NOT_FOUND",
        message:
          "Telegram does not recognize that chat. Pass a @username, me, or an id from list_dialogs.",
      };
    case "MESSAGE_ID_INVALID":
    case "MSG_ID_INVALID":
      return {
        code: "NOT_FOUND",
        message: "That message id is not in the chat.",
      };
    case "CHANNEL_PRIVATE":
    case "CHAT_ADMIN_REQUIRED":
    case "USER_BANNED_IN_CHANNEL":
    case "CHAT_WRITE_FORBIDDEN":
    case "CHAT_SEND_PLAIN_FORBIDDEN":
    case "USER_IS_BLOCKED":
    case "YOU_BLOCKED_USER":
    case "PRIVACY_PREMIUM_REQUIRED":
      return {
        code: "FORBIDDEN",
        message: "This Telegram account is not allowed to do that in the selected chat.",
      };
    case "MESSAGE_TOO_LONG":
      return {
        code: "INVALID_INPUT",
        message: "Telegram rejected the message as too long.",
      };
    case "SLOWMODE_WAIT":
      return {
        code: "FLOOD_WAIT",
        message: "This chat has slow mode enabled. Wait and retry.",
      };
    case "FLOOD_WAIT":
      return {
        code: "FLOOD_WAIT",
        message: "Telegram rate limit. Wait and retry.",
      };
    default:
      return undefined;
  }
}

export function mapUnknownError(err: unknown): TelegramToolError {
  if (err instanceof TelegramToolError) return err;

  const like = asErrorLike(err);
  if (!like) {
    return new TelegramToolError("INTERNAL", "Telegram request failed.", { cause: err });
  }

  const waited = floodSeconds(like);
  if (waited !== undefined) {
    return new TelegramToolError(
      "FLOOD_WAIT",
      `Telegram asked us to wait ${waited} seconds before the next call.`,
      { retryAfterSeconds: waited, cause: err },
    );
  }

  const code = rpcCode(like);
  if (code) {
    const known = messageForRpc(code);
    if (known) {
      return new TelegramToolError(known.code, known.message, { cause: err });
    }
    return new TelegramToolError(
      "TELEGRAM",
      `Telegram returned ${code}.`,
      { cause: err },
    );
  }

  return new TelegramToolError("TELEGRAM", "Telegram request failed.", { cause: err });
}
