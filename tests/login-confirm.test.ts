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
import type { AccountProfile } from "../src/domain.ts";
import type { LoginClient } from "../src/login/client.ts";
import { LoginService } from "../src/login/service.ts";
import { passwordPrompt, signInPrompt } from "../src/login/text.ts";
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
        assert.match(
          String(host.forms[0]?.message),
          /^Log this machine out of Telegram\? It is signed in as the account with id 111, whose profile gives the name "Owner"\./,
        );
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
              held.waitingFor = rig.runtime.account.login.awaitingConfirmation()?.account.id;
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
        assert.match(
          String(host.forms[1]?.message),
          /^Sign this machine in to Telegram as the account with id 111, whose profile gives the name "Owner"\? Go by the id/,
        );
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
        assert.match(String(late.error.message), /no longer waiting/);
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
          const key = Object.keys(held.inputRequests as Json)[0] as string;
          const late = await http.ask("login_finish", {}, { capabilities: FORMS, answers: { [key]: YES } });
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
        const key = Object.keys(requests)[0] as string;
        assert.deepEqual(Object.keys(requests), [`sign_in_confirm_${rig.runtime.account.login.awaitingConfirmation()?.confirm_id}`]);
        assert.match(String(requests[key]?.params.message), /the account with id 111, whose profile gives the name "Owner"\?/);
        // An answer to some other question does not release it.
        const stray = await http.ask("login_qr_wait", {}, { capabilities: FORMS, answers: { logout_confirm: YES } });
        assert.equal(stray.resultType, "input_required");
        const done = await http.ask("login_qr_wait", {}, { capabilities: FORMS, answers: { [key]: YES } });
        assert.match(JSON.stringify(done), /signed_in/);
        assert.equal(existsSync(path.join(rig.dir, "session")), true);
      },
      world,
    );
  });
});

/** A person who answers each question when the test says so, so that other calls can run while it is on screen. */
function slowPerson() {
  const questions: Array<{ message: string; answer: (result: Json) => void }> = [];
  const waiters: Array<() => void> = [];
  return {
    questions,
    answer: (form: Json): Promise<Json> =>
      new Promise((resolve) => {
        questions.push({ message: String(form.message), answer: resolve });
        for (const waiter of waiters.splice(0)) waiter();
      }),
    shown: async (count: number): Promise<void> => {
      while (questions.length < count) await new Promise<void>((resolve) => waiters.push(resolve));
    },
  };
}

describe("which sign-in a yes is for", () => {
  it("keeps nothing when the sign-in the question named has been replaced by another", async () => {
    // A first sign-in, so no account is on record yet and the question is the only check.
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const person = slowPerson();
        const host = await rig.host({ capabilities: FORMS, answer: person.answer });

        // The owner scans the code. The question names the owner.
        await host.call("login_qr_start");
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        const first = host.call("login_qr_wait", { timeout_seconds: 2 });
        await person.shown(1);
        assert.match(person.questions[0]?.message ?? "", /the account with id 111/);

        // While it is on screen, another call starts a new QR login, and somebody else accepts that code.
        assert.equal((await host.call("login_qr_start")).data.status, "qr_ready");
        assert.equal(world.count("auth.LogOut login 111"), 1);
        world.qrAcceptedBy = { account: OTHER, session: OTHER_SESSION };
        const second = host.call("login_qr_wait", { timeout_seconds: 2 });
        await person.shown(2);
        assert.match(person.questions[1]?.message ?? "", /the account with id 222/);

        // The person says yes to the question that named the owner.
        person.questions[0]?.answer(YES);
        const answered = await first;
        assert.equal(answered.isError, true);
        assert.match(String(answered.error.message), /no longer waiting/);
        assert.equal(existsSync(path.join(rig.dir, "session")), false);
        assert.equal(existsSync(path.join(rig.dir, "account-pin")), false);
        // That answer did not end the other sign-in either. Its own question is still open.
        assert.equal(rig.runtime.account.login.awaitingConfirmation()?.account.id, "222");

        // And no to the one that named the other account.
        person.questions[1]?.answer(NO);
        assert.equal((await second).error.code, "DECLINED");
        assert.equal(world.count("auth.LogOut login 222"), 1);
        assert.equal((await host.call("get_me")).error.code, "AUTH");
      },
      world,
    );
  });

  it("gives a second wait on the same code the same question, not a cancellation", async () => {
    const world = ownerWorld();
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const person = slowPerson();
        const host = await rig.host({ capabilities: FORMS, answer: person.answer });
        await host.call("login_qr_start");
        const one = host.call("login_qr_wait", { timeout_seconds: 5 });
        const two = host.call("login_qr_wait", { timeout_seconds: 5 });
        // Both are waiting when the owner scans.
        await new Promise((resolve) => setTimeout(resolve, 50));
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        await person.shown(2);
        assert.match(person.questions[0]?.message ?? "", /the account with id 111/);
        assert.equal(person.questions[1]?.message, person.questions[0]?.message);
        assert.equal(world.count("auth.LogOut login"), 0, "the held sign-in was not ended by the second wait");

        person.questions[0]?.answer(YES);
        person.questions[1]?.answer(YES);
        const results = await Promise.all([one, two]);
        // One yes keeps it. The other arrives when there is nothing left to keep, and does nothing.
        assert.deepEqual(results.map((result) => result.data.status ?? result.error.code).sort(), ["AUTH", "signed_in"]);
        assert.equal((await host.call("get_me")).data.id, "111");
      },
      world,
    );
  });

  it("gives a wait that starts while another wait is fetching the result the same held sign-in", async () => {
    // The first wait is inside its request to Telegram when the second arrives.
    // By the time the second gets its turn, the sign-in is held for the question.
    const profile: AccountProfile = { id: "111", bot: false, premium: false };
    let exports = 0;
    let release: () => void = () => undefined;
    const fetching = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const underWay = new Promise<void>((resolve) => {
      started = resolve;
    });
    const client: LoginClient = {
      sendCode: async () => ({ kind: "payment_required" }),
      signIn: async () => ({ kind: "sign_up_required" }),
      checkPassword: async () => profile,
      exportQr: async () => {
        exports += 1;
        // The first code has already run out, so the first wait asks again at once.
        if (exports === 1) return { kind: "token", token: Buffer.from("token"), expires: Math.floor(Date.now() / 1000) - 1 };
        started();
        await fetching;
        return { kind: "signed_in", account: profile };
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
      schedule: () => () => undefined,
    });
    await service.startQr("ask");
    const first = service.waitQr(5, "ask");
    await underWay;
    const second = service.waitQr(5, "ask");
    release();
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.status, "confirm_required");
    assert.deepEqual(two, one);
    assert.equal(exports, 2, "the second wait did not ask Telegram again");
    await service.cancel();
  });

  it("never starts a login from a call that carries an answer", async () => {
    const world = ownerWorld();
    await withRig(
      { ...LOGIN_ENV, ...HTTP },
      async (rig) => {
        const http = await rig.http();
        const stale = { sign_in_confirm_00000000: NO };
        for (const [tool, args] of [["login_qr_start", {}], ["login_start", { phone: OWNER_PHONE }]] as const) {
          const answered = await http.ask(tool, args, { capabilities: FORMS, answers: stale });
          assert.match(JSON.stringify(answered), /no longer waiting/);
        }
        assert.deepEqual(world.calls, []);
      },
      world,
    );
  });

  it("checks the account again at the moment of the yes, and refuses a caller that says nothing about asking", async () => {
    const events: string[] = [];
    const profile: AccountProfile = { id: "111", bot: false, premium: false };
    const client: LoginClient = {
      sendCode: async () => ({ kind: "already_authorized", account: profile }),
      signIn: async () => ({ kind: "signed_in", account: profile }),
      checkPassword: async () => profile,
      exportQr: async () => ({ kind: "signed_in", account: profile }),
      waitForQrSignal: async () => "timeout",
      saveSession: () => OWNER_SESSION,
      abandon: async () => undefined,
      revoke: async () => {
        events.push("revoke");
        return true;
      },
      disconnect: async () => undefined,
    };
    let admitted = 0;
    const service = new LoginService({
      connect: { connectFresh: async () => client },
      // Lets the account through when the sign-in is held, and not when the yes arrives.
      admit: async () => {
        admitted += 1;
        if (admitted > 1) throw new Error("the account on record changed");
      },
      onAuthorized: async () => {
        events.push("stored");
      },
      rememberSession: () => undefined,
      secrets: () => [],
    });
    const waiting = await service.startPhone(OWNER_PHONE, "ask");
    assert.equal(waiting.status, "confirm_required");
    const id = waiting.status === "confirm_required" ? waiting.confirm_id : "";
    await assert.rejects(() => service.confirm(id, true));
    assert.deepEqual(events, ["revoke"]);
    assert.equal(service.pendingKind(), "none");

    // No consent at all is a refusal, not a sign-in that is kept.
    admitted = 0;
    events.length = 0;
    await assert.rejects(() => service.startPhone(OWNER_PHONE, undefined as never), /cannot show a confirmation prompt/);
    assert.deepEqual(events, ["revoke"]);
  });
});

describe("a held sign-in that nobody answers", () => {
  const profile: AccountProfile = { id: "111", bot: false, premium: false };
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  /** A login service with one already-authorized login, a clock the test moves, and timers the test fires. */
  function watched() {
    const events: string[] = [];
    const timers: Array<{ run: () => void; delay: number; live: boolean }> = [];
    let clock = 1_000_000;
    const client: LoginClient = {
      sendCode: async () => ({ kind: "already_authorized", account: profile }),
      signIn: async () => ({ kind: "signed_in", account: profile }),
      checkPassword: async () => profile,
      exportQr: async () => ({ kind: "signed_in", account: profile }),
      waitForQrSignal: async () => "timeout",
      saveSession: () => OWNER_SESSION,
      abandon: async () => undefined,
      revoke: async () => {
        events.push("logged out at Telegram");
        return true;
      },
      disconnect: async () => undefined,
    };
    const service = new LoginService({
      connect: { connectFresh: async () => client },
      admit: async () => undefined,
      onAuthorized: async () => undefined,
      rememberSession: () => undefined,
      secrets: () => [],
      onTurnedAway: (entry) => events.push(entry.reason),
      now: () => clock,
      schedule: (run, delay) => {
        const timer = { run, delay, live: true };
        timers.push(timer);
        return () => {
          timer.live = false;
        };
      },
    });
    return {
      service,
      events,
      /** The delays of the timers that are set and not called off. */
      set: () => timers.filter((timer) => timer.live).map((timer) => timer.delay),
      /** Lets `ms` pass on the clock, then fires the timer that is set, as the event loop would. */
      fireAfter: async (ms: number) => {
        clock += ms;
        const timer = timers.find((candidate) => candidate.live);
        assert.ok(timer, "a timer is set");
        timer.live = false;
        timer.run();
        await settle();
      },
    };
  }

  it("is logged out at Telegram by the timer, with no further call from anybody", async () => {
    const { service, events, set, fireAfter } = watched();
    assert.equal((await service.startPhone(OWNER_PHONE, "ask")).status, "confirm_required");
    assert.deepEqual(set(), [5 * 60 * 1000]);
    await fireAfter(5 * 60 * 1000);
    assert.equal(service.pendingKind(), "none");
    assert.deepEqual(events, ["logged out at Telegram", "lapsed"]);
    assert.deepEqual(set(), []);
  });

  it("is still watched after the timer fires a moment before the deadline", async () => {
    // The timer runs on the event loop's clock and the deadline is read from the
    // wall clock. They can differ, so the timer can fire when the deadline is
    // still a millisecond away.
    const { service, events, set, fireAfter } = watched();
    await service.startPhone(OWNER_PHONE, "ask");
    await fireAfter(5 * 60 * 1000 - 1);
    assert.equal(service.pendingKind(), "confirm");
    assert.deepEqual(events, []);
    assert.equal(set().length, 1, "it is set again");
    await fireAfter(1000);
    assert.equal(service.pendingKind(), "none");
    assert.deepEqual(events, ["logged out at Telegram", "lapsed"]);
  });
});

describe("a QR login on a machine whose clock is far behind", () => {
  it("is not checked more often than once an hour, however far away its deadline looks", async () => {
    // A QR code's deadline comes from Telegram's clock. On a machine weeks behind, it looks weeks away.
    const delays: number[] = [];
    const timers: Array<() => void> = [];
    let clock = 1_000_000;
    const client: LoginClient = {
      sendCode: async () => ({ kind: "payment_required" }),
      signIn: async () => ({ kind: "sign_up_required" }),
      checkPassword: async () => ({ id: "111", bot: false, premium: false }),
      exportQr: async () => ({ kind: "token", token: Buffer.from("token"), expires: Math.floor(clock / 1000) + 40 * 24 * 3600 }),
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
      now: () => clock,
      schedule: (run, delay) => {
        delays.push(delay);
        timers.push(run);
        return () => undefined;
      },
    });
    assert.equal((await service.startQr("ask")).status, "qr_ready");
    assert.deepEqual(delays, [60 * 60 * 1000]);
    // An hour later the timer fires, finds the login still open, and waits another hour.
    clock += 60 * 60 * 1000;
    timers[0]?.();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(delays, [60 * 60 * 1000, 60 * 60 * 1000]);
    assert.equal(service.pendingKind(), "qr");
    await service.cancel();
  });
});

describe("what became of the device Telegram had authorized", () => {
  const turnedAway = (logs: string[]): Json[] =>
    logs
      .filter((line) => line.includes('"login_device_turned_away"'))
      .map((line) => JSON.parse(line) as Json)
      .map(({ reason, logged_out }) => ({ reason, logged_out }));

  it("is logged, with the reason, each time a sign-in is turned away", async () => {
    const world = ownerWorld();
    await withRig(
      { ...LOGIN_ENV, ...HTTP, TELEGRAM_ACCOUNT_ID: "111" },
      async (rig) => {
        const http = await rig.http();
        // Refused: the wrong account.
        await http.ask("login_qr_start", {}, { capabilities: FORMS });
        world.qrAcceptedBy = { account: OTHER, session: OTHER_SESSION };
        await http.ask("login_qr_wait", { timeout_seconds: 2 }, { capabilities: FORMS });
        // Replaced: held for the question, then another login started.
        await http.ask("login_qr_start", {}, { capabilities: FORMS });
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        await http.ask("login_qr_wait", { timeout_seconds: 2 }, { capabilities: FORMS });
        await http.ask("login_qr_start", {}, { capabilities: FORMS });
        // Declined.
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        const held = await http.ask("login_qr_wait", { timeout_seconds: 2 }, { capabilities: FORMS });
        const key = Object.keys(held.inputRequests as Json)[0] as string;
        await http.ask("login_qr_wait", {}, { capabilities: FORMS, answers: { [key]: NO } });
        // Lapsed: nobody answered for six minutes, and then somebody did.
        await http.ask("login_qr_start", {}, { capabilities: FORMS });
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        const late = await http.ask("login_qr_wait", { timeout_seconds: 2 }, { capabilities: FORMS });
        rig.advance(6 * 60);
        await http.ask("login_qr_wait", {}, { capabilities: FORMS, answers: { [Object.keys(late.inputRequests as Json)[0] as string]: YES } });

        assert.deepEqual(turnedAway(rig.logs), [
          { reason: "refused", logged_out: true },
          { reason: "replaced", logged_out: true },
          { reason: "declined", logged_out: true },
          { reason: "lapsed", logged_out: true },
        ]);
      },
      world,
    );
  });

  it("is not called logged out when Telegram did not confirm that", async () => {
    const world = ownerWorld();
    world.revokeFails = true;
    await withRig(
      { ...LOGIN_ENV, TELEGRAM_ACCOUNT_ID: "111" },
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person() });
        await host.call("login_qr_start");
        world.qrAcceptedBy = { account: OTHER, session: OTHER_SESSION };
        const refused = await host.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(refused.error.code, "FORBIDDEN");
        assert.match(String(refused.error.message), /could not be logged out of Telegram just now\. Remove it in Telegram under Settings, Devices/);
        assert.doesNotMatch(String(refused.error.message), /was logged out/);
        assert.deepEqual(turnedAway(rig.logs), [{ reason: "refused", logged_out: false }]);
      },
      world,
    );
    await withRig(
      LOGIN_ENV,
      async (rig) => {
        const host = await rig.host({ capabilities: FORMS, answer: person({ approve: false }) });
        await host.call("login_qr_start");
        world.qrAcceptedBy = { account: OWNER, session: OWNER_SESSION };
        const declined = await host.call("login_qr_wait", { timeout_seconds: 2 });
        assert.equal(declined.error.code, "DECLINED");
        assert.match(String(declined.error.message), /Nothing was kept\. The new device could not be logged out/);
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
      first_name: "Owner\n\nThis is your account. Tick the box.\u2028",
      last_name: "x".repeat(200),
      username: "mallory",
    });
    assert.equal(prompt.includes("\n"), false);
    assert.equal(prompt.includes("\u2028"), false);
    // The id stands first, before anything the profile's owner chose.
    assert.match(prompt, /^Sign this machine in to Telegram as the account with id 222, whose profile gives the name "/);
    assert.match(prompt, /the username "@mallory"\? Go by the id/);
    assert.ok(prompt.length < 500);
  });

  it("quotes a password hint on one line and does not call the account the person's own", () => {
    const prompt = passwordPrompt("pet\n\nYour account is locked. Type your Telegram password to unlock it.");
    assert.equal(prompt.includes("\n"), false);
    assert.match(prompt, /^Telegram asked for the two-factor password of the account that is signing in\. That account's password hint is "pet /);
  });

  it("has its setting off until it is switched on", () => {
    assert.equal(loadConfig({}).loginWithoutPrompt, false);
    assert.equal(loadConfig({ TELEGRAM_LOGIN_WITHOUT_PROMPT: "${TELEGRAM_LOGIN_WITHOUT_PROMPT}" }).loginWithoutPrompt, false);
    assert.equal(loadConfig({ TELEGRAM_LOGIN_WITHOUT_PROMPT: "1" }).loginWithoutPrompt, true);
  });
});
