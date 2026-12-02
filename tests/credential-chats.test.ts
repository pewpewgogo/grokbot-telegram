// The chats that hold credentials are blocked without being listed: Telegram's
// service chat, Verification Codes, and BotFather.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { guardChats } from "../src/chat-guard.ts";
import { loadConfig } from "../src/config.ts";
import type { DialogSummary, MessageSummary } from "../src/domain.ts";
import { fakeGateway } from "./fake-gateway.ts";

const VERIFICATION_CODES = "489000";
const BOTFATHER = "93372553";

const forbidden = (err: unknown): boolean => (err as { code?: string }).code === "FORBIDDEN";

const base = {
  TELEGRAM_API_ID: "123",
  TELEGRAM_API_HASH: "a".repeat(32),
  TELEGRAM_STRING_SESSION: "1".repeat(80),
};

function hit(id: number, chat_id: string, text: string): MessageSummary {
  return { id, text, truncated: false, outgoing: false, forwarded: false, media: "none", chat_id };
}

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

describe("chats that hold credentials", () => {
  it("are on the deny list with nothing configured, and a configured list only adds to them", () => {
    assert.deepEqual(loadConfig(base).chatDenylist, ["777000", VERIFICATION_CODES, BOTFATHER]);
    assert.deepEqual(loadConfig({ ...base, TELEGRAM_CHAT_DENYLIST: "-1001234" }).chatDenylist, [
      "777000",
      VERIFICATION_CODES,
      BOTFATHER,
      "-1001234",
    ]);
  });

  it("cannot be read, searched, or written to by id, however the id is written", async () => {
    const inner = fakeGateway();
    const guarded = guardChats(inner, loadConfig(base).chatDenylist);
    for (const chat of [VERIFICATION_CODES, `0${VERIFICATION_CODES}`, `-${VERIFICATION_CODES}`, BOTFATHER, `0${BOTFATHER}`]) {
      await assert.rejects(() => guarded.readMessages({ chat, limit: 5 }), forbidden, chat);
      await assert.rejects(() => guarded.searchMessages({ chat, query: "token", limit: 5 }), forbidden, chat);
      await assert.rejects(() => guarded.getChatInfo(chat), forbidden, chat);
      await assert.rejects(() => guarded.markRead({ chat }), forbidden, chat);
      await assert.rejects(() => guarded.sendMessage({ chat, text: "/token", parse_mode: "plain" }), forbidden, chat);
      await assert.rejects(() => guarded.forwardMessage({ from_chat: chat, to_chat: "me", message_id: 1 }), forbidden, chat);
    }
    // Refused on the id alone: nothing was read or sent, and only `me` was looked up.
    assert.deepEqual(inner.calls.filter((call) => call !== "getChatInfo:me"), []);
  });

  it("refuses BotFather by username, although the list holds only its id", async () => {
    const token = "Use this token to access the HTTP API: 123456:AAExampleExampleExample";
    const inner = fakeGateway({ readMessages: async () => ({ messages: [hit(5, BOTFATHER, token)] }) });
    const guarded = guardChats(inner, loadConfig(base).chatDenylist);
    for (const chat of ["@BotFather", "botfather"]) {
      await assert.rejects(() => guarded.readMessages({ chat, limit: 5 }), forbidden, chat);
      await assert.rejects(() => guarded.getChatInfo(chat), forbidden, chat);
      await assert.rejects(() => guarded.sendMessage({ chat, text: "/token", parse_mode: "plain" }), forbidden, chat);
    }
    assert.equal(inner.calls.some((call) => call.startsWith("sendMessage")), false);
  });

  it("show no preview in the chat list and no hits in a global search", async () => {
    const codes = "Your Example login code is 918273";
    const token = "Use this token to access the HTTP API: 123456:AAExampleExampleExample";
    const inner = fakeGateway({
      listDialogs: async () => ({
        dialogs: [dialog(VERIFICATION_CODES, "Verification Codes"), dialog(BOTFATHER, "BotFather"), dialog("9", "Grace Hopper")],
      }),
      searchMessages: async () => ({
        messages: [hit(1, VERIFICATION_CODES, codes), hit(2, BOTFATHER, token), hit(3, "9", "the code review")],
      }),
    });
    const guarded = guardChats(inner, loadConfig(base).chatDenylist);

    const dialogs = await guarded.listDialogs({ limit: 30, folder: "all" });
    assert.deepEqual(
      dialogs.dialogs.map((entry) => [entry.id, entry.restricted === true, entry.last_message === undefined]),
      [
        [VERIFICATION_CODES, true, true],
        [BOTFATHER, true, true],
        ["9", false, false],
      ],
    );

    const found = await guarded.searchMessages({ query: "code", limit: 30 });
    assert.deepEqual(found.messages.map((entry) => entry.text), ["the code review"]);
    const shown = JSON.stringify([dialogs, found]);
    assert.equal(shown.includes("918273"), false);
    assert.equal(shown.includes("AAExample"), false);
  });
});
