// Who can sign this machine in or log it out. The account receives text from
// anyone, and the assistant reads it, so a tool call is not proof that the owner
// asked. These tests are about what stands between such a call and the account.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { loginToolNames } from "../src/tools/login.ts";
import {
  API_ENV,
  FORMS,
  HTTP_TOKEN,
  LOGIN_ENV,
  LOGIN_TOOLS_ON,
  NO_PROMPT_OK,
  OWNER_PHONE,
  OWNER_SESSION,
  ownerWorld,
  person,
  withRig,
  World,
  type Json,
} from "./login-rig.ts";

const SIGNED_IN = { ...API_ENV, TELEGRAM_STRING_SESSION: OWNER_SESSION };
const HTTP = { TELEGRAM_MCP_TRANSPORT: "http", TELEGRAM_MCP_AUTH_TOKEN: HTTP_TOKEN };
/** The six tools that change what this machine is signed in as. */
const GATED = loginToolNames.filter((name) => name !== "login_status");

/** True when a call was turned away: the tool does not exist, or it answered with an error. */
async function refused(call: Promise<{ isError: boolean }>): Promise<boolean> {
  try {
    return (await call).isError;
  } catch {
    return true;
  }
}

const loginLines = (logs: string[]): Json[] =>
  logs.filter((line) => line.includes('"telegram login"')).map((line) => JSON.parse(line) as Json);

describe("the switch for the login tools", () => {
  it("offers login_status alone until the owner turns the rest on", async () => {
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const tools = await (await rig.host()).listTools();
        assert.equal(tools.length, 10);
        assert.ok(tools.includes("login_status"));
        assert.deepEqual(tools.filter((name) => (GATED as readonly string[]).includes(name)), []);
      },
      ownerWorld(),
    );
    await withRig(
      { ...SIGNED_IN, ...LOGIN_TOOLS_ON },
      async (rig) => {
        const tools = await (await rig.host()).listTools();
        assert.equal(tools.length, 16);
        for (const name of GATED) assert.ok(tools.includes(name), name);
      },
      ownerWorld(),
    );
  });

  it("gives a call that asks for a logout nothing to reach while the tools are off", async () => {
    const world = ownerWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        for (const name of GATED) {
          assert.equal(await refused(host.call(name, name === "login_start" ? { phone: OWNER_PHONE } : {})), true, name);
        }
        assert.deepEqual(world.revoked, []);
        assert.deepEqual(world.calls, []);
        assert.equal((await host.call("get_me")).data.id, "111");
        assert.deepEqual(loginLines(rig.logs), []);
      },
      world,
    );
  });

  it("tells the owner how to turn them on, and names no tool that is not there", async () => {
    await withRig({}, async (rig) => {
      const status = await (await rig.host()).call("login_status");
      assert.equal(status.data.signed_in, false);
      assert.equal(status.data.login_tools, "off");
      assert.match(String(status.data.next_step), /TELEGRAM_ENABLE_LOGIN_TOOLS to 1/);
      assert.match(String(status.data.next_step), /npm run login/);
      for (const name of GATED) assert.equal(status.text.includes(name), false, name);
    });

    // A stored session Telegram no longer accepts. With the tools off, the way out is the owner's.
    const dead = new World();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host();
        const status = await host.call("login_status");
        assert.equal(status.data.signed_in, true);
        assert.ok(status.data.session_problem);
        assert.match(String(status.data.next_step), /npm run login/);
        assert.match(String(status.data.next_step), /after which login_status says how to sign in again/);
        for (const name of GATED) assert.equal(status.text.includes(name), false, name);
        const me = await host.call("get_me");
        assert.equal(me.error.code, "AUTH");
      },
      dead,
    );
    // With the tools on and the account known, the way out is logout.
    await withRig(
      { ...SIGNED_IN, ...LOGIN_TOOLS_ON, TELEGRAM_ACCOUNT_ID: "111" },
      async (rig) => {
        const status = await (await rig.host({ capabilities: FORMS })).call("login_status");
        assert.equal(status.data.login_tools, "on");
        assert.equal(status.data.next_step, "Call logout, then sign in again.");
      },
      dead,
    );
  });

  it("does not send an app that cannot ask to tools that would refuse it", async () => {
    await withRig(LOGIN_ENV, async (rig) => {
      const plain = await (await rig.host({ capabilities: {} })).call("login_status");
      assert.equal(plain.data.login_tools, "on");
      assert.match(String(plain.data.next_step), /cannot show the yes or no question/);
      assert.match(String(plain.data.next_step), /TELEGRAM_LOGIN_WITHOUT_PROMPT/);
      assert.equal(plain.text.includes("login_qr_start"), false);
      const withForms = await (await rig.host({ capabilities: FORMS })).call("login_status");
      assert.equal(withForms.data.next_step, "Call login_qr_start, or login_start with a phone number.");
    });
    await withRig({ ...LOGIN_ENV, ...NO_PROMPT_OK }, async (rig) => {
      const plain = await (await rig.host({ capabilities: {} })).call("login_status");
      assert.equal(plain.data.next_step, "Call login_qr_start, or login_start with a phone number.");
    });

    // The same for a stored session Telegram turned down: the logout that would clear it asks first.
    const dead = { ...SIGNED_IN, ...LOGIN_TOOLS_ON, TELEGRAM_ACCOUNT_ID: "111" };
    await withRig(dead, async (rig) => {
      const plain = await rig.host({ capabilities: {} });
      const status = await plain.call("login_status");
      assert.match(String(status.data.next_step), /cannot show the yes or no question/);
      assert.equal(status.text.includes("Call logout"), false);
      assert.equal((await plain.call("logout")).error.code, "FORBIDDEN");
    });
    await withRig({ ...dead, ...NO_PROMPT_OK }, async (rig) => {
      const plain = await rig.host({ capabilities: {} });
      assert.equal((await plain.call("login_status")).data.next_step, "Call logout, then sign in again.");
      assert.equal((await plain.call("logout")).data.status, "logged_out");
    });
  });

  it("reads a plugin field the host left unfilled as off", () => {
    assert.equal(loadConfig({}).loginTools, false);
    assert.equal(loadConfig({ TELEGRAM_ENABLE_LOGIN_TOOLS: "${TELEGRAM_ENABLE_LOGIN_TOOLS}" }).loginTools, false);
    assert.equal(loadConfig({ TELEGRAM_ENABLE_LOGIN_TOOLS: "0" }).loginTools, false);
    assert.equal(loadConfig({ TELEGRAM_ENABLE_LOGIN_TOOLS: "1" }).loginTools, true);
    assert.throws(() => loadConfig({ TELEGRAM_ENABLE_LOGIN_TOOLS: "maybe" }), /TELEGRAM_ENABLE_LOGIN_TOOLS must be 1 or 0/);
  });
});

describe("the login tools over HTTP", () => {
  it("are not there for the bearer token to use while the switch is off", async () => {
    const world = ownerWorld();
    await withRig(
      { ...SIGNED_IN, ...HTTP },
      async (rig) => {
        const http = await rig.http();
        assert.equal(await http.status(), 401);
        assert.equal(await http.status(HTTP_TOKEN), 200);
        for (const name of GATED) {
          assert.equal(await refused(http.call(name, name === "login_start" ? { phone: OWNER_PHONE } : {})), true, name);
        }
        assert.deepEqual(world.revoked, []);
        assert.deepEqual(world.calls, []);
        assert.equal((await http.call("get_me")).data.id, "111");
        assert.equal((await http.call("login_status")).data.login_tools, "off");
      },
      world,
    );
  });

  it("are the token holder's to use once the owner turns the switch on, and waives the question for a client that shows none", async () => {
    const world = ownerWorld();
    await withRig(
      { ...SIGNED_IN, ...HTTP, ...LOGIN_TOOLS_ON },
      async (rig) => {
        const http = await rig.http();
        const refused = await http.call("logout");
        assert.equal(refused.error.code, "FORBIDDEN");
        assert.match(String(refused.error.message), /cannot show a confirmation prompt/);
        assert.deepEqual(world.revoked, []);
      },
      world,
    );
    await withRig(
      { ...SIGNED_IN, ...HTTP, ...LOGIN_TOOLS_ON, ...NO_PROMPT_OK },
      async (rig) => {
        const http = await rig.http();
        assert.equal((await http.call("logout")).data.status, "logged_out");
        assert.deepEqual(world.revoked, [OWNER_SESSION]);
      },
      world,
    );
  });
});

describe("the login log", () => {
  it("has one line for each start, failed try, sign-in and logout, and nothing that was typed", async () => {
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["00000", "13579"] }) });
        await host.call("login_start", { phone: OWNER_PHONE });
        await host.call("login_finish");
        await host.call("login_finish");
        await host.call("logout");

        const lines = loginLines(rig.logs);
        assert.deepEqual(
          lines.map((line) => line.event),
          ["login_code_requested", "login_failed", "signed_in", "logout"],
        );
        assert.deepEqual(lines[1], { level: "info", message: "telegram login", event: "login_failed", step: "login_finish", code: "AUTH" });
        assert.equal(lines[2]?.account_id, "111");
        assert.equal(lines[3]?.telegram, "revoked");
        const text = rig.logs.join("\n");
        for (const typed of [OWNER_PHONE, "00000", "13579", OWNER_SESSION]) assert.equal(text.includes(typed), false, typed);
      },
      world,
    );
  });
});
