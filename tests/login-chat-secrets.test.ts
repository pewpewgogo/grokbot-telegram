// What the assistant gets to see of a login.
//
// A tool argument is something the assistant supplies, and a tool result is
// something it reads. So a code or a password that is an argument has been typed
// into the chat: the assistant, the chat history and the model provider all have
// it. A form goes from the app to the server instead. These tests pin down which
// of the two each secret takes, on an app that can show a form and on one that
// cannot.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import {
  FORMS,
  HTTP_TOKEN,
  LOGIN_ENV,
  LOGIN_TOOLS_ON,
  NO_FORMS,
  NO_PROMPT_OK,
  OWNER,
  OWNER_PHONE,
  OWNER_SESSION,
  person,
  SECRETS_IN_CHAT,
  withRig,
  World,
  type Host,
  type Json,
  type Rig,
} from "./login-rig.ts";

/**
 * An app without forms cannot show the yes or no question for a sign-in either.
 * These tests are about the secrets, so the owner has waived the question.
 */
const NO_FORM_ENV = { ...LOGIN_ENV, ...NO_PROMPT_OK };
const CODE = "13579";
const PASSWORD = "correct horse battery";
const HINT = "favourite comic";

function world(twoFactor: boolean): World {
  const made = new World();
  made.phones.set(OWNER_PHONE, {
    account: OWNER,
    session: OWNER_SESSION,
    code: CODE,
    ...(twoFactor ? { password: PASSWORD, hint: HINT } : {}),
  });
  return made;
}

/** Records everything the assistant supplied and everything it was given back. */
function watched(host: Host): { call: Host["call"]; seen: () => string } {
  const parts: string[] = [];
  return {
    call: async (name, args = {}) => {
      parts.push(JSON.stringify(args));
      const answer = await host.call(name, args);
      parts.push(answer.text);
      return answer;
    },
    seen: () => parts.join("\n"),
  };
}

const holds = (rig: Rig, text: string): Record<string, boolean> => ({
  code: text.includes(CODE),
  password: text.includes(PASSWORD),
  hint: text.includes(HINT),
  directory: text.includes(rig.dir),
  session: text.includes(OWNER_SESSION),
});

describe("an app that cannot show a form", () => {
  it("has no argument for a code or a password, and is not sent a code it could not enter", async () => {
    const made = world(false);
    await withRig(
      NO_FORM_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: NO_FORMS });
        assert.deepEqual((await host.describe("login_finish")).arguments, []);
        assert.deepEqual((await host.describe("save_api_credentials")).arguments, []);

        const refused = await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal(refused.error.code, "FORBIDDEN");
        assert.match(String(refused.error.message), /would have to be typed into the chat/);
        assert.match(String(refused.error.message), /login_qr_start/);
        assert.equal(made.count("auth.SendCode"), 0);
        assert.equal(made.count("connect"), 0);
      },
      made,
    );
  });

  it("signs in by QR code, which needs nothing typed", async () => {
    const made = world(false);
    await withRig(
      NO_FORM_ENV,
      async (rig) => {
        const host = watched(await rig.host({ capabilities: NO_FORMS }));
        assert.equal((await host.call("login_qr_start")).data.status, "qr_ready");
        made.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        const done = await host.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(done.data.status, "signed_in");
        assert.deepEqual(done.data, { status: "signed_in", account: OWNER, storage: "local_file" });
        assert.equal((await host.call("login_status")).data.signed_in, true);
        assert.deepEqual(holds(rig, host.seen()), { code: false, password: false, hint: false, directory: false, session: false });
      },
      made,
    );
  });

  it("stops a QR login when Telegram asks for a two-factor password, instead of waiting for one in the chat", async () => {
    const made = world(true);
    await withRig(
      NO_FORM_ENV,
      async (rig) => {
        const host = watched(await rig.host({ capabilities: NO_FORMS }));
        await host.call("login_qr_start");
        made.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION, password: PASSWORD, hint: HINT };
        const stopped = await host.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(stopped.error.code, "FORBIDDEN");
        assert.match(String(stopped.error.message), /npm run login/);
        assert.equal((await host.call("login_status")).data.pending, "none");

        // A password offered anyway has nowhere to go.
        const late = await host.call("login_finish", { password: PASSWORD });
        assert.match(String(late.error.message), /no login waiting/);
        assert.equal(made.count("auth.CheckPassword"), 0);
        assert.equal(holds(rig, host.seen()).hint, false);
      },
      made,
    );
  });

  it("does not take an api_hash from the chat either", async () => {
    await withRig(LOGIN_TOOLS_ON, async (rig) => {
      const host = await rig.host({ capabilities: NO_FORMS });
      const refused = await host.call("save_api_credentials", { api_id: "777", api_hash: "h".repeat(32) });
      assert.equal(refused.error.code, "FORBIDDEN");
      assert.match(String(refused.error.message), /TELEGRAM_API_ID and TELEGRAM_API_HASH/);
      assert.deepEqual(await readdir(rig.dir), []);
    });
  });

  it("takes them as arguments once the owner allows it, and still returns no hint, path or session", async () => {
    const made = world(true);
    await withRig(
      { ...NO_FORM_ENV, ...SECRETS_IN_CHAT },
      async (rig) => {
        const plain = await rig.host({ capabilities: NO_FORMS });
        assert.deepEqual((await plain.describe("login_finish")).arguments, ["code", "password"]);
        assert.match((await plain.describe("login_finish")).description, /owner of this machine has allowed these values as tool arguments/);

        const host = watched(plain);
        const started = await host.call("login_start", { phone: OWNER_PHONE });
        assert.match(String(started.data.next_step), /the owner has allowed this value in the chat/);
        const afterCode = await host.call("login_finish", { code: CODE });
        assert.deepEqual(Object.keys(afterCode.data).sort(), ["next_step", "status"]);
        assert.equal(afterCode.data.status, "password_required");
        assert.equal((await host.call("login_finish", { password: PASSWORD })).data.status, "signed_in");
        assert.equal(plain.forms.length, 0);
        // The code and the password are in the conversation, which is what the owner agreed to. Nothing else is.
        assert.deepEqual(holds(rig, host.seen()), { code: true, password: true, hint: false, directory: false, session: false });
      },
      made,
    );
  });
});

describe("an app that can show a form", () => {
  for (const env of [LOGIN_ENV, { ...LOGIN_ENV, ...SECRETS_IN_CHAT }]) {
    const label = "TELEGRAM_LOGIN_SECRETS_IN_CHAT" in env ? " even when the chat is allowed" : "";
    it(`takes the code and the password from forms and ignores the arguments${label}`, async () => {
      const made = world(true);
      await withRig(
        env,
        async (rig) => {
          const app = await rig.host({ capabilities: FORMS, answer: person({ codes: [CODE], passwords: [PASSWORD] }) });
          const host = watched(app);
          const started = await host.call("login_start", { phone: OWNER_PHONE });
          assert.match(String(started.data.next_step), /The server asks for it in a form the app shows/);
          // Wrong values as arguments. The forms hold the right ones, and the forms are what is used.
          const afterCode = await host.call("login_finish", { code: "00000" });
          assert.equal(afterCode.data.status, "password_required");
          assert.equal((await host.call("login_finish", { password: "not this" })).data.status, "signed_in");
          assert.equal(made.count("auth.SignIn"), 1);
          assert.equal(made.count("auth.CheckPassword"), 1);

          // The hint is for the person. It is in the form and in no result.
          // The third form is the question whether to keep the sign-in.
          assert.equal(app.forms.length, 3);
          assert.match(String(app.forms[1]?.message), new RegExp(`That account's password hint is "${HINT}"\\.`));
          for (const form of app.forms) {
            assert.equal(form.mode, "form");
            assert.doesNotMatch(JSON.stringify(form), /stays in this form/);
          }
          assert.deepEqual(holds(rig, host.seen()), { code: false, password: false, hint: false, directory: false, session: false });
        },
        made,
      );
    });
  }

  it("does not use arguments in place of a form the person declined", async () => {
    const made = world(false);
    await withRig(
      { ...LOGIN_ENV, ...SECRETS_IN_CHAT },
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: () => ({ action: "decline" }) });
        await host.call("login_start", { phone: OWNER_PHONE });
        const declined = await host.call("login_finish", { code: CODE });
        assert.equal(declined.error.code, "DECLINED");
        assert.equal(made.count("auth.SignIn"), 0);
      },
      made,
    );
  });
});

describe("the HTTP transport", () => {
  it("does not take a code from a client that declares no forms", async () => {
    const made = world(false);
    await withRig(
      { ...NO_FORM_ENV, TELEGRAM_MCP_TRANSPORT: "http", TELEGRAM_MCP_AUTH_TOKEN: HTTP_TOKEN },
      async (rig) => {
        const http = await rig.http();
        assert.equal((await http.call("login_start", { phone: OWNER_PHONE })).error.code, "FORBIDDEN");
        assert.equal(made.count("auth.SendCode"), 0);
      },
      made,
    );
  });
});

describe("the setting", () => {
  it("is off until it is switched on, and an unfilled plugin field reads as off", () => {
    assert.equal(loadConfig({}).loginSecretsInChat, false);
    assert.equal(loadConfig({ TELEGRAM_LOGIN_SECRETS_IN_CHAT: "${TELEGRAM_LOGIN_SECRETS_IN_CHAT}" }).loginSecretsInChat, false);
    assert.equal(loadConfig({ TELEGRAM_LOGIN_SECRETS_IN_CHAT: "1" }).loginSecretsInChat, true);
  });
});
