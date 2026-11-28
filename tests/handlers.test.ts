import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TelegramGateway } from "../src/domain.ts";
import {
  forwardMessage,
  getChannelPosts,
  listDialogs,
  readMessages,
  searchMessages,
  sendMessage,
} from "../src/tools/handlers.ts";
import { FORWARD_MESSAGE_DESCRIPTION, SEND_MESSAGE_DESCRIPTION, toolCatalog } from "../src/tools/register.ts";

function gateway(overrides: Partial<TelegramGateway> = {}): TelegramGateway & { calls: string[] } {
  const calls: string[] = [];
  const base: TelegramGateway = {
    getMe: async () => {
      calls.push("getMe");
      return { id: "7", first_name: "Ada", bot: false, premium: false };
    },
    listDialogs: async (query) => {
      calls.push(`listDialogs:${query.limit}:${query.folder}:${query.query ?? ""}`);
      return { dialogs: [] };
    },
    listUnread: async () => {
      calls.push("listUnread");
      return { dialogs: [] };
    },
    readMessages: async (query) => {
      calls.push(`readMessages:${query.chat}:${query.limit}:${query.offset_id ?? ""}`);
      return { messages: [] };
    },
    searchMessages: async (query) => {
      calls.push(`searchMessages:${query.chat ?? "global"}:${query.query}`);
      return { messages: [] };
    },
    getChatInfo: async () => {
      calls.push("getChatInfo");
      return { id: "1", kind: "user", title: "Ada" };
    },
    listContacts: async () => {
      calls.push("listContacts");
      return { contacts: [], truncated: false };
    },
    resolveUsername: async (username) => {
      calls.push(`resolveUsername:${username}`);
      return { id: "9", kind: "user", title: "Grace", username };
    },
    sendMessage: async (input) => {
      calls.push(`sendMessage:${input.chat}:${input.text}:${input.reply_to ?? ""}`);
      return { id: 4, chat: input.chat, text: input.text, ...(input.reply_to !== undefined ? { reply_to: input.reply_to } : {}) };
    },
    markRead: async (input) => {
      calls.push(`markRead:${input.chat}`);
      return { chat: input.chat, marked: true };
    },
    forwardMessage: async (input) => {
      calls.push(`forwardMessage:${input.from_chat}:${input.to_chat}:${input.message_id}`);
      return { id: 8, ...input };
    },
    getChannelPosts: async (query) => {
      calls.push(`getChannelPosts:${query.channel}`);
      return { messages: [] };
    },
  };
  return { ...base, ...overrides, calls };
}

describe("tool handlers", () => {
  it("lists the requested tools and warns before send and forward", () => {
    const names = toolCatalog.map((tool) => tool.name);
    assert.deepEqual(names, [
      "get_me",
      "list_dialogs",
      "list_unread",
      "read_messages",
      "search_messages",
      "get_chat_info",
      "list_contacts",
      "resolve_username",
      "send_message",
      "mark_read",
      "forward_message",
      "get_channel_posts",
    ]);
    assert.match(SEND_MESSAGE_DESCRIPTION, /confirm with the user/i);
    assert.match(SEND_MESSAGE_DESCRIPTION, /dry_run defaults to true/i);
    assert.match(FORWARD_MESSAGE_DESCRIPTION, /dry_run defaults to true/i);
    const send = toolCatalog.find((tool) => tool.name === "send_message");
    const forward = toolCatalog.find((tool) => tool.name === "forward_message");
    assert.equal(send?.annotations.readOnlyHint, false);
    assert.equal(forward?.annotations.destructiveHint, true);
    assert.equal(toolCatalog.find((tool) => tool.name === "read_messages")?.annotations.readOnlyHint, true);
  });

  it("does not send until dry_run is false", async () => {
    const client = gateway();
    const draft = await sendMessage(client, { chat: "me", text: "  hello  ", reply_to: 3 });
    assert.equal(draft.ok, true);
    if (!draft.ok) return;
    assert.deepEqual(draft.data, {
      dry_run: true,
      sent: false,
      draft: { chat: "me", text: "hello", parse_mode: "plain", reply_to: 3 },
      confirmation: expectConfirmation(),
    });
    assert.deepEqual(client.calls, []);

    const sent = await sendMessage(client, { chat: "@grace_hopper", text: "hello", dry_run: false });
    assert.equal(sent.ok, true);
    assert.deepEqual(client.calls, ["sendMessage:@grace_hopper:hello:"]);
  });

  it("does not forward until dry_run is false", async () => {
    const client = gateway();
    const draft = await forwardMessage(client, { from_chat: "me", to_chat: "-1005", message_id: 12 });
    assert.equal(draft.ok, true);
    if (draft.ok) {
      const data = draft.data as { dry_run: boolean; forwarded: boolean };
      assert.equal(data.dry_run, true);
      assert.equal(data.forwarded, false);
    }
    assert.deepEqual(client.calls, []);
    const sent = await forwardMessage(client, {
      from_chat: "me",
      to_chat: "-1005",
      message_id: 12,
      dry_run: false,
    });
    assert.equal(sent.ok, true);
    assert.deepEqual(client.calls, ["forwardMessage:me:-1005:12"]);
  });

  it("rejects a bad chat before calling Telegram", async () => {
    const client = gateway();
    const result = await readMessages(client, { chat: "not a chat", limit: 10 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "INVALID_INPUT");
    assert.deepEqual(client.calls, []);
  });

  it("clamps the page size and passes chat search separately from global search", async () => {
    const client = gateway();
    await listDialogs(client, { limit: 100, folder: "archived", query: "News" });
    assert.deepEqual(client.calls, ["listDialogs:100:archived:News"]);
    client.calls.length = 0;
    const tooBig = await readMessages(client, { chat: "me", limit: 500 });
    assert.equal(tooBig.ok, false);
    await searchMessages(client, { query: "invoice" });
    await searchMessages(client, { query: "invoice", chat: "me" });
    assert.deepEqual(client.calls, ["searchMessages:global:invoice", "searchMessages:me:invoice"]);
  });

  it("returns gateway failures without throwing", async () => {
    const client = gateway({
      getChannelPosts: async () => {
        throw Object.assign(new Error("wait"), { errorMessage: "FLOOD_WAIT_23", seconds: 23, name: "FloodWaitError" });
      },
    });
    const result = await getChannelPosts(client, { channel: "@durov" });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "FLOOD_WAIT");
      assert.equal(result.error.retry_after_seconds, 23);
      assert.doesNotMatch(result.error.message, /session|api_hash/i);
    }
  });
});

function expectConfirmation(): string {
  return "Not sent. Show this exact recipient and text to the user. Call send_message again with dry_run set to false only after they confirm this draft.";
}
