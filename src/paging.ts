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

export function encodeCursor(fields: CursorFields): string {
  const payload: Record<string, string | number> = { kind: fields.kind };
  if (fields.offsetId !== undefined) payload.offsetId = fields.offsetId;
  if (fields.offsetDate !== undefined) payload.offsetDate = fields.offsetDate;
  if (fields.offsetRate !== undefined) payload.offsetRate = fields.offsetRate;
  if (fields.offsetPeer !== undefined) payload.offsetPeer = fields.offsetPeer;
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): CursorFields {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new TelegramToolError(
      "INVALID_CURSOR",
      "That paging cursor is not valid. Call the tool again without a cursor.",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TelegramToolError(
      "INVALID_CURSOR",
      "That paging cursor is not valid. Call the tool again without a cursor.",
    );
  }
  const record = parsed as Record<string, unknown>;
  const kind = asString(record.kind);
  if (!kind) {
    throw new TelegramToolError(
      "INVALID_CURSOR",
      "That paging cursor is not valid. Call the tool again without a cursor.",
    );
  }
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
