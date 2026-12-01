const USERNAME = /^@?[A-Za-z][A-Za-z0-9_]{4,31}$/;
const CHAT_REF = /^(?:me|self|@[A-Za-z][A-Za-z0-9_]{4,31}|[A-Za-z][A-Za-z0-9_]{4,31}|-?\d{1,20})$/;

export function isChatRef(value: string): boolean {
  return CHAT_REF.test(value);
}

export function isUsername(value: string): boolean {
  return USERNAME.test(value);
}

export type ChatRef =
  | { kind: "self" }
  | { kind: "id"; id: string }
  | { kind: "username"; username: string };

/**
 * Classifies a chat reference that already passed `isChatRef`.
 *
 * A numeric reference is reduced to its canonical form, because `0777000` and
 * `777000` name the same chat. Any comparison of chat ids (the deny list, the send
 * allowlist) has to be made on that form, not on the text as typed.
 */
export function parseChatRef(value: string): ChatRef {
  if (value === "me" || value === "self") return { kind: "self" };
  if (/^-?\d+$/.test(value)) return { kind: "id", id: BigInt(value).toString() };
  return { kind: "username", username: value.replace(/^@/, "").toLowerCase() };
}

const CHANNEL_MARK = 1_000_000_000_000n;

/**
 * Every bare number a numeric chat id could stand for.
 *
 * Telegram numbers users, groups, and channels separately. The kind is carried by
 * marks around the number: `123` is a user, `-123` a group, and a channel is
 * `-100123` as this server prints it, or -(10^12 + 123) as client libraries count
 * it. The client library is lenient about those marks when it looks an id up: it
 * tries the same digits as a user, a group, and a channel, and strips a channel
 * mark it finds. A check that must not be dodged by respelling an id therefore
 * compares the numbers with the marks removed. Two ids name the same chat, as far
 * as such a check is concerned, when their keys overlap.
 *
 * This errs towards treating different chats as the same one. Use it to refuse,
 * never to permit.
 */
export function chatIdKeys(id: string): string[] {
  const value = BigInt(id);
  const magnitude = value < 0n ? -value : value;
  const digits = magnitude.toString();
  const keys = new Set([digits]);
  if (digits.length > 3 && digits.startsWith("100")) keys.add(BigInt(digits.slice(3)).toString());
  if (magnitude > CHANNEL_MARK) keys.add((magnitude - CHANNEL_MARK).toString());
  return [...keys];
}

/**
 * Splits a comma or whitespace separated list of chat references from configuration.
 * Returns undefined for the first entry that is not a valid reference.
 */
export function parseChatList(raw: string): string[] | undefined {
  const entries = raw.split(/[\s,]+/).filter((entry) => entry.length > 0);
  return entries.every(isChatRef) ? entries : undefined;
}
