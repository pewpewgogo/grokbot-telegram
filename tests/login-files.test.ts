import assert from "node:assert/strict";
import { lstat, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  performFileLogin,
  pollFileForText,
  readFileLoginConfig,
  writeSecretFile,
} from "../src/login-files.ts";

// Owner and mode bits, and unprivileged symlinks, are POSIX features.
const posix = process.platform !== "win32";

const directories: string[] = [];

after(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "telegram-login-"));
  directories.push(directory);
  return directory;
}

describe("file login", () => {
  it("requires the code and session files without echoing secrets", () => {
    assert.equal(readFileLoginConfig({}), undefined);
    assert.throws(
      () =>
        readFileLoginConfig({
          TELEGRAM_CODE_FILE: "/tmp/code",
          TELEGRAM_SESSION_OUT: "/tmp/session",
          TELEGRAM_API_ID: "123",
          TELEGRAM_API_HASH: "super-secret-hash",
        }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        assert.match(message, /TELEGRAM_PHONE/);
        assert.doesNotMatch(message, /super-secret-hash/);
        return true;
      },
    );
  });

  it("polls until the code file has a value and times out without the value", async () => {
    let clock = 0;
    const reads = ["", "  ", "12345\n"];
    const code = await pollFileForText("/tmp/code", {
      intervalMs: 10,
      timeoutMs: 100,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      readFile: async () => reads.shift(),
    });
    assert.equal(code, "12345");

    clock = 0;
    await assert.rejects(
      () =>
        pollFileForText("/tmp/code", {
          intervalMs: 10,
          timeoutMs: 30,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          readFile: async () => "   ",
        }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        assert.match(message, /Timed out/);
        assert.doesNotMatch(message, /secret-code/);
        return true;
      },
    );
  });

  it("writes the session to a mode 600 file and does not print it", async () => {
    const directory = await tempDir();
    const codeFile = path.join(directory, "code");
    const passwordFile = path.join(directory, "password");
    const sessionOut = path.join(directory, "session");
    const session = "1".repeat(40);
    const logs: string[] = [];
    let askedForPassword = false;

    const pending = performFileLogin(
      {
        apiId: "1",
        apiHash: "hash-value",
        phone: "+10000000000",
        codeFile,
        passwordFile,
        sessionOut,
        timeoutMs: 2_000,
        intervalMs: 20,
      },
      async ({ phoneCode, password }) => {
        const code = await phoneCode();
        assert.equal(code, "54321");
        askedForPassword = true;
        const twoFactor = await password();
        assert.equal(twoFactor, "correct horse");
        return session;
      },
      (line) => logs.push(line),
    );

    // The code is written only once the login has asked for it, as in a real sign-in.
    await waitFor(() => logs.some((line) => line.includes(codeFile)));
    await writeFile(codeFile, "54321\n", { mode: 0o600 });
    await waitFor(() => logs.some((line) => line.includes(passwordFile)));
    await writeFile(passwordFile, "correct horse\n", { mode: 0o600 });
    await pending;

    assert.equal(askedForPassword, true);
    const written = await readFile(sessionOut, "utf8");
    assert.equal(written, session);
    assert.equal((await stat(sessionOut)).mode & 0o777, 0o600);
    const logText = logs.join("");
    assert.doesNotMatch(logText, /1{40}/);
    assert.doesNotMatch(logText, /54321/);
    assert.doesNotMatch(logText, /correct horse/);
    assert.match(logText, /mode 600/);
  });

  it("tightens an existing session file to mode 600", async () => {
    const directory = await tempDir();
    const filePath = path.join(directory, "secret");
    await writeFile(filePath, "old", { mode: 0o644 });
    await writeSecretFile(filePath, "session-value");
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.equal(await readFile(filePath, "utf8"), "session-value");
    assert.deepEqual(await readdir(directory), ["secret"]);
  });

  it("replaces a symlink at the session path instead of writing through it", { skip: !posix }, async () => {
    const directory = await tempDir();
    const elsewhere = path.join(directory, "someone-elses-file");
    await writeFile(elsewhere, "untouched", { mode: 0o644 });
    const sessionOut = path.join(directory, "session");
    await symlink(elsewhere, sessionOut);

    await writeSecretFile(sessionOut, "session-value");

    assert.equal((await lstat(sessionOut)).isSymbolicLink(), false);
    assert.equal(await readFile(sessionOut, "utf8"), "session-value");
    assert.equal((await stat(sessionOut)).mode & 0o777, 0o600);
    assert.equal(await readFile(elsewhere, "utf8"), "untouched");
    assert.equal((await stat(elsewhere)).mode & 0o777, 0o644);
  });

  it("refuses a code or password file that other users can read", { skip: !posix }, async () => {
    const directory = await tempDir();
    const codeFile = path.join(directory, "code");
    await writeFile(codeFile, "secret-code\n", { mode: 0o644 });
    await assert.rejects(
      () => pollFileForText(codeFile, { timeoutMs: 200, intervalMs: 10 }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        assert.match(message, /can be read by other users/);
        assert.doesNotMatch(message, /secret-code/);
        return true;
      },
    );
  });

  it("checks the three paths before Telegram is asked for a code", async () => {
    const directory = await tempDir();
    const base = {
      apiId: "1",
      apiHash: "hash-value",
      phone: "+10000000000",
      codeFile: path.join(directory, "code"),
      sessionOut: path.join(directory, "session"),
      timeoutMs: 200,
      intervalMs: 10,
    };
    let started = 0;
    const start = async (): Promise<string> => {
      started += 1;
      return "1".repeat(40);
    };

    // A code left over from an earlier login would be submitted at once.
    await writeFile(base.codeFile, "54321\n", { mode: 0o600 });
    await assert.rejects(
      () => performFileLogin(base, start, () => undefined),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        assert.match(message, /already contains a value/);
        assert.doesNotMatch(message, /54321/);
        return true;
      },
    );

    // An empty file made in advance is fine: it lets the code land in a private file.
    await writeFile(base.codeFile, "", { mode: 0o600 });
    await assert.rejects(
      () => performFileLogin({ ...base, sessionOut: path.join(directory, "missing", "session") }, start, () => undefined),
      /not an existing directory/,
    );
    await assert.rejects(
      () => performFileLogin({ ...base, sessionOut: directory }, start, () => undefined),
      /is a directory/,
    );
    assert.equal(started, 0);

    await performFileLogin(base, start, () => undefined);
    assert.equal(started, 1);
    assert.equal(await readFile(base.sessionOut, "utf8"), "1".repeat(40));
  });
});

async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the login poll");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
