import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type CallToolResult as SdkCallToolResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { TelegramAccount } from "../account.js";
import type { ConfirmRequired, Consent } from "../login/service.js";
import {
  API_PROMPT,
  CODE_PROMPT,
  CONFIRM_WAITING,
  ENTER_IN_CHAT,
  ENTER_IN_FORM,
  LOGIN_FLOOD_WAIT,
  LOGOUT_DECLINED,
  NO_FORM_FOR_API,
  NO_FORM_FOR_CODE,
  NO_FORM_FOR_PASSWORD,
  NO_PROMPT_FOR_LOGIN,
  NO_PROMPT_FOR_LOGOUT,
  SECRETS,
  SECRETS_IN_CHAT_ALLOWED,
  TOOL_FAILED,
  logoutPrompt,
  passwordPrompt,
  signInPrompt,
} from "../login/text.js";
import { encodeQrPng } from "../login/qr.js";
import { failure, toCallToolResult, type ToolResult } from "../result.js";
import { clientCanPrompt } from "./register.js";

// The forms say what they are for and nothing about where the value ends up.
// A form's contents pass through the app, and the server cannot speak for the app.
const CODE_FORM = {
  type: "object" as const,
  properties: {
    code: { type: "string" as const, title: "Telegram login code", description: "The code Telegram just sent." },
  },
  required: ["code"],
};

const PASSWORD_FORM = {
  type: "object" as const,
  properties: {
    password: { type: "string" as const, title: "Two-factor password", description: "Your Telegram cloud password." },
  },
  required: ["password"],
};

const API_FORM = {
  type: "object" as const,
  properties: {
    api_id: { type: "string" as const, title: "api_id", description: "The numeric api_id from my.telegram.org." },
    api_hash: { type: "string" as const, title: "api_hash", description: "The api_hash from my.telegram.org." },
  },
  required: ["api_id", "api_hash"],
};

/** A yes or no question. The box starts ticked, so Accept means yes, as in the prompt before a send. */
function yesNoForm(title: string) {
  return {
    type: "object" as const,
    properties: { confirm: { type: "boolean" as const, title, default: true } },
    required: ["confirm"],
  };
}

const confirmAnswer = z.object({ confirm: z.boolean() });
/**
 * The question about a held sign-in is keyed by that sign-in's own id, and the
 * answer comes back under the same key. So an answer says which sign-in it is
 * about, and the server never has to guess from whatever happens to be held.
 */
const SIGN_IN_KEY_PREFIX = "sign_in_confirm_";

const MAX_CODE_CHARS = 32;
const MAX_PASSWORD_CHARS = 256;
const MAX_API_ID_CHARS = 16;
const MAX_API_HASH_CHARS = 128;

const codeAnswer = z.object({ code: z.string().trim().min(1).max(MAX_CODE_CHARS) });
const passwordAnswer = z.object({ password: z.string().min(1).max(MAX_PASSWORD_CHARS) });
const apiAnswer = z.object({
  api_id: z.string().trim().regex(/^\d+$/).max(MAX_API_ID_CHARS),
  api_hash: z.string().trim().min(16).max(MAX_API_HASH_CHARS),
});

const emptySchema = z.object({});
const phoneSchema = z.object({ phone: z.string().max(32) });
// Offered only when the owner allowed secrets in the chat. The same limits as the
// forms: an argument is as long as its caller likes otherwise.
const finishSchema = z.object({
  code: z.string().max(MAX_CODE_CHARS).optional(),
  password: z.string().max(MAX_PASSWORD_CHARS).optional(),
});
const qrWaitSchema = z.object({
  timeout_seconds: z.number().int().min(1).max(60).optional(),
});
const logoutSchema = z.object({
  forget_api_credentials: z.boolean().optional(),
});
const saveSchema = z.object({
  api_id: z.string().max(MAX_API_ID_CHARS).optional(),
  api_hash: z.string().max(MAX_API_HASH_CHARS).optional(),
});

export type SecretDecision = "elicit" | "declined" | "form" | "args" | "invalid" | "unavailable";

/**
 * Where a secret comes from.
 *
 * When the app can show a form, it comes from that form, and a declined form is
 * not replaced with a value from the tool arguments. When the app cannot, the
 * only way left is for the person to type the secret into the chat and for the
 * assistant to pass it on. The assistant, the chat history and the model
 * provider then all have it, so that way is closed unless the owner opened it.
 */
export function decideSecretSource(input: {
  canPrompt: boolean;
  form: "none" | "declined" | "accepted" | "invalid";
  argumentsAllowed?: boolean;
}): SecretDecision {
  switch (input.form) {
    case "declined":
      return "declined";
    case "invalid":
      return "invalid";
    case "accepted":
      return "form";
    case "none":
      if (input.canPrompt) return "elicit";
      return input.argumentsAllowed ? "args" : "unavailable";
    default: {
      const unexpected: never = input.form;
      return unexpected;
    }
  }
}

export const loginToolNames = [
  "login_status",
  "save_api_credentials",
  "login_start",
  "login_finish",
  "login_qr_start",
  "login_qr_wait",
  "logout",
] as const;

const LOGIN_STATUS_DESCRIPTION =
  "Whether this machine is signed in to Telegram, whether the login tools are turned on, and the next step if it is not signed in. The result has no phone number, api_hash, or session string. Follow next_step. Do not print secrets.";

const SAVE_API_DESCRIPTION =
  "Saves api_id and api_hash into a private file on this machine. Prefer the plugin setup fields, which keep the hash out of the conversation altogether. " +
  "Call this with no arguments. The server asks for the values in a form the app shows. On an app that cannot show a form it refuses. " +
  SECRETS;

const LOGIN_START_DESCRIPTION =
  "Asks Telegram to send a login code to a phone number in international format, such as +15551212. " +
  "Does nothing if this machine is already signed in. The result does not echo the phone number. " +
  "The code goes to login_finish. On an app that cannot show a form this tool refuses, because the code could not be entered without passing through the chat. " +
  SECRETS;

const LOGIN_FINISH_DESCRIPTION =
  "Completes a phone or QR login with the code or the two-factor password. Call it with no arguments. " +
  "The server asks the person in a form the app shows, and that answer is the one that is used. " +
  "On an app that cannot show a form it refuses. " +
  SECRETS;

const LOGIN_QR_START_DESCRIPTION =
  "Starts a QR login and returns an image to scan. Show the image. " +
  "The user opens Telegram on a phone that is already signed in, then Settings, Devices, Link Desktop Device, and scans. " +
  "If the image is not visible, render a QR from login_url instead of pasting that URL as text. Then call login_qr_wait. " +
  "Do not print a session string. " +
  SECRETS;

const LOGIN_QR_WAIT_DESCRIPTION =
  "Waits for the QR code to be scanned. Call it after login_qr_start. " +
  "If the result is pending, call it again. If the result is password_required, call login_finish and the server asks for the password in a form. " +
  "Do not print a session string.";

const LOGOUT_DESCRIPTION =
  "Logs this device out of Telegram, deletes the local session file, and stops using a session that was set in the environment. " +
  "forget_api_credentials also deletes api_id and api_hash stored in the local file. Values set in the plugin setup stay there until those fields are cleared. " +
  "The result does not include the session or the hash.";

/** The descriptions as they are without TELEGRAM_LOGIN_SECRETS_IN_CHAT. With it, the three tools that take a secret say so. */
export const loginToolDescriptions = {
  login_status: LOGIN_STATUS_DESCRIPTION,
  save_api_credentials: SAVE_API_DESCRIPTION,
  login_start: LOGIN_START_DESCRIPTION,
  login_finish: LOGIN_FINISH_DESCRIPTION,
  login_qr_start: LOGIN_QR_START_DESCRIPTION,
  login_qr_wait: LOGIN_QR_WAIT_DESCRIPTION,
  logout: LOGOUT_DESCRIPTION,
} as const;

/** How the next secret can reach the server from the app that made this call. */
type SecretEntry = "form" | "chat" | "none";

export function registerLoginTools(server: McpServer, account: TelegramAccount): void {
  const tools = guardedRegistrar(server, account);
  tools.registerTool(
    "login_status",
    {
      title: "Login status",
      description: LOGIN_STATUS_DESCRIPTION,
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (_args: unknown, ctx: ServerContext) => presented(await account.status({ canAsk: hostCanPrompt(server, ctx) })),
  );

  // Everything below changes which account this machine is signed in as, or
  // whether it is signed in at all. Text that arrives in a chat can ask the
  // assistant for any of it, so none of it exists until the owner turns it on,
  // outside the chat. The same goes for the HTTP transport, where these tools
  // would otherwise be open to whoever holds the bearer token.
  if (!account.loginTools) return;

  // Without the owner's say-so the tools that need a secret have no argument to
  // put one in. With it, the arguments exist and the descriptions say so.
  const inChat = account.secretsInChat;
  const note = inChat ? ` ${SECRETS_IN_CHAT_ALLOWED}` : "";
  const entryFor = (ctx: ServerContext): SecretEntry => {
    if (hostCanPrompt(server, ctx)) return "form";
    return inChat ? "chat" : "none";
  };

  // A logout and a new sign-in are each put to the person as a yes or no
  // question, through the app and not through the assistant. An app that cannot
  // show the question gets a refusal, unless the owner said to go ahead without it.
  const consentFor = (ctx: ServerContext): Consent => {
    if (hostCanPrompt(server, ctx)) return "ask";
    return account.withoutPrompt ? "proceed" : "refuse";
  };
  const askSignIn = (waiting: ConfirmRequired) =>
    inputRequired({
      inputRequests: {
        [`${SIGN_IN_KEY_PREFIX}${waiting.confirm_id}`]: inputRequired.elicit({
          message: signInPrompt(waiting.account),
          requestedSchema: yesNoForm("Sign in"),
        }),
      },
    });
  /**
   * Telegram accepted a login and the server is holding it until the person
   * answers. An answer is applied to the sign-in it names and to no other.
   * Without an answer the question is put (again), or the caller is told where
   * it is waiting.
   */
  const settleHeld = async (ctx: ServerContext): Promise<SdkCallToolResult | ReturnType<typeof askSignIn>> => {
    const answer = signInAnswer(ctx);
    if (answer) return presented(await account.loginConfirm(answer.id, answer.yes));
    const waiting = account.login.awaitingConfirmation();
    if (waiting && hostCanPrompt(server, ctx)) return askSignIn(waiting);
    return presented(failure("FORBIDDEN", CONFIRM_WAITING));
  };
  /**
   * True when this call carries an answer about a held sign-in. Such a call is
   * the second half of an earlier one, so it settles that answer and does
   * nothing else. In particular it never starts a login, whatever became of
   * the sign-in it was about.
   */
  const answersHeld = (ctx: ServerContext): boolean => signInAnswer(ctx) !== undefined;
  /** Turns "Telegram accepted it, now ask" into the question. Anything else is left for the caller to present. */
  const heldOr = <T>(result: ToolResult<T>): ReturnType<typeof askSignIn> | undefined => {
    if (!result.ok) return undefined;
    const data = result.data as Partial<ConfirmRequired>;
    if (data.status !== "confirm_required" || !data.confirm_id || !data.account) return undefined;
    return askSignIn({ status: "confirm_required", confirm_id: data.confirm_id, account: data.account });
  };

  tools.registerTool(
    "save_api_credentials",
    {
      title: "Save API credentials",
      description: SAVE_API_DESCRIPTION + note,
      inputSchema: inChat ? saveSchema : emptySchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args: unknown, ctx: ServerContext) => {
      if (account.credentialsFromEnvironment()) {
        return presented(await account.saveApi("", ""));
      }
      const decision = readDecision(ctx, "api_credentials", apiAnswer);
      const source = decideSecretSource({ canPrompt: hostCanPrompt(server, ctx), form: decision.form, argumentsAllowed: inChat });
      if (source === "elicit") {
        return inputRequired({
          inputRequests: {
            api_credentials: inputRequired.elicit({ message: API_PROMPT, requestedSchema: API_FORM }),
          },
        });
      }
      if (source === "declined") return declined("The API credential form was declined. Nothing was saved.");
      if (source === "invalid") return invalid("The API credential form could not be read. Submit it again. The values were not shown.");
      if (source === "unavailable") return presented(failure("FORBIDDEN", NO_FORM_FOR_API));
      const fields = source === "form" ? decision.fields : argumentFields(saveSchema, args);
      if (!fields?.api_id || !fields.api_hash) {
        return invalid("api_id and api_hash are required. The values were not shown.");
      }
      return presented(await account.saveApi(fields.api_id, fields.api_hash));
    },
  );

  tools.registerTool(
    "login_start",
    {
      title: "Start phone login",
      description: LOGIN_START_DESCRIPTION + note,
      inputSchema: phoneSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: unknown, ctx: ServerContext) => {
      const parsed = phoneSchema.safeParse(args);
      const phone = parsed.success ? parsed.data.phone.trim() : "";
      if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
        return invalid("The phone number must be in international format, starting with +. The value was not shown.");
      }
      // The answer to a sign-in this tool left waiting. Otherwise a new login replaces whatever was under way.
      if (answersHeld(ctx)) return settleHeld(ctx);
      // Both asked before Telegram is: a login that could not be confirmed, or a
      // code that could not be entered from this app, is not worth starting.
      const consent = consentFor(ctx);
      if (consent === "refuse") return presented(failure("FORBIDDEN", NO_PROMPT_FOR_LOGIN));
      const entry = entryFor(ctx);
      if (entry === "none") return presented(failure("FORBIDDEN", NO_FORM_FOR_CODE));
      const started = await account.loginStart(phone, consent);
      return heldOr(started) ?? presented(withEntry(started, entry));
    },
  );

  tools.registerTool(
    "login_finish",
    {
      title: "Finish login",
      description: LOGIN_FINISH_DESCRIPTION + note,
      inputSchema: inChat ? finishSchema : emptySchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: unknown, ctx: ServerContext) => {
      const pending = account.login.pendingKind();
      if (pending === "confirm" || answersHeld(ctx)) return settleHeld(ctx);
      const consent = consentFor(ctx);
      // Nothing is waiting for a code or a password. The service says so, and no argument is looked at.
      if (pending !== "code" && pending !== "password") return presented(await account.loginFinish({}, consent));
      // Said before the form is shown, so nobody types a code that cannot be sent yet.
      const wait = account.login.waitSeconds();
      if (wait > 0) return presented(failure("FLOOD_WAIT", LOGIN_FLOOD_WAIT, wait));
      const decision = readDecision(ctx, "login_secret", pending === "password" ? passwordAnswer : codeAnswer);
      const entry = entryFor(ctx);
      const source = decideSecretSource({ canPrompt: entry === "form", form: decision.form, argumentsAllowed: inChat });
      if (source === "declined") return declined("The sign-in form was declined. Nothing was sent to Telegram.");
      if (source === "invalid") return invalid("The sign-in form could not be read. Submit it again. The value was not shown.");
      if (source === "unavailable") {
        return presented(failure("FORBIDDEN", pending === "password" ? NO_FORM_FOR_PASSWORD : NO_FORM_FOR_CODE));
      }
      if (source === "elicit") {
        return inputRequired({
          inputRequests: {
            login_secret: inputRequired.elicit(
              pending === "password"
                ? { message: passwordPrompt(account.login.passwordHint()), requestedSchema: PASSWORD_FORM }
                : { message: CODE_PROMPT, requestedSchema: CODE_FORM },
            ),
          },
        });
      }
      const fields = source === "form" ? decision.fields : argumentFields(finishSchema, args);
      const finished = await account.loginFinish(
        {
          ...(fields?.code ? { code: fields.code.trim() } : {}),
          ...(fields?.password ? { password: fields.password } : {}),
        },
        consent,
      );
      return heldOr(finished) ?? presented(entry === "none" ? finished : withEntry(finished, entry));
    },
  );

  tools.registerTool(
    "login_qr_start",
    {
      title: "Start QR login",
      description: LOGIN_QR_START_DESCRIPTION,
      inputSchema: emptySchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (_args: unknown, ctx: ServerContext) => {
      if (answersHeld(ctx)) return settleHeld(ctx);
      const consent = consentFor(ctx);
      if (consent === "refuse") return presented(failure("FORBIDDEN", NO_PROMPT_FOR_LOGIN));
      const started = await account.loginQrStart(consent);
      return heldOr(started) ?? presentQr(account, started, entryFor(ctx));
    },
  );

  tools.registerTool(
    "login_qr_wait",
    {
      title: "Wait for QR login",
      description: LOGIN_QR_WAIT_DESCRIPTION,
      inputSchema: qrWaitSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: unknown, ctx: ServerContext) => {
      if (account.login.pendingKind() === "confirm" || answersHeld(ctx)) return settleHeld(ctx);
      const parsed = qrWaitSchema.safeParse(args);
      const timeout = parsed.success ? (parsed.data.timeout_seconds ?? 25) : 25;
      const waited = await account.loginQrWait(timeout, consentFor(ctx));
      return heldOr(waited) ?? presentQr(account, waited, entryFor(ctx));
    },
  );

  tools.registerTool(
    "logout",
    {
      title: "Log out",
      description: LOGOUT_DESCRIPTION,
      inputSchema: logoutSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args: unknown, ctx: ServerContext) => {
      const parsed = logoutSchema.safeParse(args);
      const forget = parsed.success ? parsed.data.forget_api_credentials === true : false;
      // The question names what was asked for, and its key does too: a yes to
      // "log out" is not a yes to "log out and delete the credentials".
      const key = forget ? "logout_and_forget_confirm" : "logout_confirm";
      const answer = readYesNo(ctx, key);
      if (answer === "declined") {
        account.logoutDeclined();
        return declined(LOGOUT_DECLINED);
      }
      if (answer === "none") {
        if (hostCanPrompt(server, ctx)) {
          return inputRequired({
            inputRequests: {
              [key]: inputRequired.elicit({
                message: logoutPrompt(await account.accountForLogout(), forget),
                requestedSchema: yesNoForm("Log out"),
              }),
            },
          });
        }
        if (!account.withoutPrompt) return presented(failure("FORBIDDEN", NO_PROMPT_FOR_LOGOUT));
      }
      return presented(await account.logout(forget));
    },
  );
}

/**
 * Registers a login tool so that an error its handler did not expect never
 * leaves as it is. The SDK hands a thrown error's text to the assistant as the
 * tool's result, and an error from the file system names the data directory.
 * The result is a fixed sentence instead, and the server log gets a line.
 */
function guardedRegistrar(server: McpServer, account: TelegramAccount): Pick<McpServer, "registerTool"> {
  const register = server.registerTool.bind(server) as unknown as (...parts: unknown[]) => unknown;
  const registerTool = ((name: string, config: unknown, handler: (...args: unknown[]) => unknown) =>
    register(name, config, async (...args: unknown[]) => {
      try {
        return await handler(...args);
      } catch (err) {
        account.toolFailed(name, err);
        return presented(failure("INTERNAL", TOOL_FAILED));
      }
    })) as McpServer["registerTool"];
  return { registerTool };
}

/**
 * A QR login needs no code, so it is the way in for an app that cannot show a
 * form, once the owner has let that app sign in without the question. It can still end with
 * Telegram asking for a two-factor password. On an app with no way to enter one,
 * the login is stopped there instead of left waiting for a password that could
 * only come through the chat.
 */
async function presentQr(
  account: TelegramAccount,
  result: ToolResult<{ status?: string; login_url?: string }>,
  entry: SecretEntry,
): Promise<SdkCallToolResult> {
  if (!result.ok) return presented(result);
  if (result.data.status === "password_required") {
    if (entry === "none") {
      await account.release();
      return presented(failure("FORBIDDEN", NO_FORM_FOR_PASSWORD));
    }
    return presented(withEntry(result, entry));
  }
  const url = result.data.login_url;
  if ((result.data.status !== "qr_ready" && result.data.status !== "qr_refreshed") || !url) {
    return presented(result);
  }
  const png = await encodeQrPng(url);
  return presented(result, [{ data: png, mimeType: "image/png" }]);
}

/** Ends a result that waits for a code or a password with how to enter it from this app. */
function withEntry<T>(result: ToolResult<T>, entry: "form" | "chat"): ToolResult<T> {
  if (!result.ok) return result;
  const data = result.data as { status?: string; next_step?: string };
  if (data.status !== "code_sent" && data.status !== "password_required") return result;
  const how = entry === "form" ? ENTER_IN_FORM : ENTER_IN_CHAT;
  return { ok: true, data: { ...result.data, next_step: `${data.next_step ?? ""}${how}`.trim() } };
}

function presented(result: ToolResult<unknown>, images?: Parameters<typeof toCallToolResult>[1]): SdkCallToolResult {
  return toCallToolResult(result, images) as SdkCallToolResult;
}

function declined(message: string): SdkCallToolResult {
  return presented(failure("DECLINED", message));
}

function invalid(message: string): SdkCallToolResult {
  return presented(failure("INVALID_INPUT", message));
}

interface PromptCapabilities {
  elicitation?: { form?: unknown; url?: unknown };
}

function hostCanPrompt(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities()) as
    | PromptCapabilities
    | undefined;
  return clientCanPrompt(capabilities);
}

interface SecretFields {
  code?: string;
  password?: string;
  api_id?: string;
  api_hash?: string;
}

function readDecision<T extends z.ZodType>(
  ctx: ServerContext,
  key: string,
  schema: T,
): { form: "none" | "declined" | "accepted" | "invalid"; fields?: SecretFields } {
  const view = inputResponse(ctx.mcpReq.inputResponses, key);
  if (view.kind !== "elicit") return { form: "none" };
  if (view.action !== "accept") return { form: "declined" };
  const parsed = acceptedContent(ctx.mcpReq.inputResponses, key, schema);
  if (!parsed) return { form: "invalid" };
  return { form: "accepted", fields: parsed as SecretFields };
}

/**
 * The person's answer to a yes or no question. It comes from the app's side of
 * the protocol, outside the tool arguments, so the assistant cannot supply it.
 * Anything but an accepted form with the box ticked is a no.
 */
function readYesNo(ctx: ServerContext, key: string): "none" | "accepted" | "declined" {
  const view = inputResponse(ctx.mcpReq.inputResponses, key);
  if (view.kind !== "elicit") return "none";
  if (view.action !== "accept") return "declined";
  return acceptedContent(ctx.mcpReq.inputResponses, key, confirmAnswer)?.confirm === true ? "accepted" : "declined";
}

/** The answer this call carries about a held sign-in, with the id of the sign-in it is about. */
function signInAnswer(ctx: ServerContext): { id: string; yes: boolean } | undefined {
  const responses = ctx.mcpReq.inputResponses;
  if (typeof responses !== "object" || responses === null) return undefined;
  for (const key of Object.keys(responses)) {
    if (!key.startsWith(SIGN_IN_KEY_PREFIX)) continue;
    const answer = readYesNo(ctx, key);
    if (answer !== "none") return { id: key.slice(SIGN_IN_KEY_PREFIX.length), yes: answer === "accepted" };
  }
  return undefined;
}

function argumentFields<T extends z.ZodType>(schema: T, args: unknown): SecretFields | undefined {
  const parsed = schema.safeParse(args);
  if (!parsed.success) return undefined;
  return parsed.data as SecretFields;
}
