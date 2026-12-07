import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { guardChats } from "../src/chat-guard.ts";
import { loadConfig } from "../src/config.ts";
import type { DialogSummary, MessageSummary } from "../src/domain.ts";
import { fakeGateway } from "./fake-gateway.ts";

const forbidden = (err: unknown): boolean => (err as { code?: string }).code === "FORBIDDEN";

function dialog(id: string, title: string): DialogSummary {
  return {
    id,
    title,
    kind: "user",
    unread_count: 1,
    unread_mentions: 0,
    pinned: false,
    archived: false,
    last_message: { id: 1, date: "2026-11-30T10:00:00.000Z", text: `latest in ${title}`, truncated: false, outgoing: false },
  };
}

function hit(id: number, chat_id: string | undefined, text: string): MessageSummary {
  return { id, text, truncated: false, outgoing: false, forwarded: false, media: "none", ...(chat_id ? { chat_id } : {}) };
}

describe("chat deny list", () => {
  it("blocks Telegram's service chat by default, however it is written", async () => {
    const config = loadConfig({
      TELEGRAM_API_ID: "123",
      TELEGRAM_API_HASH: "a".repeat(32),
      TELEGRAM_STRING_SESSION: "1".repeat(80),
    });
    assert.deepEqual(config.chatDenylist, ["777000", "489000", "93372553"]);

    const inner = fakeGateway();
    const guarded = guardChats(inner, config.chatDenylist);
    for (const chat of ["777000", "0777000", "000777000"]) {
      await assert.rejects(() => guarded.readMessages({ chat, limit: 5 }), forbidden);
      await assert.rejects(() => guarded.searchMessages({ chat, query: "code", limit: 5 }), forbidden);
      await assert.rejects(() => guarded.getChannelPosts({ channel: chat, limit: 5 }), forbidden);
      await assert.rejects(() => guarded.getChatInfo(chat), forbidden);
      await assert.rejects(() => guarded.markRead({ chat }), forbidden);
      await assert.rejects(() => guarded.sendMessage({ chat, text: "hi", parse_mode: "plain" }), forbidden);
      await assert.rejects(() => guarded.forwardMessage({ from_chat: chat, to_chat: "me", message_id: 1 }), forbidden);
      await assert.rejects(() => guarded.forwardMessage({ from_chat: "me", to_chat: chat, message_id: 12 }), forbidden);
    }
    // Nothing read, searched, or wrote. The only calls were lookups of the other chat a forward named.
    assert.deepEqual(inner.calls.filter((call) => call !== "getChatInfo:me"), []);

    // Other chats are untouched.
    const page = await guarded.readMessages({ chat: "@grace_hopper", limit: 5 });
    assert.equal(page.messages.length, 2);
  });

  it("matches a listed username by its id and in any spelling", async () => {
    const inner = fakeGateway();
    const guarded = guardChats(inner, ["777000", "@BotFather"]);
    for (const chat of ["@botfather", "BotFather", "93372553", "093372553"]) {
      await assert.rejects(() => guarded.readMessages({ chat, limit: 5 }), forbidden);
    }
    assert.equal(inner.calls.some((call) => call.startsWith("readMessages")), false);
  });

  it("refuses a listed group or channel however its id is written", async () => {
    const inner = fakeGateway();
    const guarded = guardChats(inner, ["777000", "-1001234567890", "-4123456789"]);
    for (const chat of [
      // The channel: as listed, bare, as a group, and without the minus sign.
      "-1001234567890",
      "1234567890",
      "-1234567890",
      "1001234567890",
      // The group: as listed, bare, and with a channel prefix.
      "-4123456789",
      "4123456789",
      "-1004123456789",
    ]) {
      await assert.rejects(() => guarded.readMessages({ chat, limit: 5 }), forbidden, chat);
      await assert.rejects(() => guarded.searchMessages({ chat, query: "code", limit: 5 }), forbidden, chat);
      await assert.rejects(() => guarded.getChannelPosts({ channel: chat, limit: 5 }), forbidden, chat);
      await assert.rejects(() => guarded.getChatInfo(chat), forbidden, chat);
      await assert.rejects(() => guarded.markRead({ chat }), forbidden, chat);
      await assert.rejects(() => guarded.sendMessage({ chat, text: "hi", parse_mode: "plain" }), forbidden, chat);
    }
    // Refused on the digits alone, before anything was asked of Telegram.
    assert.deepEqual(inner.calls, []);
  });

  it("blocks a chat whose entry leaves off the -100", async () => {
    const dialogs = [dialog("-1001234567890", "Board"), dialog("9", "Grace Hopper")];
    const guarded = guardChats(fakeGateway({ listDialogs: async () => ({ dialogs }) }), ["777000", "1234567890"]);
    const [board, grace] = (await guarded.listDialogs({ limit: 30, folder: "all" })).dialogs;
    assert.equal(board?.restricted, true);
    assert.equal(board?.last_message, undefined);
    assert.equal(grace?.restricted, undefined);
    await assert.rejects(() => guarded.readMessages({ chat: "-1001234567890", limit: 5 }), forbidden);
  });

  it("judges a read by the chat its messages are in, not by the reference", async () => {
    // The reference is on no list, yet what comes back is the service chat. The real
    // client can do this: a word that is not a username can match a chat's title.
    const leak = { messages: [hit(1, "777000", "Login code: 12345")] };
    const guarded = guardChats(
      fakeGateway({
        readMessages: async () => leak,
        searchMessages: async () => leak,
        getChannelPosts: async () => leak,
      }),
      ["777000"],
    );
    await assert.rejects(() => guarded.readMessages({ chat: "Telegram", limit: 5 }), forbidden);
    await assert.rejects(() => guarded.searchMessages({ chat: "Telegram", query: "code", limit: 5 }), forbidden);
    await assert.rejects(() => guarded.getChannelPosts({ channel: "Telegram", limit: 5 }), forbidden);
  });

  it("leaves out a message that does not say which chat it is in", async () => {
    const guarded = guardChats(
      fakeGateway({
        readMessages: async () => ({ messages: [hit(1, "9", "hello"), hit(2, undefined, "no chat")], next_cursor: "next" }),
      }),
      ["777000"],
    );
    const page = await guarded.readMessages({ chat: "9", limit: 5 });
    assert.deepEqual(page.messages.map((message) => message.id), [1]);
    assert.equal(page.next_cursor, "next");
  });

  it("settles which chat a write goes to before writing", async () => {
    const inner = fakeGateway();
    const guarded = guardChats(inner, ["777000", "93372553"]);
    await guarded.markRead({ chat: "@grace_hopper" });
    await guarded.sendMessage({ chat: "me", text: "note", parse_mode: "plain" });
    await guarded.forwardMessage({ from_chat: "grace_hopper", to_chat: "7", message_id: 40 });
    // Each write went to the id the name resolved to, not to the name.
    assert.deepEqual(
      inner.calls.filter((call) => !call.startsWith("getChatInfo")),
      ["markRead:9", "sendMessage:7:note:", "forwardMessage:9:7:40"],
    );

    // The list holds BotFather's id. Naming it by username is caught when the name is looked up.
    inner.calls.length = 0;
    await assert.rejects(() => guarded.markRead({ chat: "@BotFather" }), forbidden);
    await assert.rejects(() => guarded.sendMessage({ chat: "@BotFather", text: "/token", parse_mode: "plain" }), forbidden);
    await assert.rejects(() => guarded.forwardMessage({ from_chat: "7", to_chat: "BotFather", message_id: 12 }), forbidden);
    assert.deepEqual(inner.calls, ["getChatInfo:@BotFather", "getChatInfo:@BotFather", "getChatInfo:BotFather"]);
  });

  it("reads a chat by username without looking the username up first", async () => {
    const inner = fakeGateway();
    const guarded = guardChats(inner, ["777000", "@BotFather"]);
    for (let read = 0; read < 6; read += 1) {
      assert.equal((await guarded.readMessages({ chat: "@grace_hopper", limit: 5 })).messages.length, 2);
    }
    // One lookup, for the list entry, however many reads follow.
    assert.deepEqual(inner.calls.filter((call) => call.startsWith("getChatInfo")), ["getChatInfo:@botfather"]);
  });

  it("covers the account's own chat when it is listed", async () => {
    const guarded = guardChats(fakeGateway(), ["777000", "me"]);
    for (const chat of ["me", "self", "7"]) {
      await assert.rejects(() => guarded.readMessages({ chat, limit: 5 }), forbidden);
    }
  });

  it("keeps a blocked chat in the chat list but withholds its preview", async () => {
    const dialogs = [dialog("777000", "Telegram"), dialog("9", "Grace Hopper")];
    const guarded = guardChats(
      fakeGateway({
        listDialogs: async () => ({ dialogs, next_cursor: "next" }),
        listUnread: async () => ({ dialogs, scanned: 2, truncated: false }),
      }),
      ["777000"],
    );
    for (const page of [
      await guarded.listDialogs({ limit: 30, folder: "all" }),
      await guarded.listUnread({ limit: 30, folder: "all" }),
    ]) {
      const [service, grace] = page.dialogs;
      assert.equal(service?.restricted, true);
      assert.equal(service?.last_message, undefined);
      assert.equal(service?.unread_count, 1);
      assert.equal(grace?.restricted, undefined);
      assert.equal(grace?.last_message?.text, "latest in Grace Hopper");
    }
    assert.equal((await guarded.listDialogs({ limit: 30, folder: "all" })).next_cursor, "next");
    assert.doesNotMatch(JSON.stringify(await guarded.listUnread({ limit: 30, folder: "all" })), /latest in Telegram/);
  });

  it("drops global search hits from blocked chats and fills the page from the results after them", async () => {
    const hits = [
      hit(1, "777000", "Login code: 12345"),
      hit(2, "9", "the code review"),
      hit(3, undefined, "no chat"),
      hit(4, "9", "code freeze on friday"),
      hit(5, "7", "promo code"),
    ];
    const asked: string[] = [];
    const guarded = guardChats(
      fakeGateway({
        // Pages the way the real gateway does: a full page carries a cursor, a short one does not.
        searchMessages: async (query) => {
          const from = Number(query.cursor ?? 0);
          asked.push(`${query.limit} after ${from}`);
          const messages = hits.slice(from, from + query.limit);
          return { messages, ...(messages.length === query.limit ? { next_cursor: String(from + messages.length) } : {}) };
        },
      }),
      ["777000"],
    );

    const page = await guarded.searchMessages({ query: "code", limit: 2 });
    assert.deepEqual(page.messages.map((message) => message.id), [2, 4]);
    // The cursor is the one that came with the response the page ended on.
    assert.equal(page.next_cursor, "4");
    assert.deepEqual(asked, ["2 after 0", "1 after 2", "100 after 3", "1 after 3"]);

    // A short page has no cursor, because the results ended.
    const last = await guarded.searchMessages({ query: "code", limit: 2, cursor: page.next_cursor });
    assert.deepEqual(last.messages.map((message) => message.id), [5]);
    assert.equal(last.next_cursor, undefined);
  });

  it("returns no part of a global search page when a request for the rest of it fails", async () => {
    let requests = 0;
    const guarded = guardChats(
      fakeGateway({
        searchMessages: async () => {
          requests += 1;
          if (requests > 1) throw new Error("Telegram asked this client to wait");
          return { messages: [hit(1, "777000", "Login code: 12345"), hit(2, "9", "the code review")], next_cursor: "2" };
        },
      }),
      ["777000"],
    );
    await assert.rejects(() => guarded.searchMessages({ query: "code", limit: 2 }), /asked this client to wait/);
    assert.equal(requests, 2);
  });

  it("returns no more global search hits than the page asked for", async () => {
    const guarded = guardChats(
      fakeGateway({
        // Three hits, whatever the limit was.
        searchMessages: async () => ({
          messages: [hit(1, "9", "one"), hit(2, "9", "two"), hit(3, "9", "three")],
          next_cursor: "3",
        }),
      }),
      ["777000"],
    );
    const page = await guarded.searchMessages({ query: "code", limit: 2 });
    assert.deepEqual(page.messages.map((message) => message.id), [1, 2]);
  });

  it("fails closed when a listed chat cannot be found", async () => {
    const inner = fakeGateway();
    const guarded = guardChats(inner, ["777000", "@nobody_here"]);
    const config = (err: unknown): boolean => (err as { code?: string }).code === "CONFIG";
    await assert.rejects(() => guarded.readMessages({ chat: "@grace_hopper", limit: 5 }), config);
    await assert.rejects(() => guarded.listUnread({ limit: 30, folder: "all" }), config);
    await assert.rejects(() => guarded.searchMessages({ query: "code", limit: 30 }), config);
    assert.equal(inner.calls.some((call) => !call.startsWith("getChatInfo")), false);
  });
});

describe("deny list and write settings", () => {
  const base = {
    TELEGRAM_API_ID: "123",
    TELEGRAM_API_HASH: "a".repeat(32),
    TELEGRAM_STRING_SESSION: "1".repeat(80),
  };

  it("adds TELEGRAM_CHAT_DENYLIST to the built-in entry", () => {
    const config = loadConfig({ ...base, TELEGRAM_CHAT_DENYLIST: "@BotFather, -1001234 me" });
    assert.deepEqual(config.chatDenylist, ["777000", "489000", "93372553", "@BotFather", "-1001234", "me"]);
    assert.throws(
      () => loadConfig({ ...base, TELEGRAM_CHAT_DENYLIST: "@BotFather, +15551234567" }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        assert.match(message, /TELEGRAM_CHAT_DENYLIST/);
        assert.doesNotMatch(message, /15551234567/);
        return true;
      },
    );
  });

  it("leaves writes off unless they are switched on with an allowlist", () => {
    assert.equal(loadConfig(base).writes, undefined);
    assert.equal(loadConfig({ ...base, TELEGRAM_ENABLE_WRITES: "0" }).writes, undefined);
    // A placeholder the plugin host did not fill in is not a yes.
    assert.equal(loadConfig({ ...base, TELEGRAM_ENABLE_WRITES: "${TELEGRAM_ENABLE_WRITES}" }).writes, undefined);
    // An allowlist alone does not switch writes on.
    assert.equal(loadConfig({ ...base, TELEGRAM_SEND_ALLOWLIST: "me" }).writes, undefined);

    assert.throws(() => loadConfig({ ...base, TELEGRAM_ENABLE_WRITES: "1" }), /TELEGRAM_SEND_ALLOWLIST/);
    assert.throws(
      () => loadConfig({ ...base, TELEGRAM_ENABLE_WRITES: "1", TELEGRAM_SEND_ALLOWLIST: "${TELEGRAM_SEND_ALLOWLIST}" }),
      /TELEGRAM_SEND_ALLOWLIST/,
    );
    assert.throws(() => loadConfig({ ...base, TELEGRAM_ENABLE_WRITES: "1", TELEGRAM_SEND_ALLOWLIST: " , " }), /names no chat/);
    assert.throws(() => loadConfig({ ...base, TELEGRAM_ENABLE_WRITES: "maybe" }), /TELEGRAM_ENABLE_WRITES must be 1 or 0/);

    assert.deepEqual(loadConfig({ ...base, TELEGRAM_ENABLE_WRITES: "1", TELEGRAM_SEND_ALLOWLIST: "me, @grace_hopper" }).writes, {
      allowlist: ["me", "@grace_hopper"],
      maxSendsPerHour: 20,
      requireHumanConfirm: false,
    });
    assert.deepEqual(
      loadConfig({
        ...base,
        TELEGRAM_ENABLE_WRITES: "true",
        TELEGRAM_SEND_ALLOWLIST: "*",
        TELEGRAM_MAX_SENDS_PER_HOUR: "5",
        TELEGRAM_REQUIRE_HUMAN_CONFIRM: "1",
      }).writes,
      { allowlist: "any", maxSendsPerHour: 5, requireHumanConfirm: true },
    );
    assert.throws(
      () => loadConfig({ ...base, TELEGRAM_ENABLE_WRITES: "1", TELEGRAM_SEND_ALLOWLIST: "me", TELEGRAM_MAX_SENDS_PER_HOUR: "0" }),
      /at least 1/,
    );
  });
});
