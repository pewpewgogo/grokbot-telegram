import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { TelegramToolError } from "./errors.js";

export interface CursorFields {
  kind: string;
  offsetId?: number;
  offsetDate?: number;
  offsetRate?: number;
  offsetPeer?: string;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) return undefined;
  return value;
}

/**
 * A cursor says where the next page starts: a message id, and for a global search
 * the chat that message is in. While a global search replaces hits from chats on
 * the deny list, the server continues from those hits itself, and such a cursor
 * never leaves it. The cursors that do leave are encrypted, so the caller holds a
 * token it cannot read or alter.
 *
 * The key is made when the process starts and is kept nowhere else. A cursor from
 * before a restart, or from another instance of the server, is refused like any
 * other cursor that is not valid.
 */
const CURSOR_KEY = randomBytes(32);
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** A cursor is padded to a multiple of this, so its length does not hint at the chat id inside. */
const PAD_CHARS = 64;

const NOT_VALID =
  "That paging cursor is not valid, or it is from before this server restarted. Call the tool again without a cursor.";

function seal(plain: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", CURSOR_KEY, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** Returns undefined for anything this process did not seal. */
function unseal(token: string): string | undefined {
  const raw = Buffer.from(token, "base64url");
  // Buffer.from skips characters it does not know and ignores spare bits in the last
  // one, so several strings decode to the same bytes. Only the one that was issued is accepted.
  if (raw.toString("base64url") !== token) return undefined;
  if (raw.length <= IV_BYTES + TAG_BYTES) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", CURSOR_KEY, raw.subarray(0, IV_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

export function encodeCursor(fields: CursorFields): string {
  const payload: Record<string, string | number> = { kind: fields.kind };
  if (fields.offsetId !== undefined) payload.offsetId = fields.offsetId;
  if (fields.offsetDate !== undefined) payload.offsetDate = fields.offsetDate;
  if (fields.offsetRate !== undefined) payload.offsetRate = fields.offsetRate;
  if (fields.offsetPeer !== undefined) payload.offsetPeer = fields.offsetPeer;
  const plain = JSON.stringify(payload);
  // Trailing spaces are ignored when the JSON is read back.
  return seal(plain.padEnd(Math.ceil(plain.length / PAD_CHARS) * PAD_CHARS));
}

export function decodeCursor(cursor: string): CursorFields {
  const plain = unseal(cursor);
  if (plain === undefined) throw new TelegramToolError("INVALID_CURSOR", NOT_VALID);
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain);
  } catch {
    throw new TelegramToolError("INVALID_CURSOR", NOT_VALID);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TelegramToolError("INVALID_CURSOR", NOT_VALID);
  }
  const record = parsed as Record<string, unknown>;
  const kind = asString(record.kind);
  if (!kind) throw new TelegramToolError("INVALID_CURSOR", NOT_VALID);
  const fields: CursorFields = { kind };
  const offsetId = asNumber(record.offsetId);
  const offsetDate = asNumber(record.offsetDate);
  const offsetRate = asNumber(record.offsetRate);
  const offsetPeer = asString(record.offsetPeer);
  if (offsetId !== undefined) fields.offsetId = offsetId;
  if (offsetDate !== undefined) fields.offsetDate = offsetDate;
  if (offsetRate !== undefined) fields.offsetRate = offsetRate;
  if (offsetPeer !== undefined) fields.offsetPeer = offsetPeer;
  return fields;
}

export function requireCursorKind(fields: CursorFields, kind: string): void {
  if (fields.kind !== kind) {
    throw new TelegramToolError(
      "INVALID_CURSOR",
      "That paging cursor belongs to a different tool or search. Start again without a cursor.",
    );
  }
}
