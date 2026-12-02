// The digest that tells whether a message changed between the draft of a forward
// and the forward itself, on the client library's own message objects.
//
// What the tools show of a message cannot tell that: the summary keeps the first
// 4,000 characters of the text and only the kind of the attachment. So every
// message here is built with the library's classes, written to bytes, and read
// back, which is what the digest gets when Telegram answers.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import bigInt from "big-integer";
import { Api } from "teleproto";
import { guardChats } from "../src/chat-guard.ts";
import { MESSAGE_PREVIEW_CHARS } from "../src/constants.ts";
import type { ClosableGateway, ForwardInput } from "../src/domain.ts";
import type { RawMessage } from "../src/map.ts";
import { messageRevision } from "../src/revision.ts";
import {
  forwardMessage,
  isConfirmationRequest,
  readMessages,
  type HandlerResult,
  type WriteContext,
} from "../src/tools/handlers.ts";
import { WriteControls } from "../src/tools/writes.ts";
import { addressed, fromWire, offlineGateway, type Loose } from "./offline-gateway.ts";

const ME = 7;
const FRIEND = 4242;
const MESSAGE_ID = 80;

const friendPeer = () => new Api.PeerUser({ userId: bigInt(FRIEND) });

/** A message from the friend. `parts` are any of the fields Telegram sends for one. */
function message(parts: Loose = {}): Api.Message {
  return new Api.Message({
    id: MESSAGE_ID,
    peerId: friendPeer(),
    date: 1700000000,
    message: "lunch on friday?",
    ...parts,
  } as never);
}

/** The digest of a message as it would arrive from Telegram. */
const revisionOf = (parts: Loose = {}): string => messageRevision(fromWire(message(parts)) as RawMessage);

const photo = (id: number, fileReference = "aa", extra: Loose = {}) =>
  new Api.MessageMediaPhoto({
    photo: new Api.Photo({
      id: bigInt(id),
      accessHash: bigInt(77),
      fileReference: Buffer.from(fileReference, "hex"),
      date: 1700000000,
      sizes: [new Api.PhotoSize({ type: "x", w: 800, h: 600, size: 51234 })],
      dcId: 2,
    }),
    ...extra,
  });

const fileObject = (id: number, fileReference = "bb") =>
  new Api.Document({
    id: bigInt(id),
    accessHash: bigInt(78),
    fileReference: Buffer.from(fileReference, "hex"),
    date: 1700000000,
    mimeType: "video/mp4",
    size: bigInt(2048),
    dcId: 2,
    attributes: [],
  });

const file = (id: number, extra: Loose = {}) => new Api.MessageMediaDocument({ document: fileObject(id), ...extra });

const link = (url: string) => [new Api.MessageEntityTextUrl({ offset: 0, length: 5, url })];

const button = (url: string) =>
  new Api.ReplyInlineMarkup({
    rows: [
      new Api.KeyboardInlineButtonRow({
        buttons: [new Api.KeyboardInlineButton({ text: "Open", type: new Api.InlineButtonTypeUrl({ url }) })],
      }),
    ],
  });

const plain = (text: string) => new Api.TextWithEntities({ text, entities: [] });

const poll = (question: string, votes: number) =>
  new Api.MessageMediaPoll({
    poll: new Api.Poll({
      id: bigInt(900),
      question: plain(question),
      answers: [
        new Api.PollAnswer({ text: plain("yes"), option: Buffer.from("0") }),
        new Api.PollAnswer({ text: plain("no"), option: Buffer.from("1") }),
      ],
      hash: bigInt(votes),
    }),
    results: new Api.PollResults({
      totalVoters: votes,
      results: [new Api.PollAnswerVoters({ option: Buffer.from("0"), voters: votes })],
    }),
  });

const todo = (items: readonly string[], done: readonly number[]) =>
  new Api.MessageMediaToDo({
    todo: new Api.TodoList({
      title: plain("shopping"),
      list: items.map((title, index) => new Api.TodoItem({ id: index + 1, title: plain(title) })),
    }),
    completions: done.map((id) => new Api.TodoCompletion({ id, completedBy: friendPeer(), date: 1700000500 })),
  });

const loading = (id: number) => new Api.WebPagePending({ id: bigInt(id), url: "https://example.org/a", date: 1700000000 });

const loaded = (id: number, title: string) =>
  new Api.WebPage({ id: bigInt(id), url: "https://example.org/a", displayUrl: "example.org/a", hash: 1, title });

const preview = (page: Api.TypeWebPage, extra: Loose = {}) => new Api.MessageMediaWebPage({ webpage: page, ...extra });

const rich = (text: string) =>
  new Api.RichMessage({
    blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text }) })],
    photos: [],
    documents: [],
  });

const reactions = (count: number) =>
  new Api.MessageReactions({
    results: [new Api.ReactionCount({ reaction: new Api.ReactionEmoji({ emoticon: "👍" }), count })],
  });

/** Longer than the summary keeps, so its last words are beyond what any tool shows. */
const LONG = `${"a".repeat(MESSAGE_PREVIEW_CHARS + 50)} meet at noon`;
const LONG_EDITED = LONG.replace("meet at noon", "meet at nine");

describe("message revision", () => {
  it("is a sha-256 digest, and the same for the same message read twice", () => {
    const parts = { message: "see the photo", media: photo(1), entities: link("https://example.org/a") };
    assert.match(revisionOf(parts), /^[0-9a-f]{64}$/);
    assert.equal(revisionOf(parts), revisionOf(parts));
  });

  const untouched: Array<[string, Loose, Loose]> = [
    [
      "the counters, the reactions, the pin and the edit date",
      { media: photo(1), views: 10, forwards: 1 },
      {
        media: photo(1),
        views: 5000,
        forwards: 300,
        replies: new Api.MessageReplies({ replies: 12, repliesPts: 40 }),
        reactions: reactions(9),
        pinned: true,
        editDate: 1700009999,
        editHide: true,
      },
    ],
    ["a photo's file reference", { media: photo(1, "aa") }, { media: photo(1, "ccdd") }],
    ["the votes in a poll", { media: poll("lunch?", 3) }, { media: poll("lunch?", 250) }],
    ["the ticks on a to-do list", { media: todo(["milk", "bread"], []) }, { media: todo(["milk", "bread"], [1, 2]) }],
    ["the extra encodings of a video", { media: file(10) }, { media: file(10, { altDocuments: [fileObject(11), fileObject(12)] }) }],
    ["a link preview that finishes loading", { media: preview(loading(500)) }, { media: preview(loaded(500, "Example")) }],
    [
      "what a link preview fetched",
      { media: preview(loaded(500, "Example")) },
      { media: preview(loaded(500, "A new title"), { safe: true }) },
    ],
  ];
  for (const [what, before, after] of untouched) {
    it(`does not change with ${what}`, () => {
      assert.equal(revisionOf(before), revisionOf(after));
    });
  }

  const edits: Array<[string, Loose, Loose]> = [
    ["the text changes beyond what the summary keeps", { message: LONG }, { message: LONG_EDITED }],
    ["a link points somewhere else", { entities: link("https://example.org/a") }, { entities: link("https://example.org/b") }],
    ["formatting is added", {}, { entities: [new Api.MessageEntityBold({ offset: 0, length: 5 })] }],
    ["a photo is replaced by another photo", { media: photo(1) }, { media: photo(2) }],
    ["a file is replaced by another file", { media: file(10) }, { media: file(11) }],
    ["a photo is hidden behind a spoiler", { media: photo(1) }, { media: photo(1, "aa", { spoiler: true }) }],
    ["the caption moves above the photo", { media: photo(1) }, { media: photo(1), invertMedia: true }],
    ["a button opens another address", { replyMarkup: button("https://example.org/a") }, { replyMarkup: button("https://example.org/b") }],
    ["a button is added", {}, { replyMarkup: button("https://example.org/a") }],
    ["the link preview shows another page", { media: preview(loaded(500, "Example")) }, { media: preview(loaded(501, "Example")) }],
    ["the link preview is made large", { media: preview(loaded(500, "Example")) }, { media: preview(loaded(500, "Example"), { forceLargeMedia: true }) }],
    ["the rich content changes", { richMessage: rich("one") }, { richMessage: rich("two") }],
    ["a poll asks something else", { media: poll("lunch?", 3) }, { media: poll("dinner?", 3) }],
    ["a to-do list gains an item", { media: todo(["milk"], []) }, { media: todo(["milk", "bread"], []) }],
  ];
  for (const [what, before, after] of edits) {
    it(`changes when ${what}`, () => {
      assert.notEqual(revisionOf(before), revisionOf(after));
    });
  }

  it("shows why the summary could not be used: these edits leave it as it was", async () => {
    // Read through the real gateway, the way every tool reads.
    const shown = async (parts: Loose): Promise<string> => {
      const { guarded } = account(message(parts));
      const page = await guarded.readMessages({ chat: String(FRIEND), limit: 1 });
      return JSON.stringify(page.messages);
    };
    assert.equal(await shown({ message: LONG }), await shown({ message: LONG_EDITED }));
    assert.equal(await shown({ media: photo(1) }), await shown({ media: photo(2) }));
    assert.equal(
      await shown({ entities: link("https://example.org/a") }),
      await shown({ entities: link("https://example.org/b") }),
    );
  });

  it("belongs to one message in one chat", () => {
    assert.notEqual(revisionOf({ id: 80 }), revisionOf({ id: 81 }));
    assert.notEqual(revisionOf({}), revisionOf({ peerId: new Api.PeerUser({ userId: bigInt(4243) }) }));
  });

  it("is the same for a message built in code and for that message read from bytes", () => {
    const built = message({
      message: "see the photo",
      entities: link("https://example.org/a"),
      media: photo(1),
      replyMarkup: button("https://example.org/b"),
      invertMedia: true,
      richMessage: rich("one"),
    });
    assert.equal(messageRevision(built as RawMessage), messageRevision(fromWire(built) as RawMessage));
  });

  it("refuses a message it cannot compare in full, and does not skip the part", () => {
    const telegramError = (err: unknown): boolean => (err as { code?: string }).code === "TELEGRAM";
    const base = { className: "Message", id: MESSAGE_ID, message: "hi" };
    const withCode = { ...base, media: { className: "MessageMediaMystery", load: () => 1 } };
    const withPlainObject = { ...base, media: { className: "MessageMediaMystery", extra: { a: 1 } } };
    const loop: Loose = { className: "MessageMediaMystery" };
    loop.again = loop;
    assert.throws(() => messageRevision(withCode as RawMessage), telegramError);
    assert.throws(() => messageRevision(withPlainObject as RawMessage), telegramError);
    assert.throws(() => messageRevision({ ...base, media: loop } as RawMessage), telegramError);
  });

  it("covers every part of a message that an edit request can set", () => {
    // messageRevision digests message, entities, media, replyMarkup, invertMedia and
    // richMessage. Of the rest: noWebpage acts through media, peer and id say which
    // message, and the schedule and quick-reply fields are for messages not sent yet.
    //
    // If a library upgrade adds a field to the edit request, this fails. Decide
    // whether the new field is message content. If it is, add it to messageRevision.
    assert.deepEqual(fieldNames(Api.messages.EditMessage), [
      "flags",
      "noWebpage",
      "invertMedia",
      "peer",
      "id",
      "message",
      "media",
      "replyMarkup",
      "entities",
      "scheduleDate",
      "scheduleRepeatPeriod",
      "quickReplyShortcutId",
      "richMessage",
    ]);
  });
});

/**
 * The wire fields of a library class, in order. The library does not publish the
 * list, so this watches which properties its own field loop reads.
 */
function fieldNames(cls: { prototype: object }): string[] {
  const names: string[] = [];
  const watcher = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === "string") names.push(key);
        return undefined;
      },
    },
  );
  let proto: object | null = cls.prototype;
  while (proto) {
    const getter = Object.getOwnPropertyDescriptor(proto, "originalArgs")?.get;
    if (getter) {
      getter.call(watcher);
      return names;
    }
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  throw new Error("The library no longer keeps a field list where this test looks for it.");
}

/**
 * An account with one chat that holds one message. `state.message` is what
 * Telegram returns for it, and the test changes it to play the sender editing it.
 * Reads go through the real gateway. The forward itself is recorded, not sent.
 */
function account(first: Api.Message) {
  const state = { message: first };
  const forwarded: ForwardInput[] = [];
  const me = () => new Api.User({ id: bigInt(ME), accessHash: bigInt(1), firstName: "Ada", self: true });
  const friend = () => new Api.User({ id: bigInt(FRIEND), accessHash: bigInt(99), firstName: "Grace" });

  const respond = (request: Loose): unknown => {
    switch (request.className) {
      case "users.GetUsers":
        return request.id.map((id: unknown) => (addressed(id) === String(FRIEND) ? friend() : me()));
      case "messages.GetHistory":
        return fromWire(
          new Api.messages.Messages({ messages: [state.message], chats: [], users: [friend(), me()], topics: [] }),
        );
      default:
        throw new Error(`unexpected request ${String(request.className)}`);
    }
  };

  const gateway: ClosableGateway = {
    ...offlineGateway(respond),
    forwardMessage: async (input) => {
      forwarded.push(input);
      return { id: 900, ...input };
    },
  };
  const guarded = guardChats(gateway, ["777000"]);
  const writes = new WriteControls({ allowlist: "any", maxSendsPerHour: 20, requireHumanConfirm: false }, guarded);
  const context: WriteContext = { writes, human: { available: false, answer: () => "none" } };
  return { state, forwarded, guarded, context };
}

function data(result: HandlerResult): Loose {
  assert.ok(!isConfirmationRequest(result), "expected a result, got a confirmation request");
  assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return (result as { data: Loose }).data;
}

describe("forward check on the real gateway", () => {
  const input = { from_chat: String(FRIEND), to_chat: "me", message_id: MESSAGE_ID };

  /** Drafts a forward of `before`, lets the message become `after`, then confirms the draft. */
  async function draftThenConfirm(before: Loose, after: Loose) {
    const { state, forwarded, guarded, context } = account(message(before));
    const draft = data(await forwardMessage(guarded, input, context)).draft as { draft_id: string };
    state.message = message(after);
    const result = await forwardMessage(guarded, { ...input, draft_id: draft.draft_id }, context);
    return { result, forwarded };
  }

  const refusedAsChanged = (result: HandlerResult): boolean =>
    !isConfirmationRequest(result) &&
    !result.ok &&
    result.error.code === "INVALID_INPUT" &&
    /changed after this draft/.test(result.error.message);

  it("does not forward a long message whose last words were edited", async () => {
    const { result, forwarded } = await draftThenConfirm({ message: LONG }, { message: LONG_EDITED });
    assert.ok(refusedAsChanged(result), JSON.stringify(result));
    assert.deepEqual(forwarded, []);
  });

  it("does not forward a message whose photo was replaced by another photo", async () => {
    const { result, forwarded } = await draftThenConfirm({ media: photo(1) }, { media: photo(2) });
    assert.ok(refusedAsChanged(result), JSON.stringify(result));
    assert.deepEqual(forwarded, []);
  });

  it("does not forward a message whose link was pointed somewhere else", async () => {
    const { result, forwarded } = await draftThenConfirm(
      { entities: link("https://example.org/a") },
      { entities: link("https://example.org/b") },
    );
    assert.ok(refusedAsChanged(result), JSON.stringify(result));
    assert.deepEqual(forwarded, []);
  });

  it("forwards a message that only gained views and reactions and a new file reference", async () => {
    const { result, forwarded } = await draftThenConfirm(
      { message: "see the photo", media: photo(1, "aa"), views: 10 },
      { message: "see the photo", media: photo(1, "ccdd"), views: 5000, reactions: reactions(9), editDate: 1700009999, editHide: true },
    );
    assert.equal(data(result).id, 900);
    assert.deepEqual(forwarded, [{ from_chat: String(FRIEND), to_chat: String(ME), message_id: MESSAGE_ID }]);
  });

  it("keeps the digest out of what read_messages returns", async () => {
    const { guarded } = account(message({ media: photo(1) }));
    const page = data(await readMessages(guarded, { chat: String(FRIEND), revisions: true }));
    assert.equal(page.messages.length, 1);
    assert.equal("revision" in page.messages[0], false);
    // The forward check asks for it through the same guarded read.
    const checked = await guarded.readMessages({ chat: String(FRIEND), limit: 1, revisions: true });
    assert.match(String(checked.messages[0]?.revision), /^[0-9a-f]{64}$/);
  });
});
