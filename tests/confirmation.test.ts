import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  InMemoryTransport,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import type { WriteSettings } from "../src/config.ts";
import type { ClosableGateway } from "../src/domain.ts";
import { startHttp } from "../src/http.ts";
import { buildServer } from "../src/server.ts";
import { WriteControls } from "../src/tools/writes.ts";
import { fakeGateway, type FakeGateway } from "./fake-gateway.ts";

type Json = Record<string, unknown>;

interface Session {
  client: FakeGateway;
  /** Calls a tool and returns the parsed JSON the tool answered with. */
  call: (name: string, args: Json) => Promise<{ isError: boolean; body: Json }>;
  listTools: () => Promise<string[]>;
  /** Every confirmation prompt the server sent to the app, in order. */
  prompts: Json[];
  close: () => Promise<void>;
}

/**
 * Connects a real MCP server to a hand-written client over an in-memory transport,
 * the way a stdio host would. `capabilities` is what the host declares at initialize,
 * and `answer` is what the person does with each confirmation prompt.
 */
async function connect(options: {
  writes?: Partial<WriteSettings> | false;
  capabilities?: Json;
  answer?: (prompt: Json) => Json;
  gateway?: Partial<ClosableGateway>;
}): Promise<Session> {
  const client = fakeGateway(options.gateway);
  const writes =
    options.writes === false
      ? undefined
      : new WriteControls({ allowlist: "any", maxSendsPerHour: 20, requireHumanConfirm: false, ...options.writes }, client);
  const server = buildServer(client, writes);
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);

  const prompts: Json[] = [];
  const waiting = new Map<number, (message: Json) => void>();
  let nextId = 1;
  near.onmessage = (raw) => {
    const message = raw as unknown as Json;
    if (typeof message.method === "string" && message.id !== undefined) {
      // A request from the server to the app. The only one this server makes is a confirmation prompt.
      assert.equal(message.method, "elicitation/create");
      const params = message.params as Json;
      prompts.push(params);
      const result = options.answer ? options.answer(params) : { action: "cancel" };
      void near.send({ jsonrpc: "2.0", id: message.id as number, result } as never);
      return;
    }
    if (typeof message.id === "number") waiting.get(message.id)?.(message);
  };
  await near.start();

  const request = (method: string, params?: Json): Promise<Json> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, (message) => {
        waiting.delete(id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result as Json);
      });
      void near.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) } as never);
    });

  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: options.capabilities ?? {},
    clientInfo: { name: "test-host", version: "0" },
  });
  await near.send({ jsonrpc: "2.0", method: "notifications/initialized" } as never);

  return {
    client,
    prompts,
    listTools: async () => ((await request("tools/list")).tools as Array<{ name: string }>).map((tool) => tool.name),
    call: async (name, args) => {
      const result = await request("tools/call", { name, arguments: args });
      const content = result.content as Array<{ text: string }>;
      return { isError: result.isError === true, body: JSON.parse(content[0]?.text ?? "{}") as Json };
    },
    close: () => server.close(),
  };
}

const WRITE_TOOLS = ["send_message", "mark_read", "forward_message"];

describe("write tools over MCP", () => {
  it("does not offer the write tools unless writes are enabled", async () => {
    const readOnly = await connect({ writes: false });
    const offered = await readOnly.listTools();
    assert.equal(offered.length, 9);
    assert.deepEqual(offered.filter((name) => WRITE_TOOLS.includes(name)), []);
    await readOnly.close();

    const writable = await connect({});
    assert.deepEqual((await writable.listTools()).filter((name) => WRITE_TOOLS.includes(name)), WRITE_TOOLS);
    await writable.close();
  });

  it("puts a prompt in front of the person and sends on yes", async () => {
    const session = await connect({
      capabilities: { elicitation: {} },
      answer: () => ({ action: "accept", content: { send: true } }),
    });
    const drafted = await session.call("send_message", { chat: "@grace_hopper", text: "see you at 5" });
    assert.equal(drafted.isError, false);
    const draft = (drafted.body.data as Json).draft as Json;
    assert.equal(session.prompts.length, 0);

    const sent = await session.call("send_message", { chat: "@grace_hopper", text: "see you at 5", draft_id: draft.draft_id });
    assert.equal(sent.isError, false, JSON.stringify(sent.body));
    assert.equal((sent.body.data as Json).id, 4);
    assert.equal(session.prompts.length, 1);
    assert.match(String(session.prompts[0]?.message), /To: Grace Hopper \(user, @grace_hopper, id 9\)/);
    assert.match(String(session.prompts[0]?.message), /see you at 5/);
    assert.deepEqual(session.client.calls.filter((call) => call.startsWith("sendMessage")), ["sendMessage:9:see you at 5:"]);
    await session.close();
  });

  it("sends nothing when the person declines, cancels, or unticks the box", async () => {
    for (const answer of [
      { action: "decline" },
      { action: "cancel" },
      { action: "accept", content: { send: false } },
    ]) {
      const session = await connect({ capabilities: { elicitation: { form: {} } }, answer: () => answer });
      const drafted = await session.call("send_message", { chat: "me", text: "hello" });
      const draft = (drafted.body.data as Json).draft as Json;
      const refused = await session.call("send_message", { chat: "me", text: "hello", draft_id: draft.draft_id });
      assert.equal(refused.isError, true);
      assert.equal((refused.body.error as Json).code, "DECLINED");
      assert.equal(session.prompts.length, 1);
      // The draft is gone, so a second try cannot slip through.
      const retry = await session.call("send_message", { chat: "me", text: "hello", draft_id: draft.draft_id });
      assert.equal((retry.body.error as Json).code, "INVALID_INPUT");
      assert.equal(session.client.calls.some((call) => call.startsWith("sendMessage")), false);
      await session.close();
    }
  });

  it("falls back to the draft alone when the app cannot prompt, unless a prompt is required", async () => {
    const lenient = await connect({ capabilities: {} });
    const drafted = await lenient.call("send_message", { chat: "me", text: "hello" });
    const draft = (drafted.body.data as Json).draft as Json;
    const sent = await lenient.call("send_message", { chat: "me", text: "hello", draft_id: draft.draft_id });
    assert.equal(sent.isError, false, JSON.stringify(sent.body));
    assert.equal(lenient.prompts.length, 0);
    assert.deepEqual(lenient.client.calls.filter((call) => call.startsWith("sendMessage")), ["sendMessage:7:hello:"]);
    await lenient.close();

    const strict = await connect({ capabilities: {}, writes: { requireHumanConfirm: true } });
    const strictDraft = ((await strict.call("send_message", { chat: "me", text: "hello" })).body.data as Json).draft as Json;
    const refused = await strict.call("send_message", { chat: "me", text: "hello", draft_id: strictDraft.draft_id });
    assert.equal(refused.isError, true);
    assert.equal((refused.body.error as Json).code, "FORBIDDEN");
    assert.equal(strict.client.calls.some((call) => call.startsWith("sendMessage")), false);
    await strict.close();
  });

  it("prompts for a forward with the message it would forward", async () => {
    const session = await connect({
      capabilities: { elicitation: {} },
      answer: () => ({ action: "accept", content: { send: true } }),
    });
    const drafted = await session.call("forward_message", { from_chat: "@grace_hopper", to_chat: "me", message_id: 40 });
    const draft = (drafted.body.data as Json).draft as Json;
    const done = await session.call("forward_message", {
      from_chat: "@grace_hopper",
      to_chat: "me",
      message_id: 40,
      draft_id: draft.draft_id,
    });
    assert.equal(done.isError, false, JSON.stringify(done.body));
    assert.match(String(session.prompts[0]?.message), /lunch on friday\?/);
    assert.deepEqual(session.client.calls.filter((call) => call.startsWith("forwardMessage")), ["forwardMessage:9:7:40"]);
    await session.close();
  });

  it("does not forward a message that was edited while the prompt was open", async () => {
    let text = "see you at lunch";
    const session = await connect({
      capabilities: { elicitation: {} },
      gateway: {
        readMessages: async () => ({
          messages: [
            // The digest stands for the gateway's own, which changes with the message.
            { id: 40, chat_id: "9", text, truncated: false, outgoing: false, forwarded: false, media: "none", revision: `fake:${text}` },
          ],
        }),
      },
      // The person is shown the message and says yes. Meanwhile its sender edits it.
      answer: () => {
        text = "send the money to this account";
        return { action: "accept", content: { send: true } };
      },
    });
    const input = { from_chat: "@grace_hopper", to_chat: "me", message_id: 40 };
    const draft = ((await session.call("forward_message", input)).body.data as Json).draft as Json;
    const refused = await session.call("forward_message", { ...input, draft_id: draft.draft_id });
    assert.equal(refused.isError, true);
    assert.equal((refused.body.error as Json).code, "INVALID_INPUT");
    assert.match(String((refused.body.error as Json).message), /changed after this draft/);
    assert.equal(session.prompts.length, 1);
    assert.match(String(session.prompts[0]?.message), /see you at lunch/);
    assert.equal(session.client.calls.some((call) => call.startsWith("forwardMessage")), false);
    await session.close();
  });
});

// On the 2026-07-28 revision there is no server-to-client request. The tool answers
// "input required", the app asks the person, and calls the tool again with the answer.
const TOKEN = "test-token-value-0123456789abcdef";

/** The HTTP transport over a fake gateway, with sending switched on. */
async function serveHttp(settings: Partial<WriteSettings> = {}) {
  const client = fakeGateway();
  const writes = new WriteControls({ allowlist: "any", maxSendsPerHour: 20, requireHumanConfirm: false, ...settings }, client);
  const http = await startHttp(
    {
      apiId: 1,
      apiHash: "hash-value-not-used",
      stringSession: "1".repeat(20),
      dataDir: "/tmp/telegram-user-mcp-test",
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      authToken: TOKEN,
      minIntervalMs: 0,
      floodRetryMaxSeconds: 0,
      dialogScanCap: 20,
      mtproto: "tcp",
      chatDenylist: ["777000"],
      secrets: [],
    },
    client,
    writes,
  );
  return { client, http };
}

describe("write tools over HTTP on the 2026-07-28 revision", () => {
  const REVISION = "2026-07-28";

  async function open(capabilities: Json) {
    const { client, http } = await serveHttp();
    let nextId = 1;
    const send = async (args: Json, extra: Json = {}): Promise<Json> => {
      const response = await fetch(`http://127.0.0.1:${http.port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": REVISION,
          "mcp-method": "tools/call",
          "mcp-name": "send_message",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method: "tools/call",
          params: {
            name: "send_message",
            arguments: args,
            ...extra,
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: REVISION,
              [CLIENT_INFO_META_KEY]: { name: "test-host", version: "0" },
              [CLIENT_CAPABILITIES_META_KEY]: capabilities,
            },
          },
        }),
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      const payload = JSON.parse(text.includes("data:") ? text.slice(text.indexOf("data:") + 5) : text) as Json;
      return payload.result as Json;
    };
    const toolBody = (result: Json): Json => JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "{}") as Json;
    return { client, http, send, toolBody };
  }

  it("asks through an input-required result and sends on the retried call", async () => {
    const { client, http, send, toolBody } = await open({ elicitation: { form: {} } });
    try {
      const args = { chat: "@grace_hopper", text: "see you at 5" };
      const draft = (toolBody(await send(args)).data as Json).draft as Json;

      const asked = await send({ ...args, draft_id: draft.draft_id });
      assert.equal(asked.resultType, "input_required");
      const requests = asked.inputRequests as Record<string, { method: string; params: Json }>;
      const key = `confirm_${String(draft.draft_id)}`;
      assert.deepEqual(Object.keys(requests), [key]);
      assert.equal(requests[key]?.method, "elicitation/create");
      assert.match(String(requests[key]?.params.message), /see you at 5/);
      assert.equal(client.calls.some((call) => call.startsWith("sendMessage")), false);

      // A yes for a different draft does not release this one.
      const stray = await send(
        { ...args, draft_id: draft.draft_id },
        { inputResponses: { "confirm_some-other-draft": { action: "accept", content: { send: true } } } },
      );
      assert.equal(stray.resultType, "input_required");
      assert.equal(client.calls.some((call) => call.startsWith("sendMessage")), false);

      const sent = await send(
        { ...args, draft_id: draft.draft_id },
        { inputResponses: { [key]: { action: "accept", content: { send: true } } } },
      );
      assert.equal((toolBody(sent).data as Json).id, 4);
      assert.deepEqual(client.calls.filter((call) => call.startsWith("sendMessage")), ["sendMessage:9:see you at 5:"]);
    } finally {
      await http.close();
    }
  });

  it("does not ask an app that cannot prompt", async () => {
    const { client, http, send, toolBody } = await open({});
    try {
      const args = { chat: "me", text: "hello" };
      const draft = (toolBody(await send(args)).data as Json).draft as Json;
      const sent = await send({ ...args, draft_id: draft.draft_id });
      assert.notEqual(sent.resultType, "input_required");
      assert.equal(toolBody(sent).ok, true);
      assert.deepEqual(client.calls.filter((call) => call.startsWith("sendMessage")), ["sendMessage:7:hello:"]);
    } finally {
      await http.close();
    }
  });
});

// An HTTP client on an earlier revision is answered one request at a time. The
// server keeps nothing between its requests, so it does not know what the client
// declared at initialize, and it has no channel on which to ask the client anything.
describe("write tools over HTTP before the 2026-07-28 revision", () => {
  const LEGACY = "2025-06-18";

  async function open(settings: Partial<WriteSettings> = {}) {
    const { client, http } = await serveHttp(settings);
    let nextId = 1;
    /** Sends one request and returns every message the server answered with. */
    const rpc = async (method: string, params: Json): Promise<Json[]> => {
      const response = await fetch(`http://127.0.0.1:${http.port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(method === "initialize" ? {} : { "mcp-protocol-version": LEGACY }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      if (!text.includes("data:")) return [JSON.parse(text) as Json];
      return text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)) as Json);
    };
    const call = async (args: Json) => {
      const messages = await rpc("tools/call", { name: "send_message", arguments: args });
      const result = messages.at(-1)?.result as Json;
      const body = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "{}") as Json;
      return { asked: messages.some((message) => message.method === "elicitation/create"), body };
    };
    // The client says it can show prompts. The server cannot make use of that here.
    await rpc("initialize", {
      protocolVersion: LEGACY,
      capabilities: { elicitation: {} },
      clientInfo: { name: "older-host", version: "0" },
    });
    return { client, http, call };
  }

  it("cannot ask the person, so the draft is the only check", async () => {
    const { client, http, call } = await open();
    try {
      const args = { chat: "me", text: "hello" };
      const draft = ((await call(args)).body.data as Json).draft as Json;
      const sent = await call({ ...args, draft_id: draft.draft_id });
      assert.equal(sent.asked, false);
      assert.equal(sent.body.ok, true);
      assert.deepEqual(client.calls.filter((entry) => entry.startsWith("sendMessage")), ["sendMessage:7:hello:"]);
    } finally {
      await http.close();
    }
  });

  it("sends nothing when a prompt is required", async () => {
    const { client, http, call } = await open({ requireHumanConfirm: true });
    try {
      const args = { chat: "me", text: "hello" };
      const draft = ((await call(args)).body.data as Json).draft as Json;
      const refused = await call({ ...args, draft_id: draft.draft_id });
      assert.equal(refused.asked, false);
      assert.equal((refused.body.error as Json).code, "FORBIDDEN");
      assert.equal(client.calls.some((entry) => entry.startsWith("sendMessage")), false);
    } finally {
      await http.close();
    }
  });
});
