import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Api, type TelegramClient } from "teleproto";
import { signInUser, signInWithPassword } from "teleproto/client/methods/auth.js";
import { createLoginStopPolicy } from "../src/login-errors.ts";
import { performFileLogin } from "../src/login-files.ts";

const rpc = (code: string, extra: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(code), { errorMessage: code, ...extra });

describe("login stop policy", () => {
  it("stops at once when the rejected value did not come from a prompt", async () => {
    const lines: string[] = [];
    const policy = createLoginStopPolicy({
      unattended: { code: "TELEGRAM_CODE" },
      report: (line) => lines.push(line),
    });
    assert.equal(await policy.onError(rpc("PHONE_CODE_INVALID")), true);
    assert.match(policy.reason() ?? "", /TELEGRAM_CODE/);
    assert.match(policy.reason() ?? "", /PHONE_CODE_INVALID/);
    assert.deepEqual(lines, []);
  });

  it("gives a typed value three attempts", async () => {
    const lines: string[] = [];
    const policy = createLoginStopPolicy({
      unattended: { password: "TELEGRAM_2FA_PASSWORD" },
      report: (line) => lines.push(line),
    });
    assert.equal(await policy.onError(rpc("PHONE_CODE_INVALID")), false);
    assert.equal(await policy.onError(rpc("PHONE_CODE_INVALID")), false);
    assert.equal(policy.reason(), undefined);
    assert.equal(await policy.onError(rpc("PHONE_CODE_INVALID")), true);
    assert.match(policy.reason() ?? "", /3 failed attempts/);
    assert.equal(lines.length, 2);
    // The password did come from the environment, so one rejection of it is final.
    const second = createLoginStopPolicy({ unattended: { password: "TELEGRAM_2FA_PASSWORD" }, report: () => undefined });
    assert.equal(await second.onError(rpc("PASSWORD_HASH_INVALID")), true);
    assert.match(second.reason() ?? "", /TELEGRAM_2FA_PASSWORD/);
  });

  it("stops on a flood wait and on failures that are not Telegram errors", async () => {
    const flood = createLoginStopPolicy({ unattended: {}, report: () => undefined });
    assert.equal(await flood.onError(rpc("FLOOD_WAIT_300", { seconds: 300, name: "FloodWaitError" })), true);
    assert.match(flood.reason() ?? "", /Wait 300 seconds/);

    const numberFlood = createLoginStopPolicy({ unattended: {}, report: () => undefined });
    assert.equal(await numberFlood.onError(rpc("PHONE_NUMBER_FLOOD")), true);
    assert.match(numberFlood.reason() ?? "", /rate limiting/);

    const local = createLoginStopPolicy({ unattended: {}, report: () => undefined });
    assert.equal(await local.onError(new Error("Timed out waiting for a value in /private/code.")), true);
    assert.equal(local.reason(), "Timed out waiting for a value in /private/code.");
  });

  it("stops on the first failure of any kind when nothing is typed", async () => {
    const policy = createLoginStopPolicy({
      unattended: { phone: "TELEGRAM_PHONE", code: "/private/code", password: "/private/password" },
      report: () => undefined,
    });
    assert.equal(await policy.onError(rpc("SOMETHING_UNEXPECTED")), true);
    assert.match(policy.reason() ?? "", /SOMETHING_UNEXPECTED/);
  });
});

// The library's own sign-in loops, driven with a client that never touches the network.
// They retry for as long as onError allows, which is what the policy has to end.
describe("login stop policy against the client's sign-in loop", () => {
  const credentials = { apiId: 1, apiHash: "hash-value" };

  it("submits a rejected code from a file once, not in a loop", async () => {
    let sendCode = 0;
    let signIn = 0;
    const client = {
      invoke: async (request: { className?: string }) => {
        if (request.className === "auth.SendCode") {
          sendCode += 1;
          return new Api.auth.SentCode({
            type: new Api.auth.SentCodeTypeApp({ length: 5 }),
            phoneCodeHash: "hash",
            timeout: 60,
          });
        }
        if (request.className === "auth.SignIn") {
          signIn += 1;
          throw rpc("PHONE_CODE_INVALID");
        }
        throw new Error(`unexpected request ${String(request.className)}`);
      },
    } as unknown as TelegramClient;
    const policy = createLoginStopPolicy({
      unattended: { phone: "TELEGRAM_PHONE", code: "/private/code", password: "/private/password" },
      report: () => undefined,
    });

    await assert.rejects(
      () =>
        signInUser(client, credentials, {
          phoneNumber: async () => "+10000000000",
          phoneCode: async () => "00000",
          onError: policy.onError,
        }),
      /AUTH_USER_CANCEL/,
    );
    assert.equal(signIn, 1);
    assert.equal(sendCode, 1);
    assert.match(policy.reason() ?? "", /\/private\/code \(PHONE_CODE_INVALID\)/);
  });

  it("ends when a password is needed and the handler cannot supply one", async () => {
    let getPassword = 0;
    const client = {
      invoke: async (request: { className?: string }) => {
        if (request.className === "account.GetPassword") {
          getPassword += 1;
          return { hint: "" };
        }
        throw new Error(`unexpected request ${String(request.className)}`);
      },
    } as unknown as TelegramClient;
    const policy = createLoginStopPolicy({
      unattended: { phone: "TELEGRAM_PHONE", code: "/private/code", password: "TELEGRAM_PASSWORD_FILE" },
      report: () => undefined,
    });

    await assert.rejects(
      () =>
        signInWithPassword(client, credentials, {
          password: async () => {
            throw new Error("Telegram asked for a two-factor password. Set TELEGRAM_PASSWORD_FILE to a file that contains it.");
          },
          onError: policy.onError,
        }),
      /AUTH_USER_CANCEL/,
    );
    assert.equal(getPassword, 1);
    assert.match(policy.reason() ?? "", /Set TELEGRAM_PASSWORD_FILE/);
  });

  it("ends when the code file never appears, after one wait", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "telegram-login-"));
    try {
      let sendCode = 0;
      const client = {
        invoke: async (request: { className?: string }) => {
          if (request.className === "auth.SendCode") {
            sendCode += 1;
            return new Api.auth.SentCode({
              type: new Api.auth.SentCodeTypeApp({ length: 5 }),
              phoneCodeHash: "hash",
              timeout: 60,
            });
          }
          throw new Error(`unexpected request ${String(request.className)}`);
        },
      } as unknown as TelegramClient;
      const codeFile = path.join(directory, "code");
      const policy = createLoginStopPolicy({
        unattended: { phone: "TELEGRAM_PHONE", code: codeFile, password: "TELEGRAM_PASSWORD_FILE" },
        report: () => undefined,
      });
      const waits: string[] = [];

      await assert.rejects(
        () =>
          performFileLogin(
            {
              apiId: "1",
              apiHash: "hash-value",
              phone: "+10000000000",
              codeFile,
              sessionOut: path.join(directory, "session"),
              timeoutMs: 60,
              intervalMs: 10,
            },
            async (handlers) => {
              await signInUser(client, credentials, { ...handlers, onError: policy.onError });
              return "never reached";
            },
            (line) => waits.push(line),
          ),
        /AUTH_USER_CANCEL/,
      );
      assert.equal(sendCode, 1);
      assert.equal(waits.length, 1);
      assert.match(policy.reason() ?? "", /Timed out waiting for a value/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
