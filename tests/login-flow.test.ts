import assert from "node:assert/strict";
import { chmod, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { TelegramAccount } from "../src/account.ts";
import { AccountHolder, resolveAccount } from "../src/account-state.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { BUILT_IN_CHAT_DENYLIST } from "../src/constants.ts";
import type { AccountProfile } from "../src/domain.ts";
import { TelegramToolError } from "../src/errors.ts";
import type { LoginClient, LoginConnector, QrExport, SendCodeOutcome, SignInOutcome } from "../src/login/client.ts";
import { encodeQrPng } from "../src/login/qr.ts";
import type { SessionGateway } from "../src/mtproto/gateway.ts";
import { fingerprintSession, SessionStore } from "../src/session-store.ts";
import { decideSecretSource, loginToolDescriptions, loginToolNames } from "../src/tools/login.ts";
import { toolCatalog } from "../src/tools/register.ts";

const HASH = "a".repeat(32);
const PHONE = "+1555121212";
const profile: AccountProfile = { id: "42", first_name: "Ada", bot: false, premium: false };

describe("login tool contract", () => {
  it("keeps login tools out of the messaging catalog and tells the assistant the secrets go into a form", () => {
    const messaging = toolCatalog.map((tool) => tool.name);
    for (const name of loginToolNames) assert.equal(messaging.includes(name), false);
    assert.match(loginToolDescriptions.login_finish, /in a form the app shows/);
    assert.match(loginToolDescriptions.login_start, /in a form the app shows/);
    assert.match(loginToolDescriptions.save_api_credentials, /in a form the app shows/);
    assert.match(loginToolDescriptions.login_qr_start, /in a form the app shows/);
    // The server cannot speak for what the app does with a form, so it does not call one secure.
    for (const description of Object.values(loginToolDescriptions)) assert.doesNotMatch(description, /secure form/i);
    assert.match(loginToolDescriptions.login_status, /session string/);
    assert.match(loginToolDescriptions.logout, /does not include the session/);
  });

  it("takes a secret from a form, and from the tool arguments only when the owner allowed that", () => {
    assert.equal(decideSecretSource({ canPrompt: true, form: "none" }), "elicit");
    assert.equal(decideSecretSource({ canPrompt: true, form: "none", argumentsAllowed: true }), "elicit");
    assert.equal(decideSecretSource({ canPrompt: false, form: "none" }), "unavailable");
    assert.equal(decideSecretSource({ canPrompt: false, form: "none", argumentsAllowed: true }), "args");
    assert.equal(decideSecretSource({ canPrompt: true, form: "accepted" }), "form");
    assert.equal(decideSecretSource({ canPrompt: true, form: "declined" }), "declined");
    assert.equal(decideSecretSource({ canPrompt: false, form: "declined" }), "declined");
    assert.equal(decideSecretSource({ canPrompt: true, form: "invalid" }), "invalid");
  });
});

describe("config stays strict without a session", () => {
  it("starts logged out and still blocks the credential chats and HTTP without a token", () => {
    const config = loadConfig({});
    assert.equal(config.apiId, undefined);
    assert.equal(config.stringSession, undefined);
    assert.equal(config.writes, undefined);
    assert.deepEqual(config.chatDenylist, [...BUILT_IN_CHAT_DENYLIST]);

    assert.throws(() => loadConfig({ TELEGRAM_MCP_TRANSPORT: "http" }), /TELEGRAM_MCP_AUTH_TOKEN/);
    assert.throws(
      () => loadConfig({ TELEGRAM_MCP_TRANSPORT: "http", TELEGRAM_MCP_AUTH_TOKEN: "short-token" }),
      /at least 32 characters/,
    );
    assert.throws(() => loadConfig({ TELEGRAM_API_ID: "123" }), /both TELEGRAM_API_ID and TELEGRAM_API_HASH/);
  });
});

describe("stored secrets", () => {
  it("does not load a session file other users can read, and does not echo it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tg-session-"));
    const secret = `world-readable-${"W".repeat(40)}`;
    const file = path.join(dir, "session");
    await writeFile(file, secret, { mode: 0o644 });
    await chmod(file, 0o644);
    const loaded = await new SessionStore(dir).load();
    assert.equal(loaded.session, undefined);
    const warning = loaded.warnings.join(" ");
    assert.match(warning, /other users/);
    assert.equal(warning.includes(secret), false);
  });
});

describe("in-chat login", () => {
  it("saves api credentials locally without echoing the hash", async () => {
    const harness = await setup({ api: false });
    const saved = await harness.account.saveApi("99", "b".repeat(32));
    const body = JSON.stringify(saved);
    assert.equal(saved.ok, true);
    assert.equal(body.includes("b".repeat(32)), false);
    assert.equal(body.includes("99"), false);
    const info = await stat(path.join(harness.dir, "api-credentials.json"));
    assert.equal(info.mode & 0o777, 0o600);
    const directory = await stat(harness.dir);
    assert.equal(directory.mode & 0o777, 0o700);
    const refused = await harness.account.saveApi("1", "c".repeat(32));
    assert.equal(refused.ok, true);
  });

  it("refuses to copy environment credentials onto disk", async () => {
    const harness = await setup({});
    const saved = await harness.account.saveApi("99", "b".repeat(32));
    assert.equal(saved.ok, false);
    if (!saved.ok) assert.match(saved.error.message, /plugin setup/);
    assert.equal(JSON.stringify(saved).includes("b".repeat(32)), false);
  });

  it("signs in with a phone code, disconnects the login client, then writes a private session", async () => {
    const harness = await setup({});
    const events: string[] = [];
    const client = scripted({
      events,
      session: "S".repeat(30),
      sendCode: async () => ({ kind: "code", phoneCodeHash: "hash-1", delivery: "app", length: 5 }),
      signIn: async () => ({ kind: "signed_in", account: profile }),
    });
    harness.use(client);
    const original = harness.store.writeSession.bind(harness.store);
    harness.store.writeSession = async (session) => {
      events.push(client.disconnected ? "save-after-disconnect" : "save-too-early");
      await original(session);
    };
    const started = await harness.account.loginStart(PHONE, "proceed");
    assert.equal(started.ok, true);
    if (started.ok) assert.equal(JSON.stringify(started).includes(PHONE), false);
    const finished = await harness.account.loginFinish({ code: "54321" }, "proceed");
    const body = JSON.stringify(finished);
    assert.equal(finished.ok, true);
    if (finished.ok && finished.data.status === "signed_in") {
      assert.equal(finished.data.account.id, "42");
      assert.equal(finished.data.storage, "local_file");
    }
    assert.equal(body.includes("54321"), false);
    assert.equal(body.includes("S".repeat(30)), false);
    assert.equal(body.includes(PHONE), false);
    assert.deepEqual(events.filter((event) => event.startsWith("save") || event === "disconnect"), [
      "disconnect",
      "save-after-disconnect",
    ]);
    const info = await stat(path.join(harness.dir, "session"));
    assert.equal(info.mode & 0o777, 0o600);
    const stored = await harness.store.load();
    assert.equal(stored.session, "S".repeat(30));
  });

  it("does not echo a rejected code", async () => {
    const harness = await setup({});
    harness.use(
      scripted({
        events: [],
        sendCode: async () => ({ kind: "code", phoneCodeHash: "hash-1", delivery: "sms" }),
        signIn: async () => {
          throw new TelegramToolError("TELEGRAM", "rejected code 54321");
        },
      }),
    );
    await harness.account.loginStart(PHONE, "proceed");
    const finished = await harness.account.loginFinish({ code: "54321" }, "proceed");
    assert.equal(finished.ok, false);
    if (!finished.ok) {
      assert.equal(finished.error.message.includes("54321"), false);
      assert.match(finished.error.message, /\[redacted\]/);
    }
  });

  it("lets a rejected password be retried without sending the code again", async () => {
    const harness = await setup({});
    let checks = 0;
    harness.use(
      scripted({
        events: [],
        session: "P".repeat(30),
        sendCode: async () => ({ kind: "code", phoneCodeHash: "hash-1", delivery: "app" }),
        signIn: async () => ({ kind: "password_required", hint: "pet" }),
        checkPassword: async () => {
          checks += 1;
          if (checks === 1) throw new TelegramToolError("AUTH", "rejected password wrong-password-value");
          return profile;
        },
      }),
    );
    await harness.account.loginStart(PHONE, "proceed");
    const failed = await harness.account.loginFinish({ code: "54321", password: "wrong-password-value" }, "proceed");
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.equal(failed.error.message.includes("wrong-password-value"), false);
    assert.equal(harness.account.login.pendingKind(), "password");
    const retried = await harness.account.loginFinish({ password: "cloud-password" }, "proceed");
    assert.equal(retried.ok, true);
    if (retried.ok) assert.equal(retried.data.status, "signed_in");
    assert.equal(JSON.stringify(retried).includes("cloud-password"), false);
    assert.equal(checks, 2);
  });

  it("tells the process when the signed-in account changes", async () => {
    const harness = await setup({ envSession: "E".repeat(40) });
    let changes = 0;
    harness.account.watchSession(() => {
      changes += 1;
    });
    await harness.account.logout(false);
    assert.equal(changes, 1);
    harness.use(
      scripted({
        events: [],
        session: "N".repeat(30),
        sendCode: async () => ({ kind: "code", phoneCodeHash: "hash-1", delivery: "app" }),
        signIn: async () => ({ kind: "signed_in", account: profile }),
      }),
    );
    const finished = await harness.account.loginFinish({ code: "00000" }, "proceed");
    assert.equal(finished.ok, false);
    const started = await harness.account.loginStart(PHONE, "proceed");
    assert.equal(started.ok, true);
    const signed = await harness.account.loginFinish({ code: "54321" }, "proceed");
    assert.equal(signed.ok, true);
    assert.equal(changes, 2);
  });

  it("abandons the first login client when a second login starts", async () => {
    const harness = await setup({});
    const first = scripted({
      events: [],
      sendCode: async () => ({ kind: "code", phoneCodeHash: "hash-1", delivery: "app" }),
    });
    const second = scripted({
      events: [],
      sendCode: async () => ({ kind: "code", phoneCodeHash: "hash-2", delivery: "app" }),
    });
    harness.enqueue(first, second);
    await harness.account.loginStart(PHONE, "proceed");
    await harness.account.loginStart(PHONE, "proceed");
    assert.equal(first.abandoned, true);
    assert.equal(second.abandoned, false);
  });

  it("does not open a second login when an environment session is already in use", async () => {
    const harness = await setup({ envSession: "E".repeat(40) });
    const client = scripted({ events: [] });
    harness.use(client);
    const started = await harness.account.loginStart(PHONE, "proceed");
    assert.equal(started.ok, true);
    if (started.ok) assert.equal(started.data.status, "already_signed_in");
    assert.equal(client.abandoned, false);
    assert.equal(harness.clients.length, 0);
  });

  it("completes a QR login and renders a PNG without rotating the token first", async () => {
    const harness = await setup({});
    const token = Buffer.from("qr-token-value");
    let exports = 0;
    const client = scripted({
      events: [],
      session: "Q".repeat(30),
      exportQr: async () => {
        exports += 1;
        if (exports === 1) return { kind: "token", token, expires: Math.floor(Date.now() / 1000) + 60 };
        return { kind: "signed_in", account: profile };
      },
      wait: async () => "update",
    });
    harness.use(client);
    const started = await harness.account.loginQrStart("proceed");
    assert.equal(started.ok, true);
    if (started.ok && started.data.status === "qr_ready") {
      assert.match(started.data.login_url, /^tg:\/\/login\?token=/);
      const png = await encodeQrPng(started.data.login_url);
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }
    const waited = await harness.account.loginQrWait(5, "proceed");
    assert.equal(waited.ok, true);
    if (waited.ok) assert.equal(waited.data.status, "signed_in");
    assert.equal(exports, 2);
  });

  it("asks for the two-factor password after a QR login and does not echo it", async () => {
    const harness = await setup({});
    const password = "cloud-password-9";
    harness.use(
      scripted({
        events: [],
        session: "P".repeat(30),
        exportQr: async () => ({ kind: "password_required", hint: "pet" }),
        checkPassword: async () => profile,
      }),
    );
    const started = await harness.account.loginQrStart("proceed");
    assert.equal(started.ok, true);
    if (started.ok) assert.equal(started.data.status, "password_required");
    const finished = await harness.account.loginFinish({ password }, "proceed");
    const body = JSON.stringify(finished);
    assert.equal(finished.ok, true);
    assert.equal(body.includes(password), false);
    assert.equal(body.includes("P".repeat(30)), false);
  });

  it("logs the device out, deletes the local file, and stops trusting that environment session", async () => {
    const envSession = "E".repeat(40);
    const harness = await setup({ envSession });
    const fileSession = "F".repeat(40);
    await harness.store.writeSession(fileSession);
    const result = await harness.account.logout(false);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.telegram, "revoked");
      assert.equal(JSON.stringify(result).includes(envSession), false);
    }
    assert.equal(harness.calls.includes("logOut"), true);
    assert.equal(await harness.store.hasSessionFile(), false);
    const loaded = await harness.store.load();
    assert.ok(loaded.revokedEnvFingerprints.has(fingerprintSession(envSession)));
    const resolved = resolveAccount(
      configFor(harness.dir, { stringSession: envSession, apiId: 1, apiHash: HASH }),
      { session: fileSession },
      loaded.revokedEnvFingerprints,
    );
    assert.equal(resolved.session, fileSession);
    assert.equal(resolved.sessionSource, "file");
  });
});

function configFor(dir: string, extra: Partial<AppConfig> = {}): AppConfig {
  return {
    dataDir: dir,
    transport: "stdio",
    host: "127.0.0.1",
    port: 0,
    minIntervalMs: 0,
    floodRetryMaxSeconds: 0,
    dialogScanCap: 20,
    mtproto: "tcp",
    chatDenylist: [...BUILT_IN_CHAT_DENYLIST],
    secrets: [],
    ...extra,
  };
}

class ScriptedClient implements LoginClient {
  abandoned = false;
  disconnected = false;

  constructor(
    private readonly script: {
      events: string[];
      session?: string;
      sendCode?: () => Promise<SendCodeOutcome>;
      signIn?: () => Promise<SignInOutcome>;
      checkPassword?: () => Promise<AccountProfile>;
      exportQr?: () => Promise<QrExport>;
      wait?: () => Promise<"update" | "timeout" | "aborted">;
    },
  ) {}

  sendCode(phone: string): Promise<SendCodeOutcome> {
    void phone;
    return this.script.sendCode?.() ?? Promise.reject(new Error("sendCode was not scripted"));
  }

  signIn(): Promise<SignInOutcome> {
    return this.script.signIn?.() ?? Promise.reject(new Error("signIn was not scripted"));
  }

  checkPassword(password: string): Promise<AccountProfile> {
    void password;
    return this.script.checkPassword?.() ?? Promise.reject(new Error("checkPassword was not scripted"));
  }

  exportQr(): Promise<QrExport> {
    return this.script.exportQr?.() ?? Promise.reject(new Error("exportQr was not scripted"));
  }

  waitForQrSignal(): Promise<"update" | "timeout" | "aborted"> {
    return this.script.wait?.() ?? Promise.resolve("timeout");
  }

  saveSession(): string {
    return this.script.session ?? "S".repeat(24);
  }

  async abandon(): Promise<void> {
    this.abandoned = true;
    this.script.events.push("abandon");
    await this.disconnect();
  }

  async revoke(): Promise<boolean> {
    this.script.events.push("revoke");
    await this.disconnect();
    return true;
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.script.events.push("disconnect");
  }
}

function scripted(script: ConstructorParameters<typeof ScriptedClient>[0]): ScriptedClient {
  return new ScriptedClient(script);
}

async function setup(options: { api?: boolean; envSession?: string }) {
  const dir = await mkdtemp(path.join(tmpdir(), "tg-login-"));
  const withApi = options.api !== false;
  const config = configFor(dir, {
    ...(withApi ? { apiId: 12345, apiHash: HASH } : {}),
    ...(options.envSession ? { stringSession: options.envSession } : {}),
  });
  if (config.apiHash) config.secrets.push(config.apiHash);
  if (config.stringSession) config.secrets.push(config.stringSession);
  const stored = await new SessionStore(dir).load();
  const holder = AccountHolder.fromResolved(resolveAccount(config, stored, stored.revokedEnvFingerprints));
  const store = new SessionStore(dir);
  const clients: ScriptedClient[] = [];
  const queue: ScriptedClient[] = [];
  const connector: LoginConnector = {
    connectFresh: async () => {
      const next = queue.shift();
      if (!next) throw new Error("no login client queued");
      clients.push(next);
      return next;
    },
  };
  const calls: string[] = [];
  const gateway = fakeGateway(calls);
  const account = new TelegramAccount({
    config,
    store,
    holder,
    gateway,
    connector,
    ...(config.stringSession ? { envSession: config.stringSession } : {}),
  });
  return {
    dir,
    config,
    store,
    account,
    calls,
    clients,
    use(client: ScriptedClient) {
      queue.push(client);
    },
    enqueue(...next: ScriptedClient[]) {
      queue.push(...next);
    },
  };
}

function fakeGateway(calls: string[]): SessionGateway {
  const profileResult = async () => profile;
  return {
    getMe: profileResult,
    listDialogs: async () => ({ dialogs: [] }),
    listUnread: async () => ({ dialogs: [] }),
    readMessages: async () => ({ messages: [] }),
    searchMessages: async () => ({ messages: [] }),
    getChatInfo: async () => ({ id: "1", kind: "user", title: "Ada" }),
    listContacts: async () => ({ contacts: [], truncated: false }),
    resolveUsername: async () => ({ id: "1", kind: "user", title: "Ada" }),
    sendMessage: async () => {
      throw new Error("send is not part of login");
    },
    markRead: async () => {
      throw new Error("markRead is not part of login");
    },
    forwardMessage: async () => {
      throw new Error("forward is not part of login");
    },
    getChannelPosts: async () => ({ messages: [] }),
    close: async () => {
      calls.push("close");
    },
    logOut: async () => {
      calls.push("logOut");
    },
  };
}
