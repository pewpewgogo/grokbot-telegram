import { createInterface } from "node:readline/promises";
import { stdin as input, stderr, stdout } from "node:process";
import { createLoginStopPolicy, loginErrorCode } from "../src/login-errors.ts";
import { performFileLogin, readFileLoginConfig, type FileLoginConfig } from "../src/login-files.ts";
import {
  isBrokenTcpHandshake,
  openMtprotoClient,
  parseMtprotoTransport,
  type MtprotoTransportName,
} from "../src/mtproto/client.ts";

const CODE_HINT = "Telegram sent a login code. Enter that code";

async function main(): Promise<void> {
  if (hasArgvSecret()) {
    fail("Do not pass the api hash, session, or password as command arguments. Use prompts or environment variables.");
  }

  let fileLogin;
  let mtproto: MtprotoTransportName;
  try {
    fileLogin = readFileLoginConfig(process.env);
    mtproto = parseMtprotoTransport(process.env.TELEGRAM_TRANSPORT);
  } catch (err) {
    fail(err instanceof Error ? err.message : "Login is misconfigured.");
  }
  if (fileLogin) {
    await runFileLogin(fileLogin, mtproto);
    return;
  }

  const apiIdRaw = await secretOrPrompt("TELEGRAM_API_ID", "Telegram api_id: ", false);
  if (!/^\d+$/.test(apiIdRaw)) fail("TELEGRAM_API_ID must be the numeric id from my.telegram.org.");
  const apiHash = await secretOrPrompt("TELEGRAM_API_HASH", "Telegram api_hash: ", true);
  const phone = await secretOrPrompt("TELEGRAM_PHONE", "Phone number, international format: ", false);

  // A value taken from the environment is the same on every retry, so a failure of
  // that value ends the login instead of being sent again. The phone is asked for
  // once, above, so it is never retyped either.
  const policy = createLoginStopPolicy({
    unattended: {
      phone: process.env.TELEGRAM_PHONE?.trim() ? "TELEGRAM_PHONE" : "the phone number prompt",
      ...(process.env.TELEGRAM_CODE?.trim() ? { code: "TELEGRAM_CODE" } : {}),
      ...(process.env.TELEGRAM_2FA_PASSWORD?.trim() ? { password: "TELEGRAM_2FA_PASSWORD" } : {}),
    },
    report: (line) => stderr.write(`${line}\n`),
  });

  let codeRequested = false;
  let opened;
  try {
    opened = await openMtprotoClient(
      { apiId: Number(apiIdRaw), apiHash, stringSession: "", mtproto },
      async (client) => {
        await client.start({
          phoneNumber: async () => phone,
          phoneCode: async () => {
            codeRequested = true;
            return secretOrPrompt("TELEGRAM_CODE", `${CODE_HINT}: `, false);
          },
          password: async () => secretOrPrompt("TELEGRAM_2FA_PASSWORD", "Two-factor password: ", true),
          firstAndLastNames: async () => {
            const first = await promptLine("No Telegram account uses this phone yet. First name: ", false);
            const last = await promptLine("Last name, or press enter to skip: ", false, true);
            return last ? [first, last] : [first];
          },
          emailAddress: async () => promptLine("Telegram asked for an email address: ", false),
          emailVerification: async () => ({ type: "code", code: await promptLine("Email code: ", false) }),
          onError: policy.onError,
        });
        const saved = client.session.save();
        if (typeof saved !== "string" || saved.length < 10) fail("Telegram did not return a session string.");
        return saved;
      },
      (message) => stderr.write(`${message}\n`),
      { allowFallback: (err) => !codeRequested && isBrokenTcpHandshake(err) },
    );
  } catch (err) {
    fail(policy.reason() ?? loginFailure(err, "Check the phone, code, and password, then try again."));
  }

  stderr.write(
    [
      "",
      "Session created. It grants full access to this Telegram account.",
      "Store it as TELEGRAM_STRING_SESSION in your plugin setup or a secret manager.",
      "Do not commit it, paste it into chat logs, or pass it as a shell argument.",
      "The next line on stdout is the session string only.",
      "Revoke it later in Telegram under Settings, Devices.",
      "",
    ].join("\n"),
  );
  stdout.write(`${opened.result}\n`);
  await opened.client.disconnect();
}

async function runFileLogin(config: FileLoginConfig, mtproto: MtprotoTransportName): Promise<void> {
  // Nothing is typed in file mode, so the first failure of any step ends the login.
  const policy = createLoginStopPolicy({
    unattended: {
      phone: "TELEGRAM_PHONE",
      code: config.codeFile,
      password: config.passwordFile ?? "TELEGRAM_PASSWORD_FILE",
    },
    report: (line) => stderr.write(`${line}\n`),
  });
  let codeRequested = false;
  try {
    const opened = await openMtprotoClient(
      { apiId: Number(config.apiId), apiHash: config.apiHash, stringSession: "", mtproto },
      async (client) => {
        await performFileLogin(
          config,
          async ({ phoneNumber, phoneCode, password }) => {
            await client.start({
              phoneNumber,
              phoneCode: async () => {
                codeRequested = true;
                return phoneCode();
              },
              password,
              firstAndLastNames: async () =>
                fail("This phone is not registered. File login cannot create an account."),
              emailAddress: async () =>
                fail("Telegram asked for an email address. Finish that sign-in in an official Telegram app, then retry."),
              emailVerification: async () =>
                fail("Telegram asked for an email code. Finish that sign-in in an official Telegram app, then retry."),
              onError: policy.onError,
            });
            const saved = client.session.save();
            if (typeof saved !== "string") fail("Telegram did not return a session string.");
            return saved;
          },
          (line) => stderr.write(line),
        );
      },
      (message) => stderr.write(`${message}\n`),
      { allowFallback: (err) => !codeRequested && isBrokenTcpHandshake(err) },
    );
    await opened.client.disconnect().catch(() => undefined);
  } catch (err) {
    fail(policy.reason() ?? loginFailure(err, "Check the phone, code file, and password file, then try again."));
  }
}

function loginFailure(err: unknown, hint: string): string {
  if (typeof err === "object" && err !== null && "errorMessage" in err) {
    return `Login failed (${loginErrorCode(err)}). ${hint}`;
  }
  return err instanceof Error ? err.message : "Login failed.";
}

function hasArgvSecret(): boolean {
  return process.argv.some((arg) => /api[-_]?hash|session|password|2fa/i.test(arg));
}

async function secretOrPrompt(envName: string, label: string, hidden: boolean): Promise<string> {
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;
  if (!input.isTTY) fail(`${envName} is required when stdin is not a terminal.`);
  return promptLine(label, hidden);
}

async function promptLine(label: string, hidden: boolean, allowEmpty = false): Promise<string> {
  if (!input.isTTY) fail("This prompt needs an interactive terminal.");
  if (!hidden) {
    const rl = createInterface({ input, output: stderr });
    try {
      const answer = (await rl.question(label)).trim();
      if (!answer && !allowEmpty) fail("That value cannot be empty.");
      return answer;
    } finally {
      rl.close();
    }
  }
  return hiddenPrompt(label);
}

function hiddenPrompt(label: string): Promise<string> {
  return new Promise((resolve, reject) => {
    stderr.write(label);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    let value = "";
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === "\u0003") {
          cleanup();
          process.exit(130);
        }
        if (char === "\r" || char === "\n") {
          cleanup();
          stderr.write("\n");
          resolve(value.trim());
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };
    const cleanup = (): void => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
    };
    input.on("data", onData);
    input.on("error", (err) => {
      cleanup();
      reject(err);
    });
  });
}

function fail(message: string): never {
  stderr.write(`${message}\n`);
  process.exit(1);
}

main().catch((err: unknown) => {
  stderr.write(`Login failed (${loginErrorCode(err)}).\n`);
  process.exit(1);
});
