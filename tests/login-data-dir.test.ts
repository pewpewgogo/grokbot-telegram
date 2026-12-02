// A data directory that cannot be written.
//
// The file system's own errors name the path they failed on, and the MCP SDK
// hands a thrown error's text to the assistant as the tool's result. The path of
// the data directory is kept out of every result, so no login tool may let such
// an error out as it is, and a logout may not stop half way because of one.
import assert from "node:assert/strict";
import { chmod, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { logStartup } from "../src/logger.ts";
import {
  FORMS,
  LOGIN_ENV,
  LOGIN_TOOLS_ON,
  OWNER,
  OWNER_PHONE,
  OWNER_SESSION,
  ownerWorld,
  person,
  withRig,
  type Json,
  type ToolAnswer,
} from "./login-rig.ts";

/** A data directory that does not exist yet, under a directory nothing can be created in. */
async function unwritable<T>(body: (dataDir: string, parent: string) => Promise<T>): Promise<T> {
  const parent = await mkdtemp(path.join(tmpdir(), "tg-locked-"));
  await chmod(parent, 0o500);
  try {
    return await body(path.join(parent, "data"), parent);
  } finally {
    await chmod(parent, 0o700);
  }
}

const loginLines = (logs: string[]): Json[] =>
  logs.filter((line) => line.includes('"telegram login"')).map((line) => JSON.parse(line) as Json);

describe("a data directory that cannot be written", () => {
  it("is named in no login tool's result", async () => {
    await unwritable(async (dataDir, parent) => {
      const seen: ToolAnswer[] = [];
      const clean = (answer: ToolAnswer): ToolAnswer => {
        seen.push(answer);
        return answer;
      };

      // Storing api credentials.
      await withRig(
        LOGIN_TOOLS_ON,
        async (rig) => {
          const host = await rig.host({
            capabilities: FORMS,
            answer: person({ api: { api_id: "777", api_hash: "h".repeat(32) } }),
          });
          const refused = clean(await host.call("save_api_credentials"));
          assert.equal(refused.error.code, "CONFIG");
          assert.match(String(refused.error.message), /data directory could not be written, so nothing was saved/);
        },
        ownerWorld(),
        dataDir,
      );

      // A phone login and a QR login, each as far as the point where the session would be stored.
      const world = ownerWorld();
      await withRig(
        LOGIN_ENV,
        async (rig) => {
          const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579"] }) });
          clean(await host.call("login_status"));
          clean(await host.call("login_start", { phone: OWNER_PHONE }));
          assert.equal(clean(await host.call("login_finish")).isError, true);
          clean(await host.call("login_qr_start"));
          world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
          assert.equal(clean(await host.call("login_qr_wait", { timeout_seconds: 2 })).isError, true);
        },
        world,
        dataDir,
      );

      // A logout that cannot put the account on record does not go ahead.
      const signedIn = ownerWorld();
      await withRig(
        { ...LOGIN_ENV, TELEGRAM_STRING_SESSION: OWNER_SESSION },
        async (rig) => {
          const host = await rig.host({ capabilities: FORMS, answer: person() });
          const refused = clean(await host.call("logout"));
          assert.equal(refused.error.code, "CONFIG");
          assert.deepEqual(signedIn.revoked, []);
        },
        signedIn,
        dataDir,
      );

      assert.ok(seen.length >= 7);
      for (const answer of seen) {
        assert.equal(answer.text.includes(parent), false, answer.text);
        assert.equal(answer.text.includes("EACCES"), false, answer.text);
      }
    });
  });

  it("does not leave a logout half done", async () => {
    await unwritable(async (dataDir, parent) => {
      const world = ownerWorld();
      await withRig(
        // The account is named in the setup, so the logout has nothing to put on record first.
        { ...LOGIN_ENV, TELEGRAM_STRING_SESSION: OWNER_SESSION, TELEGRAM_ACCOUNT_ID: "111" },
        async (rig) => {
          const host = await rig.host({ capabilities: FORMS, answer: person() });
          const out = await host.call("logout");
          // The session is ended at Telegram and this process has stopped using it.
          assert.equal(out.data.status, "logged_out");
          assert.equal(out.data.telegram, "revoked");
          assert.deepEqual(world.revoked, [OWNER_SESSION]);
          assert.equal((await host.call("get_me")).error.code, "AUTH");
          assert.equal((await host.call("login_status")).data.signed_in, false);
          // What could not be done is said, without the path, and logged.
          assert.match(String(out.data.note), /Not everything on this machine could be cleaned up/);
          assert.equal(out.text.includes(parent), false);
          const lines = loginLines(rig.logs);
          assert.ok(lines.some((line) => line.event === "logout_cleanup_failed" && line.error === "EACCES"));
          assert.ok(lines.some((line) => line.event === "logout" && line.telegram === "revoked" && line.cleaned === false));
        },
        world,
        dataDir,
      );
    });
  });
});

describe("the startup line", () => {
  it("shows the data directory in full, however long its path, and still hides the environment's secrets", () => {
    const lines: string[] = [];
    const stderr = console.error;
    console.error = (line: unknown) => {
      lines.push(String(line));
    };
    // No dot and no space in more than a hundred characters: to the ordinary log this would look like a session.
    const dir = `/srv/${"telegram_user_mcp_data_".repeat(6)}here`;
    const secret = "s".repeat(40);
    try {
      logStartup({ transport: "stdio", data_dir: dir, note: `token ${secret}` }, [secret]);
    } finally {
      console.error = stderr;
    }
    assert.ok(dir.length > 100);
    const line = JSON.parse(lines[0] ?? "{}") as Json;
    assert.equal(line.data_dir, dir);
    assert.equal(line.message, "telegram-user mcp listening");
    assert.equal(line.note, "token [redacted]");
  });
});

describe("an error a login tool did not expect", () => {
  it("comes back as a fixed sentence, with its kind in the log and its text nowhere", async () => {
    await withRig({}, async (rig) => {
      const host = await rig.host();
      rig.runtime.account.status = async () => {
        throw Object.assign(new Error("ENOSPC: no space left on device, write '/home/somebody/secret-place/session'"), {
          code: "ENOSPC",
        });
      };
      const answer = await host.call("login_status");
      assert.equal(answer.error.code, "INTERNAL");
      assert.match(String(answer.error.message), /could not finish because of a problem on this machine/);
      assert.equal(answer.text.includes("secret-place"), false);
      assert.deepEqual(loginLines(rig.logs), [
        { level: "info", message: "telegram login", event: "login_tool_failed", tool: "login_status", error: "ENOSPC" },
      ]);
      assert.equal(rig.logs.join("\n").includes("secret-place"), false);
    });
  });
});
