import { createHash } from "node:crypto";
import { TelegramToolError } from "./errors.js";
import { peerId, type RawMessage } from "./map.js";

const UNCHECKABLE =
  "This server cannot compare everything in that message, so it could not tell whether the message changes before it is forwarded. It will not forward it.";

/** Deeper than any message nests. Reaching it means the object loops back on itself. */
const MAX_DEPTH = 64;

/**
 * A photo or a file is named by its id: the same id is the same file. The rest of
 * the object describes Telegram's stored copies of it, and part of that (the file
 * reference) expires and is reissued.
 */
const NAMED_BY_ID = new Set(["Photo", "Document"]);

/**
 * A link preview is fetched by Telegram and can refresh by itself. What the sender
 * chose is which page is previewed, and Telegram names that page by an id that
 * stays the same while the preview loads and after it has.
 */
const PREVIEWED_PAGES = new Set(["WebPage", "WebPagePending", "WebPageEmpty"]);

/** Parts of an attachment that change with no edit by the sender, by class. */
const CHANGES_WITHOUT_AN_EDIT: Readonly<Record<string, readonly string[]>> = {
  // The votes. The question and the answers are compared.
  MessageMediaPoll: ["results"],
  // A number Telegram derives from the poll.
  Poll: ["hash"],
  // Who has ticked which item. The list itself is compared.
  MessageMediaToDo: ["completions"],
  // Other encodings of a video, which Telegram adds after the upload.
  MessageMediaDocument: ["altDocuments"],
  // A copy of the story with its view counts. The story is named by its owner and id.
  MessageMediaStory: ["story"],
  // Telegram's own flag on a link preview. A sender cannot set it.
  MessageMediaWebPage: ["safe"],
};

/**
 * A digest of what the sender of a message can change by editing it: the text, its
 * formatting and links, the attachment, the buttons, and the rich content. Those
 * are the fields that Telegram's edit request, messages.editMessage, can set. Two
 * reads of one message give the same digest unless one of those parts changed in
 * between.
 *
 * It is taken from the message as the client library returns it, not from the
 * summary the tools show. The summary clips long text and names an attachment only
 * by its kind, so it cannot tell an edited message from the original.
 *
 * Left out on purpose: the view, forward, reply, and reaction counts and the pin
 * state. Telegram changes those with no edit by the sender, and a check that moved
 * with them would refuse to forward most posts of a busy channel. The edit date is
 * left out too. Everything an edit can change is compared directly, and whether
 * Telegram also moves that date for changes that are not edits could not be checked.
 *
 * Throws when the message holds a value it cannot compare, so that a message is
 * never taken as unchanged because part of it was skipped.
 */
export function messageRevision(message: RawMessage): string {
  const content = [
    message.id ?? null,
    peerId(message.peerId) ?? null,
    typeof message.message === "string" ? message.message : "",
    canonical(message.entities, 0),
    canonical(message.media, 0),
    canonical(message.replyMarkup, 0),
    canonical(message.invertMedia, 0),
    canonical(message.richMessage, 0),
  ];
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

/**
 * Reduces a value from the client library to plain JSON that is the same for the
 * same content, however the object was made. A message read from the network and
 * one built in a test differ in how they mark an unset field (null, false, or
 * missing) and in whether they carry the `flags` number that only repeats which
 * fields are set. Both differences are removed, and fields are put in a fixed order.
 */
function canonical(value: unknown, depth: number): unknown {
  if (value === undefined || value === null || value === false) return null;
  if (depth > MAX_DEPTH) throw new TelegramToolError("TELEGRAM", UNCHECKABLE);
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : String(value);
    case "bigint":
      return value.toString();
    case "object":
      break;
    default:
      throw new TelegramToolError("TELEGRAM", UNCHECKABLE);
  }
  if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map((item) => canonical(item, depth + 1));

  const name = classNameOf(value);
  if (name === undefined) {
    // Not a Telegram object. The library's 64-bit ids are such values, and they print themselves.
    const print = (value as { toJSON?: unknown }).toJSON;
    if (typeof print !== "function") throw new TelegramToolError("TELEGRAM", UNCHECKABLE);
    return canonical(print.call(value), depth + 1);
  }

  const fields = fieldsOf(value);
  if (NAMED_BY_ID.has(name)) return { class: name, id: canonical(fields.id, depth + 1) };
  if (PREVIEWED_PAGES.has(name)) return { class: "WebPage", id: canonical(fields.id, depth + 1) };

  const skipped = CHANGES_WITHOUT_AN_EDIT[name] ?? [];
  const entries: Array<[string, unknown]> = [];
  for (const key of Object.keys(fields).sort()) {
    if (key === "className" || key === "originalArgs" || key === "flags" || key === "flags2") continue;
    if (key.startsWith("_") || skipped.includes(key)) continue;
    const entry = canonical(fields[key], depth + 1);
    if (entry !== null) entries.push([key, entry]);
  }
  return { class: name, fields: entries };
}

function classNameOf(value: object): string | undefined {
  const name = (value as { className?: unknown }).className;
  return typeof name === "string" ? name : undefined;
}

/**
 * The fields of a Telegram object. The library keeps them in `originalArgs`, for an
 * object it read from the network as well as for one that was constructed.
 */
function fieldsOf(value: object): Record<string, unknown> {
  const args = (value as { originalArgs?: unknown }).originalArgs;
  return (typeof args === "object" && args !== null ? args : value) as Record<string, unknown>;
}
