export const VERSION = "0.2.0";

export const SERVER_NAME = "telegram-user";

export const DEFAULT_PAGE_SIZE = 30;
export const MAX_PAGE_SIZE = 100;
export const MAX_MESSAGE_CHARS = 4096;
export const MESSAGE_PREVIEW_CHARS = 4000;
export const DIALOG_PREVIEW_CHARS = 280;
/** How much of a message a forward draft and its confirmation prompt show. */
export const FORWARD_PREVIEW_CHARS = 1000;
export const DEFAULT_MIN_INTERVAL_MS = 400;
export const DEFAULT_FLOOD_RETRY_SECONDS = 3;
export const DEFAULT_DIALOG_SCAN_CAP = 200;
export const MAX_DIALOG_SCAN_CAP = 500;
export const MAX_SEARCH_CHARS = 256;
export const MIN_AUTH_TOKEN_CHARS = 32;

/** Telegram's service notifications account. Login codes for the account arrive in this chat. */
export const SERVICE_NOTIFICATIONS_CHAT_ID = "777000";
/** Telegram's Verification Codes account. Codes that other services send through Telegram arrive in this chat. */
export const VERIFICATION_CODES_CHAT_ID = "489000";
/** BotFather. This chat holds the tokens of the account's bots. */
export const BOTFATHER_CHAT_ID = "93372553";
/**
 * Chats that hold credentials. No tool may read or write them, and no setting turns
 * that off. They are numeric ids, so the list needs no lookup and cannot follow a
 * username to another account.
 */
export const BUILT_IN_CHAT_DENYLIST: readonly string[] = [
  SERVICE_NOTIFICATIONS_CHAT_ID,
  VERIFICATION_CODES_CHAT_ID,
  BOTFATHER_CHAT_ID,
];

export const DEFAULT_MAX_SENDS_PER_HOUR = 20;
export const MAX_SENDS_PER_HOUR_LIMIT = 1000;
export const DRAFT_TTL_MS = 10 * 60_000;
export const MAX_PENDING_DRAFTS = 50;
