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
import { LOGIN_FLOOD_WAIT, SECURE_FORM } from "../login/text.js";
import { encodeQrPng } from "../login/qr.js";
import { failure, toCallToolResult, type ToolResult } from "../result.js";
import { clientCanPrompt } from "./register.js";

const CODE_FORM = {
  type: "object" as const,
  properties: {
    code: {
      type: "string" as const,
      title: "Telegram login code",
      description: "The code Telegram just sent. It stays in this form.",
    },
  },
  required: ["code"],
};

const PASSWORD_FORM = {
  type: "object" as const,
  properties: {
    password: {
      type: "string" as const,
      title: "Two-factor password",
      description: "Your Telegram cloud password. It stays in this form.",
    },
  },
  required: ["password"],
};

const API_FORM = {
  type: "object" as const,
  properties: {
    api_id: { type: "string" as const, title: "api_id", description: "The numeric api_id from my.telegram.org." },
    api_hash: {
      type: "string" as const,
      title: "api_hash",
      description: "The api_hash from my.telegram.org. It stays in this form.",
    },
  },
  required: ["api_id", "api_hash"],
};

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
// The same limits as the forms. An argument is as long as its caller likes otherwise.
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

export type SecretDecision = "elicit" | "declined" | "form" | "args" | "invalid";

/**
 * When the host can show a form, the secret comes from that form and a declined
 * form is not replaced with a value the model put in the tool arguments.
 */
export function decideSecretSource(input: { canPrompt: boolean; form: "none" | "declined" | "accepted" | "invalid" }): SecretDecision {
  switch (input.form) {
    case "declined":
      return "declined";
    case "invalid":
      return "invalid";
    case "accepted":
      return "form";
    case "none":
      return input.canPrompt ? "elicit" : "args";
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
  "Saves api_id and api_hash into a private file on this machine. Prefer the plugin setup fields so the hash never enters the chat. " +
  "Call this with no arguments. When this app can show a form, the server asks for the values there. Do not ask for them in the chat. " +
  SECURE_FORM;

const LOGIN_START_DESCRIPTION =
  "Asks Telegram to send a login code to a phone number in international format, such as +15551212. " +
  "Does nothing if this machine is already signed in. The result does not echo the phone number. " +
  "The code itself goes to login_finish, never into the chat. " +
  SECURE_FORM;

const LOGIN_FINISH_DESCRIPTION =
  "Completes a phone or QR login with the code or the two-factor password. Call it with no arguments. " +
  "When this app can show a form, the server asks the person there, and that answer is the one that is used. " +
  "Do not put the code or the password in the chat or in the tool arguments when a form is available. " +
  SECURE_FORM;

const LOGIN_QR_START_DESCRIPTION =
  "Starts a QR login and returns an image to scan. Show the image. " +
  "The user opens Telegram on a phone that is already signed in, then Settings, Devices, Link Desktop Device, and scans. " +
  "If the image is not visible, render a QR from login_url instead of pasting that URL as text. Then call login_qr_wait. " +
  "Do not print a session string. " +
  SECURE_FORM;

const LOGIN_QR_WAIT_DESCRIPTION =
  "Waits for the QR code to be scanned. Call it after login_qr_start. " +
  "If the result is pending, call it again. If the result is password_required, call login_finish and let the server collect the password with a form. " +
  "Do not print a session string.";

const LOGOUT_DESCRIPTION =
  "Logs this device out of Telegram, deletes the local session file, and stops using a session that was set in the environment. " +
  "forget_api_credentials also deletes api_id and api_hash stored in the local file. Values set in the plugin setup stay there until those fields are cleared. " +
  "The result does not include the session or the hash.";

export const loginToolDescriptions = {
  login_status: LOGIN_STATUS_DESCRIPTION,
  save_api_credentials: SAVE_API_DESCRIPTION,
  login_start: LOGIN_START_DESCRIPTION,
  login_finish: LOGIN_FINISH_DESCRIPTION,
  login_qr_start: LOGIN_QR_START_DESCRIPTION,
  login_qr_wait: LOGIN_QR_WAIT_DESCRIPTION,
  logout: LOGOUT_DESCRIPTION,
} as const;

export function registerLoginTools(server: McpServer, account: TelegramAccount): void {
  server.registerTool(
    "login_status",
    {
      title: "Login status",
      description: LOGIN_STATUS_DESCRIPTION,
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async () => presented(await account.status()),
  );

  // Everything below changes which account this machine is signed in as, or
  // whether it is signed in at all. Text that arrives in a chat can ask the
  // assistant for any of it, so none of it exists until the owner turns it on,
  // outside the chat. The same goes for the HTTP transport, where these tools
  // would otherwise be open to whoever holds the bearer token.
  if (!account.loginTools) return;

  server.registerTool(
    "save_api_credentials",
    {
      title: "Save API credentials",
      description: SAVE_API_DESCRIPTION,
      inputSchema: saveSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args: unknown, ctx: ServerContext) => {
      if (account.credentialsFromEnvironment()) {
        return presented(await account.saveApi("", ""));
      }
      const decision = readDecision(ctx, "api_credentials", apiAnswer);
      const source = decideSecretSource({ canPrompt: hostCanPrompt(server, ctx), form: decision.form });
      if (source === "elicit") {
        return inputRequired({
          inputRequests: {
            api_credentials: inputRequired.elicit({
              message: "Paste the api_id and api_hash from my.telegram.org. They stay in this form.",
              requestedSchema: API_FORM,
            }),
          },
        });
      }
      if (source === "declined") return declined("The API credential form was declined. Nothing was saved.");
      if (source === "invalid") return invalid("The API credential form could not be read. Submit it again. The values were not shown.");
      const fields = source === "form" ? decision.fields : argumentFields(saveSchema, args);
      if (!fields?.api_id || !fields.api_hash) {
        return invalid("api_id and api_hash are required. Use the plugin setup fields, or a secure form. The values were not shown.");
      }
      return presented(await account.saveApi(fields.api_id, fields.api_hash));
    },
  );

  server.registerTool(
    "login_start",
    {
      title: "Start phone login",
      description: LOGIN_START_DESCRIPTION,
      inputSchema: phoneSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: unknown) => {
      const parsed = phoneSchema.safeParse(args);
      const phone = parsed.success ? parsed.data.phone.trim() : "";
      if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
        return invalid("The phone number must be in international format, starting with +. The value was not shown.");
      }
      return presented(await account.loginStart(phone));
    },
  );

  server.registerTool(
    "login_finish",
    {
      title: "Finish login",
      description: LOGIN_FINISH_DESCRIPTION,
      inputSchema: finishSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: unknown, ctx: ServerContext) => {
      const pending = account.login.pendingKind();
      const needed = pending === "password" ? "password" : "code";
      // Said before the form is shown, so nobody types a code that cannot be sent yet.
      const wait = pending === "code" || pending === "password" ? account.login.waitSeconds() : 0;
      if (wait > 0) return presented(failure("FLOOD_WAIT", LOGIN_FLOOD_WAIT, wait));
      const schema = needed === "password" ? passwordAnswer : codeAnswer;
      const decision = readDecision(ctx, "login_secret", schema);
      const source = decideSecretSource({ canPrompt: hostCanPrompt(server, ctx), form: decision.form });
      if (source === "declined") return declined("The sign-in form was declined. Nothing was sent to Telegram.");
      if (source === "invalid") return invalid("The sign-in form could not be read. Submit it again. The value was not shown.");
      if ((pending === "code" || pending === "password") && source === "elicit") {
        return inputRequired({
          inputRequests: {
            login_secret: inputRequired.elicit({
              message:
                needed === "password"
                  ? "Telegram asked for your two-factor password. It stays in this form."
                  : "Enter the Telegram login code. It stays in this form.",
              requestedSchema: needed === "password" ? PASSWORD_FORM : CODE_FORM,
            }),
          },
        });
      }
      const fields = source === "form" ? decision.fields : argumentFields(finishSchema, args);
      return presented(
        await account.loginFinish({
          ...(fields?.code ? { code: fields.code.trim() } : {}),
          ...(fields?.password ? { password: fields.password } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "login_qr_start",
    {
      title: "Start QR login",
      description: LOGIN_QR_START_DESCRIPTION,
      inputSchema: emptySchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async () => presentQr(await account.loginQrStart()),
  );

  server.registerTool(
    "login_qr_wait",
    {
      title: "Wait for QR login",
      description: LOGIN_QR_WAIT_DESCRIPTION,
      inputSchema: qrWaitSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args: unknown) => {
      const parsed = qrWaitSchema.safeParse(args);
      const timeout = parsed.success ? (parsed.data.timeout_seconds ?? 25) : 25;
      return presentQr(await account.loginQrWait(timeout));
    },
  );

  server.registerTool(
    "logout",
    {
      title: "Log out",
      description: LOGOUT_DESCRIPTION,
      inputSchema: logoutSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args: unknown) => {
      const parsed = logoutSchema.safeParse(args);
      const forget = parsed.success ? parsed.data.forget_api_credentials === true : false;
      return presented(await account.logout(forget));
    },
  );
}

async function presentQr(result: ToolResult<{ status?: string; login_url?: string }>): Promise<SdkCallToolResult> {
  if (!result.ok) return presented(result);
  const url = result.data.login_url;
  if ((result.data.status !== "qr_ready" && result.data.status !== "qr_refreshed") || !url) {
    return presented(result);
  }
  const png = await encodeQrPng(url);
  return presented(result, [{ data: png, mimeType: "image/png" }]);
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

function argumentFields<T extends z.ZodType>(schema: T, args: unknown): SecretFields | undefined {
  const parsed = schema.safeParse(args);
  if (!parsed.success) return undefined;
  return parsed.data as SecretFields;
}
