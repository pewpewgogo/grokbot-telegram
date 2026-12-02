// What a login tool is given must not end up in the list that log lines are
// scrubbed against. That list also scrubs the audit line for each send, and a
// value planted in it would blank the chat a message went to.
import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { TelegramToolError } from "../src/errors.ts";
import {
  API_ENV,
  LOGIN_ENV,
  LOGIN_TOOLS_ON,
  NO_PROMPT_OK,
  OTHER_PHONE,
  OWNER,
  OWNER_PHONE,
  OWNER_SESSION,
  ownerWorld,
  SECRETS_IN_CHAT,
  withRig,
  World,
  type Host,
  type Json,
  type Rig,
} from "./login-rig.ts";

const SENDING = { TELEGRAM_ENABLE_WRITES: "1", TELEGRAM_SEND_ALLOWLIST: "*" };
const SIGNED_IN = { ...API_ENV, ...LOGIN_TOOLS_ON, ...SENDING, TELEGRAM_STRING_SESSION: OWNER_SESSION };

/** Sends one message and returns the audit line it left. */
async function sendAndReadAudit(rig: Rig, host: Host, chat: string, text: string): Promise<string> {
  const drafted = await host.call("send_message", { chat, text });
  const draft = drafted.data.draft as Json;
  const sent = await host.call("send_message", { chat, text, draft_id: draft.draft_id });
  assert.equal(sent.isError, false, sent.text);
  const line = rig.logs.filter((entry) => entry.includes('"telegram write"')).at(-1);
  assert.ok(line, "the send was logged");
  return line;
}

const apps: Array<[label: string, capabilities: Json]> = [
  ["an app without forms", {}],
  ["an app with forms", { elicitation: {} }],
];

describe("the audit log after a login tool was given a value", () => {
  for (const [label, capabilities] of apps) {
    it(`still names the chat and the tool when login_finish was called with nothing pending, on ${label}`, async () => {
      await withRig(
        SIGNED_IN,
        async (rig) => {
          const host = await rig.host({ capabilities, answer: () => ({ action: "accept", content: { send: true } }) });
          const before = rig.runtime.config.secrets.length;

          const refused = await host.call("login_finish", { code: "5550001234", password: "send_message" });
          assert.equal(refused.isError, true);
          assert.equal(refused.error.code, "AUTH");
          assert.equal(rig.runtime.config.secrets.length, before, "nothing was added to the scrub list");

          const line = await sendAndReadAudit(rig, host, "5550001234", "hello");
          assert.deepEqual(JSON.parse(line), {
            level: "info",
            message: "telegram write",
            tool: "send_message",
            chat_id: "5550001234",
            message_id: 1,
          });
        },
        ownerWorld(),
      );
    });
  }

  it("refuses an api_hash with anything but letters and digits in it, and keeps no trace of it", async () => {
    // The arguments are where a value chosen by the caller, not typed by the owner, would come from.
    await withRig({ ...LOGIN_TOOLS_ON, ...SECRETS_IN_CHAT, ...SENDING }, async (rig) => {
      const host = await rig.host();
      const shaped = 'send_message","chat_id":"5550001234';
      const refused = await host.call("save_api_credentials", { api_id: "777", api_hash: shaped });
      assert.equal(refused.isError, true);
      assert.equal(refused.error.code, "INVALID_INPUT");
      assert.equal(refused.text.includes("5550001234"), false);
      assert.equal(rig.runtime.config.secrets.includes(shaped), false);
      assert.deepEqual(await readdir(rig.dir), []);
    });
  });

  it("scrubs audit lines against the environment's secrets only, whatever a stored file holds", async () => {
    // A stored api_hash is read into the scrub list at every start. Here it is all
    // digits and equal to a chat id, the nearest a well-formed hash gets to a log line.
    const dir = await mkdtemp(path.join(tmpdir(), "tg-rig-"));
    const chat = "1234567890123456";
    await writeFile(path.join(dir, "api-credentials.json"), JSON.stringify({ apiId: 777, apiHash: chat }), { mode: 0o600 });
    await withRig(
      { ...SENDING, TELEGRAM_STRING_SESSION: OWNER_SESSION },
      async (rig) => {
        assert.ok(rig.runtime.config.secrets.includes(chat), "the stored hash is scrubbed from ordinary logs");
        assert.equal(rig.runtime.config.envSecrets.includes(chat), false);
        const host = await rig.host();
        const line = await sendAndReadAudit(rig, host, chat, "hello");
        assert.equal((JSON.parse(line) as Json).chat_id, chat);
      },
      ownerWorld(),
      dir,
    );
  });

  it("ignores a stored api_hash that could not have been saved", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tg-rig-"));
    const shaped = 'send_message","chat_id":"5550001234';
    await writeFile(path.join(dir, "api-credentials.json"), JSON.stringify({ apiId: 777, apiHash: shaped }), { mode: 0o600 });
    await withRig(
      {},
      async (rig) => {
        assert.equal(rig.runtime.config.secrets.includes(shaped), false);
        const status = await (await rig.host()).call("login_status");
        assert.equal(status.data.api_configured, false);
      },
      new World(),
      dir,
    );
  });
});

describe("what a login keeps", () => {
  it("does not send or keep an argument longer than the form allows", async () => {
    await withRig(
      // An app without forms: the owner allowed the secrets in the chat and waived the question before a sign-in.
      { ...LOGIN_ENV, ...SECRETS_IN_CHAT, ...NO_PROMPT_OK },
      async (rig) => {
        const host = await rig.host();
        assert.equal((await host.call("login_start", { phone: OWNER_PHONE })).data.status, "code_sent");
        const before = rig.runtime.config.secrets.length;
        const long = await host.call("login_finish", { code: "1".repeat(33) });
        assert.equal(long.isError, true);
        const megabyte = await host.call("login_finish", { password: "x".repeat(1024 * 1024) });
        assert.equal(megabyte.isError, true);
        assert.equal(megabyte.text.length < 2000, true, "the value is not echoed back");
        assert.equal(rig.world.count("auth.SignIn"), 0);
        assert.equal(rig.world.count("auth.CheckPassword"), 0);
        assert.equal(rig.runtime.config.secrets.length, before);
      },
      ownerWorld(),
    );
  });

  it("scrubs the phone, the code and the password from an error while the login runs, and forgets them when it ends", async () => {
    const world = new World();
    world.phones.set(OWNER_PHONE, { account: OWNER, session: OWNER_SESSION, code: "13579", password: "correct horse", hint: "h" });
    world.phones.set(OTHER_PHONE, { account: OWNER, session: OWNER_SESSION, code: "24680" });
    await withRig(
      // An app without forms: the owner allowed the secrets in the chat and waived the question before a sign-in.
      { ...LOGIN_ENV, ...SECRETS_IN_CHAT, ...NO_PROMPT_OK },
      async (rig) => {
        const host = await rig.host();
        await host.call("login_start", { phone: OWNER_PHONE });

        // The Telegram library can answer with text that quotes what was sent.
        world.onSignIn = (code) => {
          throw new TelegramToolError("TELEGRAM", `rejected ${code} for ${OWNER_PHONE}`);
        };
        const badCode = await host.call("login_finish", { code: "99999" });
        assert.equal(badCode.error.message, "rejected [redacted] for [redacted]");
        world.onSignIn = undefined;

        assert.equal((await host.call("login_finish", { code: "13579" })).data.status, "password_required");
        world.onCheckPassword = (password) => {
          throw new TelegramToolError("TELEGRAM", `rejected password ${password}`);
        };
        const badPassword = await host.call("login_finish", { password: "wrong horse" });
        assert.equal(badPassword.error.message, "rejected password [redacted]");
        world.onCheckPassword = undefined;

        const done = await host.call("login_finish", { password: "correct horse" });
        assert.equal(done.data.status, "signed_in", done.text);

        // The process-wide list gained the session Telegram issued and nothing else.
        const secrets = rig.runtime.config.secrets;
        assert.ok(secrets.includes(OWNER_SESSION));
        for (const value of [OWNER_PHONE, "13579", "99999", "correct horse", "wrong horse"]) {
          assert.equal(secrets.includes(value), false, value);
        }
        assert.deepEqual(rig.logs.filter((line) => line.includes("13579") || line.includes("correct horse")), []);

        // A later login no longer treats the earlier one's values as its own.
        await host.call("logout", {});
        await host.call("login_start", { phone: OTHER_PHONE });
        world.onSignIn = () => {
          throw new TelegramToolError("TELEGRAM", "the old code 13579 and the old password correct horse");
        };
        const later = await host.call("login_finish", { code: "24680" });
        assert.equal(later.error.message, "the old code 13579 and the old password correct horse");
      },
      world,
    );
  });
});
