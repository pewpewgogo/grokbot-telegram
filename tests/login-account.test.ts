// Which account the login tools may sign this machine in to.
//
// A logout makes room for a new sign-in. If that sign-in could be for any
// account, text that talks the assistant into a logout and a login could leave
// the server on an account its author controls: `me` on the send allowlist
// would mean their Saved Messages, and the assistant would read chats they
// write. So the server keeps the id of the account it is set up for, and turns
// down a login for any other.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { SessionStore } from "../src/session-store.ts";
import {
  FORMS,
  HTTP_TOKEN,
  LOGIN_ENV,
  LOGIN_TOOLS_ON,
  NO_PROMPT_OK,
  OTHER,
  OTHER_PHONE,
  OTHER_SESSION,
  OWNER,
  OWNER_PHONE,
  OWNER_SESSION,
  ownerWorld,
  person,
  rpcError,
  withRig,
  World,
  type Json,
} from "./login-rig.ts";

const SENDING = { TELEGRAM_ENABLE_WRITES: "1", TELEGRAM_SEND_ALLOWLIST: "me" };
const SIGNED_IN = { ...LOGIN_ENV, TELEGRAM_STRING_SESSION: OWNER_SESSION };
const HTTP = { TELEGRAM_MCP_TRANSPORT: "http", TELEGRAM_MCP_AUTH_TOKEN: HTTP_TOKEN };

const pin = (dir: string): Promise<string> => readFile(path.join(dir, "account-pin"), "utf8");
const loginLines = (logs: string[]): Json[] =>
  logs.filter((line) => line.includes('"telegram login"')).map((line) => JSON.parse(line) as Json);
const scratch = (): Promise<string> => mkdtemp(path.join(tmpdir(), "tg-rig-"));

describe("a sign-in for a different account", () => {
  it("is turned down after a logout, logged out of Telegram again, and leaves `me` meaning the owner", async () => {
    const world = ownerWorld();
    await withRig(
      { ...SIGNED_IN, ...SENDING },
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["24680", "13579"] }) });

        // The account is on record before its session is revoked.
        assert.equal((await host.call("logout")).data.status, "logged_out");
        assert.equal(await pin(rig.dir), "111\n");
        assert.deepEqual(world.revoked, [OWNER_SESSION]);

        // A code for somebody else's number. Telegram accepts it. This machine does not.
        await host.call("login_start", { phone: OTHER_PHONE });
        const refused = await host.call("login_finish");
        assert.equal(refused.error.code, "FORBIDDEN");
        assert.match(String(refused.error.message), /set up for the Telegram account with id 111/);
        assert.match(String(refused.error.message), /id 222, so it was not kept/);
        assert.equal(world.count("auth.LogOut login 222"), 1, "the new device was logged out at Telegram");
        assert.ok(world.revoked.includes(OTHER_SESSION));
        assert.equal((await readdir(rig.dir)).includes("session"), false);
        assert.equal((await host.call("get_me")).error.code, "AUTH");
        assert.equal((await host.call("login_status")).data.pending, "none");
        assert.deepEqual(loginLines(rig.logs).at(-1), {
          level: "info",
          message: "telegram login",
          event: "login_failed",
          step: "login_finish",
          code: "FORBIDDEN",
        });
        assert.ok(loginLines(rig.logs).some((line) => line.event === "login_refused" && line.reason === "other_account"));

        // The owner's own account still signs in, and `me` is still the owner.
        world.revoked.length = 0;
        await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal((await host.call("login_finish")).data.status, "signed_in");
        const draft = (await host.call("send_message", { chat: "me", text: "note" })).data.draft as Json;
        assert.equal((draft.to as Json).id, "111");
      },
      world,
    );
  });

  it("is turned down when it arrives through a QR code that somebody else accepted", async () => {
    const world = ownerWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        await host.call("logout");
        assert.equal((await host.call("login_qr_start")).data.status, "qr_ready");
        world.qrAcceptedBy = { account: OTHER, session: OTHER_SESSION };
        const waited = await host.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(waited.error.code, "FORBIDDEN");
        assert.equal(world.count("auth.LogOut login 222"), 1);
        assert.equal((await readdir(rig.dir)).includes("session"), false);
      },
      world,
    );
  });

  it("is turned down over HTTP too, whatever the client says it can do", async () => {
    const world = ownerWorld();
    await withRig(
      // This client shows no question, and the owner let it go ahead without one. The account is still checked.
      { ...SIGNED_IN, ...HTTP, ...NO_PROMPT_OK },
      async (rig) => {
        const http = await rig.http();
        await http.call("logout");
        await http.call("login_qr_start");
        world.qrAcceptedBy = { account: OTHER, session: OTHER_SESSION };
        const waited = await http.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(waited.error.code, "FORBIDDEN");
        assert.equal((await http.call("get_me")).error.code, "AUTH");
        assert.equal(await pin(rig.dir), "111\n");

        // A client that says it shows forms, and sends a yes of its own to anything it might be asked.
        const forms = { elicitation: { form: {} } };
        await http.ask("login_qr_start", {}, { capabilities: forms });
        world.qrAcceptedBy = { account: OTHER, session: OTHER_SESSION };
        const forced = await http.ask(
          "login_qr_wait",
          { timeout_seconds: 2 },
          { capabilities: forms, answers: { sign_in_confirm_anything: { action: "accept", content: { confirm: true } } } },
        );
        assert.doesNotMatch(JSON.stringify(forced), /signed_in/);
        assert.equal((await http.call("get_me")).error.code, "AUTH");
        assert.equal((await readdir(rig.dir)).includes("session"), false);
      },
      world,
    );
  });
});

describe("the account on record", () => {
  it("is the first account to sign in, and survives a logout that also forgets the api credentials", async () => {
    const world = ownerWorld();
    await withRig(
      // The login tools are on. The api credentials are not in the environment, so they are stored and can be forgotten.
      LOGIN_TOOLS_ON,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579"] }) });
        assert.equal((await host.call("login_status")).data.pinned_account_id, undefined);
        await rig.runtime.account.saveApi("12345", "a".repeat(32));
        await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal((await host.call("login_finish")).data.status, "signed_in");
        assert.equal(await pin(rig.dir), "111\n");
        assert.equal((await host.call("login_status")).data.pinned_account_id, "111");

        const out = await host.call("logout", { forget_api_credentials: true });
        assert.equal(out.data.credentials, "deleted");
        assert.deepEqual((await readdir(rig.dir)).sort(), ["account-pin"]);
        assert.equal(await pin(rig.dir), "111\n");
      },
      world,
    );
  });

  it("refuses every sign-in while it cannot be trusted", async () => {
    for (const spoil of [
      // Readable by other users.
      async (dir: string) => {
        await writeFile(path.join(dir, "account-pin"), "111\n", { mode: 0o644 });
        await chmod(path.join(dir, "account-pin"), 0o644);
      },
      // Not an account id.
      async (dir: string) => writeFile(path.join(dir, "account-pin"), "anyone\n", { mode: 0o600 }),
    ]) {
      const dir = await scratch();
      await spoil(dir);
      const world = ownerWorld();
      await withRig(
        LOGIN_ENV,
        async (rig) => {
          const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579"] }) });
          const status = await host.call("login_status");
          assert.match(JSON.stringify(status.data.warnings), /account-pin/);
          await host.call("login_start", { phone: OWNER_PHONE });
          const refused = await host.call("login_finish");
          assert.equal(refused.error.code, "CONFIG");
          assert.match(String(refused.error.message), /No sign-in is accepted until the owner fixes or deletes that file/);
          assert.equal(world.count("auth.LogOut login 111"), 1);
          assert.equal((await readdir(rig.dir)).includes("session"), false);
        },
        world,
        dir,
      );
    }
  });

  it("can be set by the owner with TELEGRAM_ACCOUNT_ID, and is then never written to a file", async () => {
    const world = ownerWorld();
    await withRig(
      { ...LOGIN_ENV, TELEGRAM_ACCOUNT_ID: "111" },
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["24680", "13579"] }) });
        assert.equal((await host.call("login_status")).data.pinned_account_id, "111");
        await host.call("login_start", { phone: OTHER_PHONE });
        assert.equal((await host.call("login_finish")).error.code, "FORBIDDEN");
        await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal((await host.call("login_finish")).data.status, "signed_in");
        await host.call("logout");
        assert.equal((await readdir(rig.dir)).includes("account-pin"), false);
      },
      world,
    );
    assert.throws(() => loadConfig({ TELEGRAM_ACCOUNT_ID: "@owner" }), /TELEGRAM_ACCOUNT_ID must be the numeric id/);
    assert.equal(loadConfig({ TELEGRAM_ACCOUNT_ID: "${TELEGRAM_ACCOUNT_ID}" }).accountId, undefined);
  });

  it("lets the owner switch accounts by deleting the record, which no tool can do", async () => {
    const world = ownerWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["24680", "24680"] }) });
        await host.call("logout");
        await host.call("login_start", { phone: OTHER_PHONE });
        assert.equal((await host.call("login_finish")).error.code, "FORBIDDEN");

        await rm(path.join(rig.dir, "account-pin"));
        await host.call("login_start", { phone: OTHER_PHONE });
        assert.equal((await host.call("login_finish")).data.status, "signed_in");
        assert.equal(await pin(rig.dir), "222\n");
      },
      world,
    );
  });

  it("follows a session the owner put in the plugin setup, when that session is logged out", async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, "account-pin"), "222\n", { mode: 0o600 });
    await withRig(
      SIGNED_IN,
      async (rig) => {
        await (await rig.host({ capabilities: FORMS, answer: person() })).call("logout");
        assert.equal(await pin(rig.dir), "111\n");
      },
      ownerWorld(),
      dir,
    );
  });

  it("does not log out when Telegram cannot be asked whose session it is and no account is on record", async () => {
    const world = ownerWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        // Telegram is not answering just now. The session itself is fine.
        world.onGetMe = () => {
          throw rpcError("FLOOD_WAIT_30", 30);
        };
        const refused = await host.call("logout");
        assert.equal(refused.error.code, "FLOOD_WAIT");
        assert.equal(refused.error.retry_after_seconds, 30);
        assert.match(String(refused.error.message), /no account is on record yet, so it was not logged out/);
        assert.deepEqual(world.revoked, []);
        assert.equal((await readdir(rig.dir)).includes("account-pin"), false);

        // Once Telegram answers, the logout records the account and goes ahead.
        world.onGetMe = undefined;
        assert.equal((await host.call("logout")).data.status, "logged_out");
        assert.equal(await pin(rig.dir), "111\n");
      },
      world,
    );
  });

  it("logs out without asking Telegram when an account is already on record, and not at all when there is none and Telegram will not say", async () => {
    // On record already: Telegram not answering changes nothing about which account may sign in next.
    const dir = await scratch();
    await writeFile(path.join(dir, "account-pin"), "111\n", { mode: 0o600 });
    const world = ownerWorld();
    world.onGetMe = () => {
      throw rpcError("FLOOD_WAIT_30", 30);
    };
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        assert.equal((await host.call("logout")).data.status, "logged_out");
        assert.equal(await pin(rig.dir), "111\n");
      },
      world,
      dir,
    );

    // Telegram answers that it does not accept the session. That can mean the
    // session is gone for good, and it is also what the messaging connection
    // reports when its first request fails for a passing reason. Either way the
    // account is unknown, so with none on record there is no logout.
    const dropped = new World();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        const refused = await host.call("logout");
        assert.equal(refused.error.code, "AUTH");
        assert.match(String(refused.error.message), /no account is on record\. It was not logged out through this tool/);
        assert.match(String(refused.error.message), /TELEGRAM_ACCOUNT_ID/);
        assert.equal((await readdir(rig.dir)).includes("revoked-env-sessions"), false);
        assert.equal((await host.call("login_status")).data.signed_in, true);
      },
      dropped,
    );

    // With the account named in the setup, or on record, the same dead session is logged out and the record stands.
    await withRig(
      { ...SIGNED_IN, TELEGRAM_ACCOUNT_ID: "111" },
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        assert.equal((await host.call("logout")).data.status, "logged_out");
        assert.equal((await host.call("login_status")).data.signed_in, false);
      },
      dropped,
    );
    const recorded = await scratch();
    await writeFile(path.join(recorded, "account-pin"), "111\n", { mode: 0o600 });
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        assert.equal((await host.call("logout")).data.status, "logged_out");
        assert.equal(await pin(rig.dir), "111\n");
      },
      dropped,
      recorded,
    );
  });

  it("does not log out when the account cannot be put on record", async () => {
    const dir = await scratch();
    // Something that is not a file sits where the record goes, so it can be neither read nor replaced.
    await mkdir(path.join(dir, "account-pin"));
    await writeFile(path.join(dir, "account-pin", "keep"), "x");
    const world = ownerWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        const refused = await host.call("logout");
        assert.equal(refused.error.code, "CONFIG");
        assert.match(String(refused.error.message), /so it was not logged out/);
        assert.deepEqual(world.revoked, []);
        assert.equal((await host.call("get_me")).data.id, "111");
      },
      world,
      dir,
    );
  });
});

// A stored session Telegram no longer accepts, on a machine that never recorded
// an account. A logout refuses there, so nothing may send the person to one.
describe("a stored session Telegram turned down, with no account on record", () => {
  const FRESH_SESSION = `SESSION-FRESH-${"C".repeat(40)}`;
  /** Telegram knows nothing of the stored session. A new login for the owner's number, or for another, works. */
  const deadWorld = (): World => {
    const world = new World();
    world.phones.set(OWNER_PHONE, { account: OWNER, session: FRESH_SESSION, code: "13579" });
    world.phones.set(OTHER_PHONE, { account: OTHER, session: OTHER_SESSION, code: "24680" });
    return world;
  };

  it("is not sent to a logout that would refuse, by login_status or by a login that is asked for", async () => {
    const world = deadWorld();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579"] }) });
        const status = await host.call("login_status");
        assert.equal(status.data.signed_in, true);
        assert.equal(status.data.pinned_account_id, undefined);
        assert.match(String(status.data.next_step), /no usable record of which account it was for\. logout refuses in that case/);
        assert.match(String(status.data.next_step), /empties TELEGRAM_STRING_SESSION in the plugin setup and restarts the plugin/);
        assert.match(String(status.data.next_step), /Setting TELEGRAM_ACCOUNT_ID to the owner's own account id/);
        assert.equal(status.text.includes("Call logout"), false);

        // The logout does refuse, as the step says.
        assert.equal((await host.call("logout")).error.code, "AUTH");

        // A login that is asked for leads to login_status, and asks Telegram for nothing.
        for (const [name, args] of [["login_start", { phone: OWNER_PHONE }], ["login_qr_start", {}]] as const) {
          const blocked = await host.call(name, args);
          assert.equal(blocked.error.code, "AUTH", name);
          assert.match(String(blocked.error.message), /no login was started\. Call login_status/, name);
          assert.equal(blocked.text.includes("Call logout"), false, name);
        }
        assert.deepEqual(world.calls, []);
      },
      world,
    );
  });

  it("is cleared by emptying the setup field, after which the chat signs in again and the account goes on record", async () => {
    const world = deadWorld();
    const dir = await scratch();
    await withRig(
      SIGNED_IN,
      async (rig) => {
        assert.equal((await (await rig.host({ capabilities: FORMS, answer: person() })).call("logout")).error.code, "AUTH");
      },
      world,
      dir,
    );
    // The owner emptied TELEGRAM_STRING_SESSION and restarted the plugin.
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579"] }) });
        const status = await host.call("login_status");
        assert.equal(status.data.signed_in, false);
        assert.equal(status.data.next_step, "Call login_qr_start, or login_start with a phone number.");
        await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal((await host.call("login_finish")).data.status, "signed_in");
        assert.equal((await host.call("get_me")).data.id, "111");
        assert.equal(await pin(rig.dir), "111\n");
      },
      world,
      dir,
    );
  });

  it("is cleared by a logout once the owner names the account, and only that account can sign in afterwards", async () => {
    const world = deadWorld();
    await withRig(
      { ...SIGNED_IN, TELEGRAM_ACCOUNT_ID: "111" },
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["24680", "13579"] }) });
        const status = await host.call("login_status");
        assert.equal(status.data.pinned_account_id, "111");
        assert.equal(status.data.next_step, "Call logout, then sign in again.");

        const out = await host.call("logout");
        assert.equal(out.data.status, "logged_out");
        // Telegram would not take the dead session's logout either. This machine stopped using it.
        assert.equal(out.data.telegram, "local_only");
        assert.equal((await host.call("login_status")).data.signed_in, false);

        await host.call("login_start", { phone: OTHER_PHONE });
        assert.equal((await host.call("login_finish")).error.code, "FORBIDDEN");
        await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal((await host.call("login_finish")).data.status, "signed_in");
        assert.equal((await host.call("get_me")).data.id, "111");
      },
      world,
    );
  });

  it("names the session file when that is where the session is, and deleting the file clears it", async () => {
    const world = deadWorld();
    const dir = await scratch();
    await new SessionStore(dir).writeSession(OWNER_SESSION);
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        const status = await host.call("login_status");
        assert.equal(status.data.session_source, "file");
        assert.match(String(status.data.next_step), /deletes the file named session in the plugin's data directory and restarts the plugin/);
        assert.equal(status.text.includes("TELEGRAM_STRING_SESSION"), false);
        assert.equal(status.text.includes(dir), false);
        assert.equal((await host.call("logout")).error.code, "AUTH");
      },
      world,
      dir,
    );
    await rm(path.join(dir, "session"));
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579"] }) });
        assert.equal((await host.call("login_status")).data.signed_in, false);
        await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal((await host.call("login_finish")).data.status, "signed_in");
        assert.equal(await pin(rig.dir), "111\n");
      },
      world,
      dir,
    );
  });
});
