// The whole server with a pretend Telegram behind it, for tests of the login tools.
//
// `createRuntime` builds everything the real process builds: the config, the
// session store, the account, the login service, the deny list, the write
// controls and the wiring between them. Only its two connections to Telegram are
// replaced, by `World` below. A hand-written MCP host then calls the tools the
// way a model does, with nothing but a tool name and arguments, and answers
// forms the way a person does.
//
// Nothing here opens a network connection, and every credential is made up.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  InMemoryTransport,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import type { AccountProfile, ChatInfo } from "../src/domain.ts";
import { TelegramToolError } from "../src/errors.ts";
import { startHttp, type HttpHandle } from "../src/http.ts";
import type { LoginClient, LoginConnector, QrExport, SendCodeOutcome, SignInOutcome } from "../src/login/client.ts";
import type { GatewayCredentials, SessionGateway } from "../src/mtproto/gateway.ts";
import { createRuntime, type Runtime } from "../src/runtime.ts";
import { buildServer } from "../src/server.ts";

export type Json = Record<string, unknown>;

export const API_HASH = "a".repeat(32);
export const OWNER: AccountProfile = { id: "111", first_name: "Owner", bot: false, premium: false };
export const OTHER: AccountProfile = { id: "222", first_name: "Mallory", bot: false, premium: false };
export const OWNER_SESSION = `SESSION-OWNER-${"A".repeat(40)}`;
export const OTHER_SESSION = `SESSION-OTHER-${"B".repeat(40)}`;
export const OWNER_PHONE = "+15550000001";
export const OTHER_PHONE = "+15550000002";
export const HTTP_TOKEN = "rig-token-0123456789abcdef0123456789";

/** Credentials in the environment, the way a filled-in plugin setup passes them. */
export const API_ENV = { TELEGRAM_API_ID: "12345", TELEGRAM_API_HASH: API_HASH };
/** The owner's switch for the tools that sign in and log out. */
export const LOGIN_TOOLS_ON = { TELEGRAM_ENABLE_LOGIN_TOOLS: "1" };
/** The owner's say-so for typing the code, the password and the api_hash into the chat on an app without forms. */
export const SECRETS_IN_CHAT = { TELEGRAM_LOGIN_SECRETS_IN_CHAT: "1" };
/** The owner's say-so for a logout and a sign-in on an app that cannot ask the person first. */
export const NO_PROMPT_OK = { TELEGRAM_LOGIN_WITHOUT_PROMPT: "1" };
/** What a machine that is about to sign in from the chat is started with. */
export const LOGIN_ENV: Record<string, string> = { ...API_ENV, ...LOGIN_TOOLS_ON };

/** An error shaped like the ones the Telegram library throws. */
export function rpcError(errorMessage: string, seconds?: number): Error {
  const err = new Error(errorMessage) as Error & { errorMessage: string; seconds?: number };
  err.errorMessage = errorMessage;
  if (seconds !== undefined) err.seconds = seconds;
  return err;
}

interface Login {
  account: AccountProfile;
  session: string;
  password?: string;
  hint?: string;
}

/** Telegram's side of things. */
export class World {
  /** Sessions Telegram accepts, and the account each belongs to. */
  readonly sessions = new Map<string, AccountProfile>();
  /** Sessions ended with auth.LogOut. */
  readonly revoked: string[] = [];
  /** Every message sent, with the account that sent it. */
  readonly sent: Array<{ from: string; chat: string; text: string }> = [];
  /** Every login call that reached Telegram, in order. */
  readonly calls: string[] = [];
  /** What Telegram expects for a phone number. */
  readonly phones = new Map<string, Login & { code: string }>();
  private accepted: Login | undefined;
  private readonly scanWatchers = new Set<() => void>();
  /** Seconds a QR token lives. */
  qrTtlSeconds = 30;
  /** When true, auth.LogOut does not reach Telegram. */
  logoutFails = false;
  /** When true, a login connection cannot log its own new authorization out either. */
  revokeFails = false;
  /** Scripted failures. Each runs just before Telegram would answer. */
  onSendCode: ((phone: string) => void) | undefined;
  onSignIn: ((code: string) => void) | undefined;
  onCheckPassword: ((password: string) => void) | undefined;
  onExportQr: (() => void) | undefined;
  /** Runs before the messaging connection answers "who am I". */
  onGetMe: (() => void) | undefined;
  private tokens = 0;

  /**
   * When set, the QR code on screen is accepted by this account. Setting it is
   * the scan: every connection that is waiting for one is told at once, the way
   * Telegram sends an update.
   */
  get qrAcceptedBy(): Login | undefined {
    return this.accepted;
  }

  set qrAcceptedBy(login: Login | undefined) {
    this.accepted = login;
    if (login) for (const wake of [...this.scanWatchers]) wake();
  }

  /** Calls `wake` when the code is scanned. Returns a function that stops watching. */
  onScan(wake: () => void): () => void {
    this.scanWatchers.add(wake);
    return () => this.scanWatchers.delete(wake);
  }

  count(prefix: string): number {
    return this.calls.filter((call) => call.startsWith(prefix)).length;
  }

  nextToken(): Uint8Array {
    this.tokens += 1;
    return Buffer.from(`qr-token-${this.tokens}-${"t".repeat(20)}`);
  }

  /** The messaging connection. It is whichever account the stored session belongs to. */
  gateway(credentials: () => GatewayCredentials | undefined): SessionGateway {
    const me = (): AccountProfile => {
      const current = credentials();
      if (!current) throw new TelegramToolError("AUTH", "No Telegram session is stored on this machine yet.");
      const account = this.sessions.get(current.stringSession);
      if (!account || this.revoked.includes(current.stringSession)) {
        throw new TelegramToolError("AUTH", "The Telegram session is no longer valid.");
      }
      return account;
    };
    const info = (chat: string): ChatInfo => {
      const self = me();
      if (chat === "me" || chat === "self") return { id: self.id, kind: "user", title: `Saved Messages of ${self.id}` };
      if (/^-?\d+$/.test(chat)) return { id: chat, kind: "user", title: `User ${chat}` };
      throw new TelegramToolError("NOT_FOUND", "No Telegram user, group, or channel uses that username.");
    };
    return {
      getMe: async () => {
        this.onGetMe?.();
        return me();
      },
      listDialogs: async () => (me(), { dialogs: [] }),
      listUnread: async () => (me(), { dialogs: [] }),
      readMessages: async () => (me(), { messages: [] }),
      searchMessages: async () => (me(), { messages: [] }),
      getChatInfo: async (chat) => info(chat),
      listContacts: async () => (me(), { contacts: [], truncated: false }),
      resolveUsername: async (username) => info(`@${username}`),
      sendMessage: async (input) => {
        const self = me();
        this.sent.push({ from: self.id, chat: input.chat, text: input.text });
        return { id: this.sent.length, chat: input.chat, text: input.text };
      },
      markRead: async (input) => (me(), { chat: input.chat, marked: true as const }),
      forwardMessage: async (input) => (me(), { id: 1, ...input }),
      getChannelPosts: async () => (me(), { messages: [] }),
      close: async () => undefined,
      logOut: async () => {
        const current = credentials();
        if (!current) return;
        me();
        if (this.logoutFails) throw new Error("network unreachable");
        this.revoked.push(current.stringSession);
        this.calls.push(`auth.LogOut ${current.stringSession.slice(0, 13)}`);
      },
    };
  }

  /** The login connection. Each login gets a new one. */
  connector(): LoginConnector {
    return {
      connectFresh: async () => {
        this.calls.push("connect");
        return new PretendLogin(this);
      },
    };
  }
}

class PretendLogin implements LoginClient {
  private signed: Login | undefined;
  private awaitingPassword: Login | undefined;
  private token: Uint8Array | undefined;
  private phone: string | undefined;

  constructor(private readonly world: World) {}

  async sendCode(phone: string): Promise<SendCodeOutcome> {
    this.world.calls.push(`auth.SendCode ${phone}`);
    this.world.onSendCode?.(phone);
    this.phone = phone;
    return { kind: "code", phoneCodeHash: `hash-${this.world.calls.length}`, delivery: "app", length: 5 };
  }

  async signIn(phone: string, _hash: string, code: string): Promise<SignInOutcome> {
    this.world.calls.push(`auth.SignIn ${phone}`);
    this.world.onSignIn?.(code);
    const expected = this.world.phones.get(phone);
    if (!expected || expected.code !== code) throw rpcError("PHONE_CODE_INVALID");
    if (expected.password) {
      this.awaitingPassword = expected;
      return { kind: "password_required", ...(expected.hint ? { hint: expected.hint } : {}) };
    }
    this.signed = expected;
    return { kind: "signed_in", account: expected.account };
  }

  async checkPassword(password: string): Promise<AccountProfile> {
    this.world.calls.push("auth.CheckPassword");
    this.world.onCheckPassword?.(password);
    if (!this.awaitingPassword || this.awaitingPassword.password !== password) throw rpcError("PASSWORD_HASH_INVALID");
    this.signed = this.awaitingPassword;
    return this.signed.account;
  }

  async exportQr(): Promise<QrExport> {
    this.world.calls.push("auth.ExportLoginToken");
    this.world.onExportQr?.();
    const accepted = this.world.qrAcceptedBy;
    if (accepted && this.token) {
      this.world.qrAcceptedBy = undefined;
      if (accepted.password) {
        this.awaitingPassword = accepted;
        return { kind: "password_required", ...(accepted.hint ? { hint: accepted.hint } : {}) };
      }
      this.signed = accepted;
      return { kind: "signed_in", account: accepted.account };
    }
    this.token = this.world.nextToken();
    return { kind: "token", token: this.token, expires: Math.floor(Date.now() / 1000) + this.world.qrTtlSeconds };
  }

  waitForQrSignal(timeoutMs: number, abort: AbortSignal): Promise<"update" | "timeout" | "aborted"> {
    if (abort.aborted) return Promise.resolve("aborted");
    if (this.world.qrAcceptedBy) return Promise.resolve("update");
    // Like the real client: the wait ends when the code is scanned, when it is aborted, or when the time is up.
    return new Promise((resolve) => {
      const finish = (kind: "update" | "timeout" | "aborted"): void => {
        clearTimeout(timer);
        stop();
        resolve(kind);
      };
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      const stop = this.world.onScan(() => finish("update"));
      abort.addEventListener("abort", () => finish("aborted"));
    });
  }

  saveSession(): string {
    if (!this.signed) throw new TelegramToolError("TELEGRAM", "Telegram did not return a session. Nothing was stored.");
    this.world.sessions.set(this.signed.session, this.signed.account);
    return this.signed.session;
  }

  async abandon(): Promise<void> {
    if (this.phone) this.world.calls.push(`auth.CancelCode ${this.phone}`);
    await this.disconnect();
  }

  async revoke(): Promise<boolean> {
    if (this.world.revokeFails) {
      await this.disconnect();
      return false;
    }
    // Telegram had authorized this connection as `signed`. Logging it out ends that.
    this.world.calls.push(`auth.LogOut login ${this.signed?.account.id ?? "none"}`);
    if (this.signed) this.world.revoked.push(this.signed.session);
    await this.disconnect();
    return true;
  }

  async disconnect(): Promise<void> {
    this.world.calls.push("disconnect");
  }
}

export interface Host {
  /** Calls a tool the way a model does: a name and arguments, nothing else. */
  call: (name: string, args?: Json) => Promise<ToolAnswer>;
  listTools: () => Promise<string[]>;
  /** One tool as the app is told about it: its description and the arguments it takes. */
  describe: (name: string) => Promise<{ description: string; arguments: string[] }>;
  /** Every form the server asked the app to show, in order. */
  forms: Json[];
  close: () => Promise<void>;
}

export interface ToolAnswer {
  isError: boolean;
  /** The parsed JSON the tool answered with. */
  body: Json;
  data: Json;
  error: Json;
  /** The whole result as the model receives it. */
  text: string;
  images: number;
}

export interface Rig {
  runtime: Runtime;
  world: World;
  dir: string;
  /** Every line the server wrote to stderr since the rig started. */
  logs: string[];
  /** Moves the server's clock forward. */
  advance: (seconds: number) => void;
  /**
   * Connects an app. `capabilities` is what the app declares, so `{}` is an app
   * that cannot show a form. `answer` is what the person does with each form. It
   * may return a promise: the form then stays on screen until that settles,
   * while other tool calls go on.
   */
  host: (options?: { capabilities?: Json; answer?: (form: Json) => Json | Promise<Json> }) => Promise<Host>;
  /**
   * Serves the same runtime over HTTP. `call` sends the bearer token and declares
   * no forms. `ask` is a client on the 2026-07-28 revision: it says what it can
   * show, gets a question back as a result instead of as a request, and sends the
   * answer with its next call. It returns the result as it came.
   */
  http: () => Promise<{
    handle: HttpHandle;
    call: (name: string, args?: Json) => Promise<ToolAnswer>;
    ask: (name: string, args?: Json, extra?: { capabilities?: Json; answers?: Json }) => Promise<Json>;
    status: (token?: string) => Promise<number>;
  }>;
  close: () => Promise<void>;
}

function toAnswer(result: Json): ToolAnswer {
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  const text = content.find((part) => part.type === "text")?.text ?? "{}";
  let body: Json;
  try {
    body = JSON.parse(text) as Json;
  } catch {
    body = { unparsed: text };
  }
  return {
    isError: result.isError === true,
    body,
    data: (body.data ?? {}) as Json,
    error: (body.error ?? {}) as Json,
    text: JSON.stringify(result),
    images: content.filter((part) => part.type === "image").length,
  };
}

export async function startRig(env: Record<string, string> = {}, world = new World(), dataDir?: string): Promise<Rig> {
  const dir = dataDir ?? (await mkdtemp(path.join(tmpdir(), "tg-rig-")));
  const logs: string[] = [];
  const stderr = console.error;
  console.error = (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  };
  const clock = { ahead: 0 };
  const runtime = await createRuntime(
    // No spacing between calls unless a test asks for it, so the tests do not wait.
    { TELEGRAM_DATA_DIR: dir, TELEGRAM_MIN_INTERVAL_MS: "0", ...env },
    {
      gateway: (credentials) => world.gateway(credentials),
      connector: world.connector(),
      now: () => Date.now() + clock.ahead,
    },
  );
  const closers: Array<() => Promise<void>> = [];

  const host: Rig["host"] = async (options = {}) => {
    const server = buildServer(runtime.gateway, runtime.writes, runtime.account);
    const [near, far] = InMemoryTransport.createLinkedPair();
    await server.connect(far);
    const forms: Json[] = [];
    const waiting = new Map<number, (message: Json) => void>();
    let nextId = 1;
    near.onmessage = (raw) => {
      const message = raw as unknown as Json;
      if (typeof message.method === "string" && message.id !== undefined) {
        // A request from the server to the app. The only kind this server makes is a form.
        const params = message.params as Json;
        forms.push(params);
        void Promise.resolve(options.answer ? options.answer(params) : { action: "cancel" }).then((result) =>
          near.send({ jsonrpc: "2.0", id: message.id as number, result } as never),
        );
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
    closers.push(() => server.close());
    return {
      forms,
      listTools: async () => ((await request("tools/list")).tools as Array<{ name: string }>).map((tool) => tool.name),
      describe: async (name) => {
        const tools = (await request("tools/list")).tools as Array<{ name: string; description?: string; inputSchema?: Json }>;
        const tool = tools.find((candidate) => candidate.name === name);
        if (!tool) throw new Error(`no tool named ${name}`);
        return {
          description: tool.description ?? "",
          arguments: Object.keys((tool.inputSchema?.properties ?? {}) as Json),
        };
      },
      call: async (name, args = {}) => toAnswer(await request("tools/call", { name, arguments: args })),
      close: () => server.close(),
    };
  };

  const http: Rig["http"] = async () => {
    const handle = await startHttp({ ...runtime.config, port: 0 }, runtime.gateway, runtime.writes, runtime.account);
    closers.push(() => handle.close());
    let nextId = 1;
    const post = (body: Json, token: string | undefined): Promise<Response> =>
      fetch(`http://127.0.0.1:${handle.port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    const ask = async (name: string, args: Json = {}, extra: { capabilities?: Json; answers?: Json } = {}): Promise<Json> => {
      const revision = "2026-07-28";
      const response = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.config.authToken ?? ""}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": revision,
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            ...(extra.answers ? { inputResponses: extra.answers } : {}),
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: revision,
              [CLIENT_INFO_META_KEY]: { name: "test-host", version: "0" },
              [CLIENT_CAPABILITIES_META_KEY]: extra.capabilities ?? {},
            },
          },
        }),
      });
      const text = await response.text();
      const payload = JSON.parse(text.includes("data:") ? text.slice(text.lastIndexOf("data:") + 5) : text) as Json;
      return (payload.result ?? { error: payload.error }) as Json;
    };
    return {
      handle,
      ask,
      status: async (token) => (await post({ jsonrpc: "2.0", id: nextId++, method: "tools/list" }, token)).status,
      call: async (name, args = {}) => {
        const response = await post(
          { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
          runtime.config.authToken,
        );
        const text = await response.text();
        const payload = JSON.parse(text.includes("data:") ? text.slice(text.lastIndexOf("data:") + 5) : text) as Json;
        return toAnswer((payload.result ?? { content: [{ type: "text", text: JSON.stringify({ error: payload.error }) }], isError: true }) as Json);
      },
    };
  };

  return {
    runtime,
    world,
    dir,
    logs,
    host,
    http,
    advance: (seconds) => {
      clock.ahead += seconds * 1000;
    },
    close: async () => {
      console.error = stderr;
      for (const closer of closers.splice(0)) await closer().catch(() => undefined);
      await runtime.close().catch(() => undefined);
    },
  };
}

/**
 * A person at the app, filling in each form the server shows. Codes and passwords
 * are typed in the order given. `approve` is the answer to a yes or no question.
 */
export function person(
  typed: { codes?: string[]; passwords?: string[]; api?: { api_id: string; api_hash: string }; approve?: boolean } = {},
): (form: Json) => Json {
  const codes = [...(typed.codes ?? [])];
  const passwords = [...(typed.passwords ?? [])];
  return (form) => {
    const fields = Object.keys(((form.requestedSchema as Json | undefined)?.properties ?? {}) as Json);
    if (fields.includes("api_hash")) return typed.api ? { action: "accept", content: typed.api } : { action: "cancel" };
    if (fields.includes("code")) {
      const code = codes.shift();
      return code === undefined ? { action: "cancel" } : { action: "accept", content: { code } };
    }
    if (fields.includes("password")) {
      const password = passwords.shift();
      return password === undefined ? { action: "cancel" } : { action: "accept", content: { password } };
    }
    if (typed.approve === false) return { action: "decline" };
    return { action: "accept", content: Object.fromEntries(fields.map((field) => [field, true])) };
  };
}

/** An app that can show forms, and one that cannot. */
export const FORMS = { elicitation: {} };
export const NO_FORMS = {};

/** A world in which the owner's session from the plugin settings is valid. */
export function ownerWorld(): World {
  const world = new World();
  world.sessions.set(OWNER_SESSION, OWNER);
  world.phones.set(OWNER_PHONE, { account: OWNER, session: OWNER_SESSION, code: "13579" });
  world.phones.set(OTHER_PHONE, { account: OTHER, session: OTHER_SESSION, code: "24680" });
  return world;
}

/** Runs a test body against a rig and always puts stderr back. */
export async function withRig<T>(
  env: Record<string, string>,
  body: (rig: Rig) => Promise<T>,
  world = new World(),
  dataDir?: string,
): Promise<T> {
  const rig = await startRig(env, world, dataDir);
  try {
    return await body(rig);
  } finally {
    await rig.close();
  }
}
