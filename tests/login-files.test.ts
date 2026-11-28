import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  performFileLogin,
  pollFileForText,
  readFileLoginConfig,
  writeSecretFile,
} from "../src/login-files.ts";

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

    await writeFile(codeFile, "54321\n", { mode: 0o600 });
    await waitFor(() => logs.some((line) => line.includes(codeFile)));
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
  });
});

async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the login poll");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
