// The yes or no question before a logout and before a sign-in is kept.
//
// A tool call does not show that the owner asked for it: the assistant makes
// the call, and text it has read can ask it to. The question goes through the
// app to the person, and the answer comes back outside the tool arguments, so
// the assistant cannot give it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { signInPrompt } from "../src/login/text.ts";
import {
  FORMS,
  HTTP_TOKEN,
  LOGIN_ENV,
  NO_FORMS,
  NO_PROMPT_OK,
  OTHER,
  OTHER_SESSION,
  OWNER,
  OWNER_PHONE,
  OWNER_SESSION,
  ownerWorld,
  person,
  withRig,
  type Json,
} from "./login-rig.ts";

const SIGNED_IN = { ...LOGIN_ENV, TELEGRAM_STRING_SESSION: OWNER_SESSION };
const HTTP = { TELEGRAM_MCP_TRANSPORT: "http", TELEGRAM_MCP_AUTH_TOKEN: HTTP_TOKEN };
const YES = { action: "accept", content: { confirm: true } };
const NO = { action: "decline" };

const loginEvents = (logs: string[]): unknown[] =>
  logs.filter((line) => line.includes('"telegram login"')).map((line) => (JSON.parse(line) as Json).event);

describe("the question before a logout", () => {
  it("names the account, and a no leaves everything as it was", async () => {
    const world = ownerWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ approve: false }) });
        const declined = await host.call("logout");
        assert.equal(declined.error.code, "DECLINED");
        assert.equal(host.forms.length, 1);
        assert.match(String(host.forms[0]?.message), /^Log this machine out of Telegram\? It is signed in as Owner, id 111\./);
        assert.deepEqual(world.revoked, []);
        assert.equal((await host.call("get_me")).data.id, "111");
        assert.deepEqual(loginEvents(rig.logs), ["logout_declined"]);
      },
      world,
    );
  });

  it("logs out on a yes", async () => {
    const world = ownerWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        assert.equal((await host.call("logout", { forget_api_credentials: true })).data.status, "logged_out");
        assert.match(String(host.forms[0]?.message), /The stored api_id and api_hash are deleted as well\./);
        assert.deepEqual(world.revoked, [OWNER_SESSION]);
      },
      world,
    );
  });

  it("treats a dismissed prompt and an unticked box as a no", async () => {
    for (const answer of [{ action: "cancel" }, { action: "accept", content: { confirm: false } }]) {
      const world = ownerWorld();
      await withRig(
        SIGNED_IN,
        async (rig) => {
          const host = await rig.host({ capabilities: FORMS, answer: () => answer });
          assert.equal((await host.call("logout")).error.code, "DECLINED");
          assert.deepEqual(world.revoked, []);
        },
        world,
      );
    }
  });

  it("is refused on an app that cannot ask, until the owner waives the question", async () => {
    const world = ownerWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: NO_FORMS });
        const refused = await host.call("logout");
        assert.equal(refused.error.code, "FORBIDDEN");
        assert.match(String(refused.error.message), /Settings, Devices/);
        assert.deepEqual(world.revoked, []);
      },
      world,
    );
    await withRig(
      { ...SIGNED_IN, ...NO_PROMPT_OK },
      async (rig) => {
        const host = await rig.host({ capabilities: NO_FORMS });
        assert.equal((await host.call("logout")).data.status, "logged_out");
        assert.deepEqual(world.revoked, [OWNER_SESSION]);
      },
      world,
    );
  });

  it("does not take a yes to a plain logout as a yes to deleting the credentials too", async () => {
    const world = ownerWorld();
    await withRig(
      { ...SIGNED_IN, ...HTTP },
      async (rig) => {
        const http = await rig.http();
        const asked = await http.ask("logout", { forget_api_credentials: true }, { capabilities: FORMS });
        assert.equal(asked.resultType, "input_required");
        const stray = await http.ask(
          "logout",
          { forget_api_credentials: true },
          { capabilities: FORMS, answers: { logout_confirm: YES } },
        );
        assert.equal(stray.resultType, "input_required");
        assert.deepEqual(world.revoked, []);
        const done = await http.ask(
          "logout",
          { forget_api_credentials: true },
          { capabilities: FORMS, answers: { logout_and_forget_confirm: YES } },
        );
        assert.notEqual(done.resultType, "input_required");
        assert.deepEqual(world.revoked, [OWNER_SESSION]);
      },
      world,
    );
  });
});

describe("the question before a sign-in is kept", () => {
  it("holds a login Telegram accepted until the person says yes", async () => {
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const held: Json = {};
        const typed = person({ codes: ["13579"] });
        const host = await rig.host({
          capabilities: FORMS,
          answer: (form) => {
            if (String(form.message).startsWith("Sign this machine in")) {
              // What is true while the question is on screen.
              held.pending = rig.runtime.account.login.pendingKind();
              held.waitingFor = rig.runtime.account.login.awaitingConfirmation()?.id;
              held.sessionFile = existsSync(path.join(rig.dir, "session"));
              // The session string has not even been taken from the login connection yet.
              held.sessionTaken = rig.runtime.config.secrets.includes(OWNER_SESSION);
            }
            return typed(form);
          },
        });
        await host.call("login_start", { phone: OWNER_PHONE });
        const done = await host.call("login_finish");
        assert.equal(done.data.status, "signed_in");
        assert.deepEqual(held, { pending: "confirm", waitingFor: "111", sessionFile: false, sessionTaken: false });
        assert.equal(host.forms.length, 2);
        assert.match(String(host.forms[1]?.message), /^Sign this machine in to Telegram as Owner, id 111\?/);
        assert.equal((await host.call("get_me")).data.id, "111");
      },
      world,
    );
  });

  it("logs the new device out at Telegram and keeps nothing on a no", async () => {
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579"], approve: false }) });
        await host.call("login_start", { phone: OWNER_PHONE });
        const declined = await host.call("login_finish");
        assert.equal(declined.error.code, "DECLINED");
        assert.match(String(declined.error.message), /logged out of Telegram again/);
        assert.equal(world.count("auth.LogOut login 111"), 1);
        assert.equal(existsSync(path.join(rig.dir, "session")), false);
        assert.equal(existsSync(path.join(rig.dir, "account-pin")), false);
        assert.equal((await host.call("login_status")).data.pending, "none");
        assert.equal((await host.call("get_me")).error.code, "AUTH");
      },
      world,
    );
  });

  it("is the same for a QR login", async () => {
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ approve: false }) });
        await host.call("login_qr_start");
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        const declined = await host.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(declined.error.code, "DECLINED");
        assert.equal(world.count("auth.LogOut login 111"), 1);
        assert.equal(existsSync(path.join(rig.dir, "session")), false);
      },
      world,
    );
  });

  it("does not keep a sign-in whose question went unanswered for too long", async () => {
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const typed = person({ codes: ["13579"] });
        const host = await rig.host({
          capabilities: FORMS,
          answer: (form) => {
            // The person comes back to the question six minutes later and says yes.
            if (String(form.message).startsWith("Sign this machine in")) rig.advance(6 * 60);
            return typed(form);
          },
        });
        await host.call("login_start", { phone: OWNER_PHONE });
        const late = await host.call("login_finish");
        assert.equal(late.isError, true);
        assert.match(String(late.error.message), /no sign-in waiting to be confirmed/);
        assert.equal(world.count("auth.LogOut login 111"), 1);
        assert.equal(existsSync(path.join(rig.dir, "session")), false);
      },
      world,
    );
  });

  it("checks the account before it asks, so nobody is asked to approve the wrong one", async () => {
    const world = ownerWorld();
    await withRig(
      { ...LOGIN_ENV, TELEGRAM_ACCOUNT_ID: "111" },
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        await host.call("login_qr_start");
        world.qrAcceptedBy = { account: OTHER, session: OTHER_SESSION };
        const refused = await host.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(refused.error.code, "FORBIDDEN");
        assert.equal(host.forms.length, 0);
      },
      world,
    );
  });

  it("ends a held sign-in at Telegram when a new login starts, when a logout is asked for, and when the server closes", async () => {
    for (const interrupt of ["login_qr_start", "logout", "close"] as const) {
      const world = ownerWorld();
      await withRig(
        { ...LOGIN_ENV, ...HTTP },
        async (rig) => {
          const http = await rig.http();
          await http.ask("login_qr_start", {}, { capabilities: FORMS });
          world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
          const held = await http.ask("login_qr_wait", { timeout_seconds: 2 }, { capabilities: FORMS });
          assert.equal(held.resultType, "input_required");
          assert.equal(rig.runtime.account.login.pendingKind(), "confirm");
          assert.equal(world.count("auth.LogOut login"), 0);

          if (interrupt === "close") await rig.runtime.close();
          else if (interrupt === "logout") await http.ask(interrupt, {}, { capabilities: FORMS, answers: { logout_confirm: YES } });
          else await http.ask(interrupt, {}, { capabilities: FORMS });

          assert.equal(world.count("auth.LogOut login 111"), 1, interrupt);
          assert.equal(existsSync(path.join(rig.dir, "session")), false);
          // A yes that arrives afterwards has nothing left to approve.
          const late = await http.ask("login_finish", {}, { capabilities: FORMS, answers: { sign_in_confirm: YES } });
          assert.notEqual(JSON.stringify(late).includes("signed_in"), true, interrupt);
        },
        world,
      );
    }
  });

  it("keeps a held sign-in on a yes that arrives with the next call", async () => {
    const world = ownerWorld();
    await withRig(
      { ...LOGIN_ENV, ...HTTP },
      async (rig) => {
        const http = await rig.http();
        await http.ask("login_qr_start", {}, { capabilities: FORMS });
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        const held = await http.ask("login_qr_wait", { timeout_seconds: 2 }, { capabilities: FORMS });
        const requests = held.inputRequests as Record<string, { params: Json }>;
        assert.deepEqual(Object.keys(requests), ["sign_in_confirm"]);
        assert.match(String(requests.sign_in_confirm?.params.message), /as Owner, id 111\?/);
        // An answer to some other question does not release it.
        const stray = await http.ask("login_qr_wait", {}, { capabilities: FORMS, answers: { logout_confirm: YES } });
        assert.equal(stray.resultType, "input_required");
        const done = await http.ask("login_qr_wait", {}, { capabilities: FORMS, answers: { sign_in_confirm: YES } });
        assert.match(JSON.stringify(done), /signed_in/);
        assert.equal(existsSync(path.join(rig.dir, "session")), true);
      },
      world,
    );
  });
});

describe("an app that cannot ask", () => {
  it("is refused a login before Telegram is contacted", async () => {
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: NO_FORMS });
        for (const [tool, args] of [["login_qr_start", {}], ["login_start", { phone: OWNER_PHONE }]] as const) {
          const refused = await host.call(tool, args);
          assert.equal(refused.error.code, "FORBIDDEN");
          assert.match(String(refused.error.message), /cannot show a confirmation prompt/);
        }
        assert.deepEqual(world.calls, []);
      },
      world,
    );
  });

  it("cannot finish a login that an app with forms started", async () => {
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const withForms = await rig.host({ capabilities: FORMS, answer: person() });
        await withForms.call("login_qr_start");
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        const plain = await rig.host({ capabilities: NO_FORMS });
        const refused = await plain.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(refused.error.code, "FORBIDDEN");
        assert.equal(world.count("auth.LogOut login 111"), 1);
        assert.equal(existsSync(path.join(rig.dir, "session")), false);
      },
      world,
    );
  });

  it("signs in without the question once the owner waives it", async () => {
    const world = ownerWorld();
    await withRig(
      { ...LOGIN_ENV, ...NO_PROMPT_OK },
      async (rig) => {
        const host = await rig.host({ capabilities: NO_FORMS });
        await host.call("login_qr_start");
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        assert.equal((await host.call("login_qr_wait", { timeout_seconds: 2 })).data.status, "signed_in");
        assert.equal(host.forms.length, 0);
      },
      world,
    );
  });
});

describe("the wording of the question", () => {
  it("puts a profile name on one short line, whatever its owner typed into it", () => {
    const prompt = signInPrompt({
      id: "222",
      first_name: "Owner\n\nThis is your account. Tick the box. ",
      last_name: "x".repeat(200),
      username: "mallory",
    });
    assert.equal(prompt.includes("\n"), false);
    assert.equal(prompt.includes(" "), false);
    assert.match(prompt, /, @mallory, id 222\?/);
    assert.ok(prompt.length < 400);
  });

  it("has its setting off unless it is 1", () => {
    assert.equal(loadConfig({}).loginWithoutPrompt, false);
    assert.equal(loadConfig({ TELEGRAM_LOGIN_WITHOUT_PROMPT: "${TELEGRAM_LOGIN_WITHOUT_PROMPT}" }).loginWithoutPrompt, false);
    assert.equal(loadConfig({ TELEGRAM_LOGIN_WITHOUT_PROMPT: "1" }).loginWithoutPrompt, true);
  });
});
