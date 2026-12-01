import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { guardChats } from "../src/chat-guard.ts";
import type { WriteSettings } from "../src/config.ts";
import type { ClosableGateway, MessageSummary } from "../src/domain.ts";
import {
  forwardMessage,
  getChannelPosts,
  isConfirmationRequest,
  listDialogs,
  markRead,
  readMessages,
  searchMessages,
  sendMessage,
  type HandlerResult,
  type HumanConfirmation,
  type WriteContext,
} from "../src/tools/handlers.ts";
import { FORWARD_MESSAGE_DESCRIPTION, SEND_MESSAGE_DESCRIPTION, toolCatalog } from "../src/tools/register.ts";
import { WriteControls, type WriteAuditEntry } from "../src/tools/writes.ts";
import { fakeGateway, type FakeGateway } from "./fake-gateway.ts";

const NO_PROMPT: HumanConfirmation = { available: false, answer: () => "none" };

/** Write controls over a fake gateway, with a clock the test moves and the audit log captured. */
function writing(
  settings: Partial<WriteSettings> = {},
  human: HumanConfirmation = NO_PROMPT,
  overrides: Partial<ClosableGateway> = {},
): { client: FakeGateway; context: WriteContext; audit: WriteAuditEntry[]; clock: { now: number } } {
  const client = fakeGateway(overrides);
  const audit: WriteAuditEntry[] = [];
  const clock = { now: 1_000_000 };
  const writes = new WriteControls(
    { allowlist: "any", maxSendsPerHour: 20, requireHumanConfirm: false, ...settings },
    client,
    { audit: (entry) => audit.push(entry), now: () => clock.now },
  );
  return { client, context: { writes, human }, audit, clock };
}

/** The data of a successful tool result, or a failed assertion. */
function data(result: HandlerResult): Record<string, unknown> {
  assert.ok(!isConfirmationRequest(result), "expected a result, got a confirmation request");
  assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return (result as { data: Record<string, unknown> }).data;
}

/** The error code of a failed tool result, or a failed assertion. */
function errorCode(result: HandlerResult): string {
  assert.ok(!isConfirmationRequest(result), "expected a failure, got a confirmation request");
  assert.equal(result.ok, false);
  return result.ok ? "" : result.error.code;
}

async function draftOf(
  client: FakeGateway,
  context: WriteContext,
  input: { chat: string; text: string; reply_to?: number },
): Promise<string> {
  const draft = data(await sendMessage(client, input, context)).draft as { draft_id: string };
  return draft.draft_id;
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
    assert.match(SEND_MESSAGE_DESCRIPTION, /wait for an explicit yes/i);
    assert.match(SEND_MESSAGE_DESCRIPTION, /without draft_id, sends nothing/i);
    assert.match(FORWARD_MESSAGE_DESCRIPTION, /without draft_id, forwards nothing/i);
    const send = toolCatalog.find((tool) => tool.name === "send_message");
    const forward = toolCatalog.find((tool) => tool.name === "forward_message");
    assert.equal(send?.annotations.readOnlyHint, false);
    assert.equal(forward?.annotations.destructiveHint, true);
    assert.equal(toolCatalog.find((tool) => tool.name === "read_messages")?.annotations.readOnlyHint, true);
    assert.deepEqual(
      toolCatalog.filter((tool) => tool.write).map((tool) => tool.name),
      ["send_message", "mark_read", "forward_message"],
    );
  });

  it("rejects a bad chat before calling Telegram", async () => {
    const client = fakeGateway();
    const result = await readMessages(client, { chat: "not a chat", limit: 10 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "INVALID_INPUT");
    assert.deepEqual(client.calls, []);
  });

  it("clamps the page size and passes chat search separately from global search", async () => {
    const client = fakeGateway();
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
    const client = fakeGateway({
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

describe("sending", () => {
  it("refuses every write when writes are off", async () => {
    const client = fakeGateway();
    assert.equal(errorCode(await sendMessage(client, { chat: "me", text: "hello" })), "FORBIDDEN");
    assert.equal(errorCode(await forwardMessage(client, { from_chat: "me", to_chat: "me", message_id: 12 })), "FORBIDDEN");
    assert.equal(errorCode(await markRead(client, { chat: "me" })), "FORBIDDEN");
    assert.deepEqual(client.calls, []);
  });

  it("only sends a draft that an earlier call produced", async () => {
    const { client, context, audit } = writing();

    // One call can no longer send, whatever it claims.
    const invented = await sendMessage(client, { chat: "@grace_hopper", text: "hello", draft_id: "made-up" }, context);
    assert.equal(errorCode(invented), "INVALID_INPUT");
    const legacy = data(await sendMessage(client, { chat: "@grace_hopper", text: "hello", dry_run: false }, context));
    assert.equal(legacy.sent, false);

    const first = data(await sendMessage(client, { chat: "@grace_hopper", text: "  hello  ", reply_to: 3 }, context));
    assert.equal(first.sent, false);
    const draft = first.draft as Record<string, unknown>;
    assert.deepEqual(draft.to, { id: "9", title: "Grace Hopper", kind: "user", username: "grace_hopper" });
    assert.equal(draft.text, "hello");
    assert.equal(draft.parse_mode, "plain");
    assert.equal(draft.reply_to, 3);
    assert.equal(draft.expires_in_seconds, 600);
    assert.match(String(first.confirmation), /draft_id/);
    assert.equal(client.calls.some((call) => call.startsWith("sendMessage")), false);

    const sent = data(
      await sendMessage(client, { chat: "@grace_hopper", text: "hello", reply_to: 3, draft_id: draft.draft_id }, context),
    );
    assert.equal(sent.id, 4);
    // The message goes to the chat the draft resolved to, by id.
    assert.deepEqual(client.calls.filter((call) => call.startsWith("sendMessage")), ["sendMessage:9:hello:3"]);
    assert.deepEqual(audit, [{ tool: "send_message", chat_id: "9", message_id: 4 }]);

    // A draft works once.
    const again = await sendMessage(client, { chat: "@grace_hopper", text: "hello", reply_to: 3, draft_id: draft.draft_id }, context);
    assert.equal(errorCode(again), "INVALID_INPUT");
    assert.equal(client.calls.filter((call) => call.startsWith("sendMessage")).length, 1);
  });

  it("discards a draft when the confirming call changes anything", async () => {
    for (const changed of [
      { chat: "@grace_hopper", text: "hello there" },
      { chat: "@team_news", text: "hello" },
      { chat: "@grace_hopper", text: "hello", reply_to: 5 },
      { chat: "@grace_hopper", text: "hello", parse_mode: "html" },
    ]) {
      const { client, context } = writing();
      const draft_id = await draftOf(client, context, { chat: "@grace_hopper", text: "hello" });
      assert.equal(errorCode(await sendMessage(client, { ...changed, draft_id }, context)), "INVALID_INPUT");
      // The original arguments no longer work either: the person has to be asked again.
      assert.equal(errorCode(await sendMessage(client, { chat: "@grace_hopper", text: "hello", draft_id }, context)), "INVALID_INPUT");
      assert.equal(client.calls.some((call) => call.startsWith("sendMessage")), false);
    }

    // Naming the same chat by the id it resolved to is not a change.
    const { client, context } = writing();
    const draft_id = await draftOf(client, context, { chat: "@grace_hopper", text: "hello" });
    data(await sendMessage(client, { chat: "9", text: "hello", draft_id }, context));
  });

  it("expires drafts after ten minutes", async () => {
    const { client, context, clock } = writing();
    const draft_id = await draftOf(client, context, { chat: "me", text: "hello" });
    clock.now += 10 * 60_000;
    assert.equal(errorCode(await sendMessage(client, { chat: "me", text: "hello", draft_id }, context)), "INVALID_INPUT");
    assert.equal(client.calls.some((call) => call.startsWith("sendMessage")), false);
  });

  it("sends only to chats on the allowlist, matched on the resolved id", async () => {
    const { client, context } = writing({ allowlist: ["me", "@Grace_Hopper"] });
    // Not listed: refused before any draft exists.
    assert.equal(errorCode(await sendMessage(client, { chat: "@team_news", text: "hello" }, context)), "FORBIDDEN");
    assert.equal(errorCode(await sendMessage(client, { chat: "-1005", text: "hello" }, context)), "FORBIDDEN");
    // Listed by username, addressed by id, by another spelling of the id, and as self.
    data(await sendMessage(client, { chat: "9", text: "hello" }, context));
    data(await sendMessage(client, { chat: "009", text: "hello" }, context));
    data(await sendMessage(client, { chat: "self", text: "hello" }, context));
    assert.equal(errorCode(await forwardMessage(client, { from_chat: "me", to_chat: "@team_news", message_id: 12 }, context)), "FORBIDDEN");
    assert.equal(client.calls.some((call) => call.startsWith("sendMessage") || call.startsWith("forwardMessage")), false);

    // An entry that matches nothing stops all sending instead of being skipped.
    const broken = writing({ allowlist: ["me", "@nobody_here"] });
    assert.equal(errorCode(await sendMessage(broken.client, { chat: "me", text: "hello" }, broken.context)), "CONFIG");
  });

  it("caps sends per hour", async () => {
    const { client, context, clock } = writing({ maxSendsPerHour: 2 });
    for (const text of ["one", "two"]) {
      const draft_id = await draftOf(client, context, { chat: "me", text });
      data(await sendMessage(client, { chat: "me", text, draft_id }, context));
    }
    const draft_id = await draftOf(client, context, { chat: "me", text: "three" });
    const refused = await sendMessage(client, { chat: "me", text: "three", draft_id }, context);
    assert.equal(errorCode(refused), "WRITE_LIMIT");
    assert.ok(!isConfirmationRequest(refused) && !refused.ok && (refused.error.retry_after_seconds ?? 0) > 0);
    assert.equal(client.calls.filter((call) => call.startsWith("sendMessage")).length, 2);

    // The draft survives the refusal, and an hour later there is room again.
    clock.now += 9 * 60_000;
    assert.equal(errorCode(await sendMessage(client, { chat: "me", text: "three", draft_id }, context)), "WRITE_LIMIT");
    clock.now += 52 * 60_000;
    const later = await draftOf(client, context, { chat: "me", text: "four" });
    data(await sendMessage(client, { chat: "me", text: "four", draft_id: later }, context));
  });

  it("asks the person when the app can, and sends only on a yes", async () => {
    const answers = new Map<string, "accepted" | "declined">();
    const human: HumanConfirmation = { available: true, answer: (key) => answers.get(key) ?? "none" };
    const { client, context, audit } = writing({}, human);
    const draft_id = await draftOf(client, context, { chat: "@grace_hopper", text: "see you at 5" });

    const asked = await sendMessage(client, { chat: "@grace_hopper", text: "see you at 5", draft_id }, context);
    assert.ok(isConfirmationRequest(asked));
    assert.equal(asked.confirm.key, `confirm_${draft_id}`);
    assert.match(asked.confirm.message, /To: Grace Hopper \(user, @grace_hopper, id 9\)/);
    assert.match(asked.confirm.message, /see you at 5/);
    assert.equal(client.calls.some((call) => call.startsWith("sendMessage")), false);

    // An approval for some other draft is not an approval for this one.
    answers.set("confirm_another-draft", "accepted");
    assert.ok(isConfirmationRequest(await sendMessage(client, { chat: "@grace_hopper", text: "see you at 5", draft_id }, context)));

    answers.set(asked.confirm.key, "accepted");
    data(await sendMessage(client, { chat: "@grace_hopper", text: "see you at 5", draft_id }, context));
    assert.deepEqual(client.calls.filter((call) => call.startsWith("sendMessage")), ["sendMessage:9:see you at 5:"]);
    assert.equal(audit.length, 1);

    const declinedDraft = await draftOf(client, context, { chat: "me", text: "never mind" });
    answers.set(`confirm_${declinedDraft}`, "declined");
    assert.equal(errorCode(await sendMessage(client, { chat: "me", text: "never mind", draft_id: declinedDraft }, context)), "DECLINED");
    answers.set(`confirm_${declinedDraft}`, "accepted");
    assert.equal(errorCode(await sendMessage(client, { chat: "me", text: "never mind", draft_id: declinedDraft }, context)), "INVALID_INPUT");
    assert.equal(client.calls.filter((call) => call.startsWith("sendMessage")).length, 1);
  });

  it("honours a no even when the app said it could not ask", async () => {
    const answers = new Map<string, "accepted" | "declined">();
    const human: HumanConfirmation = { available: false, answer: (key) => answers.get(key) ?? "none" };
    const { client, context } = writing({}, human);
    const draft_id = await draftOf(client, context, { chat: "me", text: "hello" });
    answers.set(`confirm_${draft_id}`, "declined");
    assert.equal(errorCode(await sendMessage(client, { chat: "me", text: "hello", draft_id }, context)), "DECLINED");
    // The draft is gone with the no.
    answers.clear();
    assert.equal(errorCode(await sendMessage(client, { chat: "me", text: "hello", draft_id }, context)), "INVALID_INPUT");
    assert.equal(client.calls.some((call) => call.startsWith("sendMessage")), false);
  });

  it("can be set to refuse when the app cannot ask the person", async () => {
    const { client, context } = writing({ requireHumanConfirm: true });
    const draft_id = await draftOf(client, context, { chat: "me", text: "hello" });
    const refused = await sendMessage(client, { chat: "me", text: "hello", draft_id }, context);
    assert.equal(errorCode(refused), "FORBIDDEN");
    assert.ok(!isConfirmationRequest(refused) && !refused.ok && /TELEGRAM_REQUIRE_HUMAN_CONFIRM/.test(refused.error.message));
    assert.equal(client.calls.some((call) => call.startsWith("sendMessage")), false);
  });

  it("forwards a drafted message and shows what it is", async () => {
    const { client, context, audit } = writing({ allowlist: ["me"] });
    const first = data(await forwardMessage(client, { from_chat: "@grace_hopper", to_chat: "me", message_id: 40 }, context));
    assert.equal(first.forwarded, false);
    const draft = first.draft as Record<string, unknown>;
    assert.deepEqual(draft.from, { id: "9", title: "Grace Hopper", kind: "user", username: "grace_hopper" });
    assert.deepEqual(draft.to, { id: "7", title: "Ada Lovelace", kind: "user" });
    assert.deepEqual(draft.message, {
      id: 40,
      text: "lunch on friday?",
      truncated: false,
      media: "none",
      sender_name: "Grace Hopper",
    });
    assert.equal(client.calls.some((call) => call.startsWith("forwardMessage")), false);

    const done = data(
      await forwardMessage(client, { from_chat: "@grace_hopper", to_chat: "me", message_id: 40, draft_id: draft.draft_id }, context),
    );
    assert.equal(done.id, 8);
    assert.deepEqual(client.calls.filter((call) => call.startsWith("forwardMessage")), ["forwardMessage:9:7:40"]);
    assert.deepEqual(audit, [{ tool: "forward_message", from_chat_id: "9", chat_id: "7", message_id: 8 }]);

    // A message id that is not in the chat never becomes a draft.
    assert.equal(errorCode(await forwardMessage(client, { from_chat: "@grace_hopper", to_chat: "me", message_id: 39 }, context)), "NOT_FOUND");
    // A send draft cannot be spent as a forward.
    const sendDraft = await draftOf(client, context, { chat: "me", text: "hello" });
    assert.equal(
      errorCode(await forwardMessage(client, { from_chat: "@grace_hopper", to_chat: "me", message_id: 40, draft_id: sendDraft }, context)),
      "INVALID_INPUT",
    );
  });

  it("does not forward a message that changed after the draft", async () => {
    // What the tools show of the message is the same before and after. The change
    // is in a part the summary leaves out, so only the digest that the gateway
    // takes from the raw message tells the two apart.
    let revision = "as-drafted";
    const asked: Array<boolean | undefined> = [];
    const current = (): MessageSummary => ({
      id: 40,
      chat_id: "9",
      text: "see you at lunch",
      truncated: false,
      outgoing: false,
      forwarded: false,
      media: "photo",
      revision,
    });
    const { client, context } = writing({}, NO_PROMPT, {
      readMessages: async (query) => {
        asked.push(query.revisions);
        return { messages: [current()] };
      },
    });
    const input = { from_chat: "9", to_chat: "me", message_id: 40 };
    const first = data(await forwardMessage(client, input, context));
    const { draft_id } = first.draft as { draft_id: string };
    // The digest is for the server. The draft the model sees does not carry it.
    assert.equal(JSON.stringify(first).includes("as-drafted"), false);

    revision = "after-an-edit";
    const refused = await forwardMessage(client, { ...input, draft_id }, context);
    assert.equal(errorCode(refused), "INVALID_INPUT");
    assert.ok(!isConfirmationRequest(refused) && !refused.ok && /changed after this draft/.test(refused.error.message));

    // The draft went with the refusal, so a message that changes back does not revive it.
    revision = "as-drafted";
    assert.equal(errorCode(await forwardMessage(client, { ...input, draft_id }, context)), "INVALID_INPUT");
    assert.equal(client.calls.some((call) => call.startsWith("forwardMessage")), false);
    // Both reads asked the gateway for the digest.
    assert.deepEqual(asked, [true, true]);
  });

  it("drafts no forward for a message that comes back without a digest", async () => {
    const { client, context } = writing({}, NO_PROMPT, {
      readMessages: async () => ({
        messages: [{ id: 40, chat_id: "9", text: "hi", truncated: false, outgoing: false, forwarded: false, media: "none" }],
      }),
    });
    const refused = await forwardMessage(client, { from_chat: "9", to_chat: "me", message_id: 40 }, context);
    assert.equal(errorCode(refused), "TELEGRAM");
    assert.equal(client.calls.some((call) => call.startsWith("forwardMessage")), false);
  });

  it("does not ask for the digest on an ordinary read, whatever the arguments say", async () => {
    const asked: object[] = [];
    const client = fakeGateway({
      readMessages: async (query) => {
        asked.push(query);
        return { messages: [] };
      },
    });
    await readMessages(client, { chat: "9" });
    await readMessages(client, { chat: "9", revisions: true });
    assert.equal(asked.length, 2);
    for (const query of asked) assert.equal("revisions" in query, false);
  });

  it("shows the forwarded message in the confirmation prompt", async () => {
    const human: HumanConfirmation = { available: true, answer: () => "none" };
    const { client, context } = writing({}, human);
    const first = data(await forwardMessage(client, { from_chat: "9", to_chat: "me", message_id: 41 }, context));
    const { draft_id } = first.draft as { draft_id: string };
    const asked = await forwardMessage(client, { from_chat: "9", to_chat: "me", message_id: 41, draft_id }, context);
    assert.ok(isConfirmationRequest(asked));
    assert.match(asked.confirm.message, /From chat: Grace Hopper/);
    assert.match(asked.confirm.message, /To: Ada Lovelace/);
    assert.match(asked.confirm.message, /Message 41/);
    assert.match(asked.confirm.message, /\[photo\]/);
  });

  it("marks a chat read and records it", async () => {
    const { client, context, audit } = writing();
    data(await markRead(client, { chat: "@grace_hopper" }, context));
    assert.deepEqual(client.calls, ["markRead:@grace_hopper"]);
    assert.deepEqual(audit, [{ tool: "mark_read", chat: "@grace_hopper" }]);
  });

  it("marks read the chat a name resolves to, and refuses a listed one", async () => {
    const { client, context, audit } = writing();
    const guarded = guardChats(client, ["777000", "93372553"]);
    data(await markRead(guarded, { chat: "@grace_hopper" }, context));
    assert.deepEqual(client.calls, ["getChatInfo:@grace_hopper", "markRead:9"]);
    assert.deepEqual(audit, [{ tool: "mark_read", chat: "9" }]);

    for (const chat of ["777000", "-777000", "@BotFather"]) {
      assert.equal(errorCode(await markRead(guarded, { chat }, context)), "FORBIDDEN", chat);
    }
    assert.equal(client.calls.filter((call) => call.startsWith("markRead")).length, 1);
    assert.equal(audit.length, 1);
  });
});
