// How many codes and passwords a login may try, what a flood wait does, and how
// many logins can be started. Without these the server passes on to Telegram as
// many guesses as it is handed, from the owner's number, api_id and address.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_LOGIN_CODE_ATTEMPTS,
  MAX_LOGIN_CODES_PER_HOUR,
  MAX_LOGIN_PASSWORD_ATTEMPTS,
  MAX_QR_LOGINS_PER_HOUR,
} from "../src/constants.ts";
import type { LoginClient } from "../src/login/client.ts";
import { LoginService } from "../src/login/service.ts";
import {
  FORMS,
  LOGIN_ENV,
  OTHER_PHONE,
  OWNER,
  OWNER_PHONE,
  OWNER_SESSION,
  person,
  rpcError,
  withRig,
  World,
} from "./login-rig.ts";

function world(password?: string): World {
  const made = new World();
  made.phones.set(OWNER_PHONE, {
    account: OWNER,
    session: OWNER_SESSION,
    code: "13579",
    ...(password ? { password, hint: "h" } : {}),
  });
  made.phones.set(OTHER_PHONE, { account: OWNER, session: OWNER_SESSION, code: "24680" });
  return made;
}

describe("tries per login", () => {
  it("cancels the login after the third code Telegram does not accept", async () => {
    const made = world();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["11111", "22222", "33333", "13579"] }) });
        await host.call("login_start", { phone: OWNER_PHONE });

        const first = await host.call("login_finish");
        assert.equal(first.error.code, "AUTH");
        assert.match(String(first.error.message), /2 more tries are allowed/);
        const second = await host.call("login_finish");
        assert.match(String(second.error.message), /One more try is allowed/);
        const third = await host.call("login_finish");
        assert.match(String(third.error.message), /last try this login allows\. The login is cancelled/);

        // The right code comes too late: there is no login left to try it against.
        const fourth = await host.call("login_finish");
        assert.match(String(fourth.error.message), /no login waiting/);
        assert.equal(made.count("auth.SignIn"), MAX_LOGIN_CODE_ATTEMPTS);
        assert.equal(made.count("auth.CancelCode"), 1, "the code was cancelled at Telegram");
        assert.equal(host.forms.length, 3);
        assert.equal((await host.call("login_status")).data.pending, "none");
      },
      made,
    );
  });

  it("cancels the login after the third password Telegram does not accept, and never sends the code again", async () => {
    const made = world("correct horse");
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({
          capabilities: FORMS,
          answer: person({ codes: ["13579"], passwords: ["one", "two", "three", "correct horse"] }),
        });
        await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal((await host.call("login_finish")).data.status, "password_required");
        await host.call("login_finish");
        await host.call("login_finish");
        const third = await host.call("login_finish");
        assert.match(String(third.error.message), /did not accept that password.*The login is cancelled/);
        assert.match(String((await host.call("login_finish")).error.message), /no login waiting/);
        assert.equal(made.count("auth.CheckPassword"), MAX_LOGIN_PASSWORD_ATTEMPTS);
        assert.equal(made.count("auth.SignIn"), 1);
      },
      made,
    );
  });

  it("counts a failure it does not recognise, and ends the login on the last one", async () => {
    const made = world();
    made.onSignIn = () => {
      throw rpcError("SOMETHING_NEW");
    };
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["1", "2", "3", "4"] }) });
        await host.call("login_start", { phone: OWNER_PHONE });
        await host.call("login_finish");
        await host.call("login_finish");
        const third = await host.call("login_finish");
        assert.match(String(third.error.message), /Telegram returned SOMETHING_NEW\. That was the last try/);
        await host.call("login_finish");
        assert.equal(made.count("auth.SignIn"), MAX_LOGIN_CODE_ATTEMPTS);
      },
      made,
    );
  });
});

describe("flood waits", () => {
  it("holds every login call until the wait has passed, and gives the try back", async () => {
    const made = world();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579", "11111", "22222", "13579"] }) });
        await host.call("login_start", { phone: OWNER_PHONE });

        made.onSignIn = () => {
          throw rpcError("FLOOD_WAIT_300", 300);
        };
        const flooded = await host.call("login_finish");
        assert.equal(flooded.error.code, "FLOOD_WAIT");
        assert.equal(flooded.error.retry_after_seconds, 300);
        made.onSignIn = undefined;

        // Nothing goes out during the wait, and nobody is asked to type a code for it.
        const forms = host.forms.length;
        const early = await host.call("login_finish");
        assert.equal(early.error.code, "FLOOD_WAIT");
        assert.ok(Number(early.error.retry_after_seconds) <= 300 && Number(early.error.retry_after_seconds) > 290);
        assert.equal(host.forms.length, forms);
        assert.equal((await host.call("login_start", { phone: OTHER_PHONE })).error.code, "FLOOD_WAIT");
        assert.equal((await host.call("login_qr_start")).error.code, "FLOOD_WAIT");
        assert.equal(made.count("auth.SignIn"), 1);
        assert.equal(made.count("auth.SendCode"), 1);
        assert.equal(made.count("auth.ExportLoginToken"), 0);

        // The same login is still open afterwards, with all three tries.
        rig.advance(301);
        assert.match(String((await host.call("login_finish")).error.message), /2 more tries/);
        assert.match(String((await host.call("login_finish")).error.message), /One more try/);
        assert.equal((await host.call("login_finish")).data.status, "signed_in");
      },
      made,
    );
  });

  it("ends a login that would close before the wait is over, and still holds the next one", async () => {
    const made = world();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ codes: ["13579"] }) });
        await host.call("login_start", { phone: OWNER_PHONE });
        made.onSignIn = () => {
          throw rpcError("FLOOD_WAIT_3600", 3600);
        };
        const flooded = await host.call("login_finish");
        assert.equal(flooded.error.code, "FLOOD_WAIT");
        assert.equal(flooded.error.retry_after_seconds, 3600);
        assert.match(String(flooded.error.message), /The login is cancelled/);
        assert.equal((await host.call("login_status")).data.pending, "none");

        // Logging out does not clear it either.
        await host.call("logout");
        assert.equal((await host.call("login_start", { phone: OWNER_PHONE })).error.code, "FLOOD_WAIT");
        assert.equal(made.count("auth.SendCode"), 1);
        rig.advance(3601);
        assert.equal((await host.call("login_start", { phone: OWNER_PHONE })).data.status, "code_sent");
      },
      made,
    );
  });

  it("does not ask for a new QR code during the wait either", async () => {
    const made = world();
    made.qrTtlSeconds = 1;
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS });
        assert.equal((await host.call("login_qr_start")).data.status, "qr_ready");
        // The code runs out, and Telegram answers the request for a new one with a short wait.
        made.onExportQr = () => {
          throw rpcError("FLOOD_WAIT_20", 20);
        };
        const flooded = await host.call("login_qr_wait", { timeout_seconds: 3 });
        assert.equal(flooded.error.code, "FLOOD_WAIT");
        assert.equal(flooded.error.retry_after_seconds, 20);
        made.onExportQr = undefined;
        const requests = made.count("auth.ExportLoginToken");
        // The login is still open, and the next wait is told to wait without Telegram being asked again.
        assert.equal((await host.call("login_status")).data.pending, "qr");
        const early = await host.call("login_qr_wait", { timeout_seconds: 3 });
        assert.equal(early.error.code, "FLOOD_WAIT");
        assert.equal(made.count("auth.ExportLoginToken"), requests);
      },
      made,
    );
  });

  it("treats a flood wait on a code request the same way", async () => {
    const made = world();
    made.onSendCode = () => {
      throw rpcError("FLOOD_WAIT_120", 120);
    };
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS });
        assert.equal((await host.call("login_start", { phone: OWNER_PHONE })).error.retry_after_seconds, 120);
        made.onSendCode = undefined;
        assert.equal((await host.call("login_start", { phone: OWNER_PHONE })).error.code, "FLOOD_WAIT");
        assert.equal(made.count("auth.SendCode"), 1);
      },
      made,
    );
  });
});

describe("new logins per hour", () => {
  it("asks Telegram for a limited number of login codes, whatever the numbers", async () => {
    const made = world();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS });
        for (let index = 0; index < MAX_LOGIN_CODES_PER_HOUR; index += 1) {
          const started = await host.call("login_start", { phone: `+155501${String(10000 + index)}` });
          assert.equal(started.data.status, "code_sent");
        }
        const refused = await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal(refused.error.code, "FLOOD_WAIT");
        assert.ok(Number(refused.error.retry_after_seconds) > 3500);
        assert.equal(made.count("auth.SendCode"), MAX_LOGIN_CODES_PER_HOUR);
        // The login that was under way is still there.
        assert.equal((await host.call("login_status")).data.pending, "code");

        rig.advance(3601);
        assert.equal((await host.call("login_start", { phone: OWNER_PHONE })).data.status, "code_sent");
      },
      made,
    );
  });

  it("counts a code request when it goes out, whatever Telegram answers", async () => {
    const made = world();
    made.onSendCode = () => {
      throw rpcError("PHONE_NUMBER_INVALID");
    };
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS });
        for (let index = 0; index < MAX_LOGIN_CODES_PER_HOUR; index += 1) {
          assert.equal((await host.call("login_start", { phone: OWNER_PHONE })).error.code, "INVALID_INPUT");
        }
        const capped = await host.call("login_start", { phone: OWNER_PHONE });
        assert.equal(capped.error.code, "FLOOD_WAIT");
        assert.match(String(capped.error.message), /at most 3 login codes an hour/);
        assert.equal(made.count("auth.SendCode"), MAX_LOGIN_CODES_PER_HOUR);
      },
      made,
    );
  });

  it("starts a limited number of QR logins", async () => {
    const made = world();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS });
        for (let index = 0; index < MAX_QR_LOGINS_PER_HOUR; index += 1) {
          assert.equal((await host.call("login_qr_start")).data.status, "qr_ready");
        }
        const refused = await host.call("login_qr_start");
        assert.equal(refused.error.code, "FLOOD_WAIT");
        assert.equal(made.count("auth.ExportLoginToken"), MAX_QR_LOGINS_PER_HOUR);
        assert.equal((await host.call("login_status")).data.pending, "qr");
      },
      made,
    );
  });
});

describe("spacing of login calls", () => {
  it("waits its turn before every call that goes to Telegram", async () => {
    const order: string[] = [];
    let exports = 0;
    const client: LoginClient = {
      sendCode: async () => {
        order.push("sendCode");
        return { kind: "code", phoneCodeHash: "hash", delivery: "app" };
      },
      signIn: async () => {
        order.push("signIn");
        return { kind: "password_required" };
      },
      checkPassword: async () => {
        order.push("checkPassword");
        return OWNER;
      },
      exportQr: async () => {
        order.push("exportQr");
        exports += 1;
        // A token that has already run out, so the wait below asks for another at once.
        return { kind: "token", token: Buffer.from(`token-${exports}`), expires: Math.floor(Date.now() / 1000) - 1 };
      },
      waitForQrSignal: async () => "timeout",
      saveSession: () => OWNER_SESSION,
      abandon: async () => undefined,
      revoke: async () => true,
      disconnect: async () => undefined,
    };
    const service = new LoginService({
      connect: { connectFresh: async () => client },
      admit: async () => undefined,
      onAuthorized: async () => undefined,
      rememberSession: () => undefined,
      secrets: () => [],
      pace: async () => {
        order.push("wait");
      },
    });
    await service.startPhone(OWNER_PHONE, "proceed");
    await service.finish({ code: "13579" }, "proceed");
    await service.finish({ password: "correct horse" }, "proceed");
    await service.startQr("proceed");
    await service.waitQr(1, "proceed");
    await service.cancel();
    assert.deepEqual(order, [
      "wait", "sendCode",
      "wait", "signIn",
      "wait", "checkPassword",
      "wait", "exportQr",
      "wait", "exportQr",
    ]);
  });
});
