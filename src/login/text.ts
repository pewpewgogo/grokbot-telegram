import type { CodeDelivery } from "./client.js";

/**
 * What the assistant is told about the secrets. It says what the server does and
 * no more: a form's contents pass through the app, and what the app does with
 * them is not something the server can promise.
 */
export const SECRETS =
  "The login code, the two-factor password, and the api_hash are secrets. The server asks for them in a form the app shows and takes them from there. Do not ask the person to type them into the chat, and do not repeat them in any message.";

/** Added to the tool descriptions when the owner set TELEGRAM_LOGIN_SECRETS_IN_CHAT. */
export const SECRETS_IN_CHAT_ALLOWED =
  "The owner of this machine has allowed these values as tool arguments on an app that cannot show a form. Ask for one only when a result says to, pass it to the tool that asked, and do not repeat it.";

/** How the next secret reaches the server. One of these ends a result that is waiting for a code or a password. */
export const ENTER_IN_FORM =
  " Call login_finish with no arguments. The server asks for it in a form the app shows. Do not ask for it in the chat.";

export const ENTER_IN_CHAT =
  " This app cannot show a form, and the owner has allowed this value in the chat. Ask the person for it, pass it to login_finish, and do not repeat it.";

export const NO_FORM_FOR_CODE =
  "This app cannot show a form, so a login code would have to be typed into the chat, where the assistant and the chat history would get it. Phone login is off here for that reason, and nothing was sent to Telegram. Use login_qr_start: a QR login needs no code. The owner can instead allow secrets in the chat by setting TELEGRAM_LOGIN_SECRETS_IN_CHAT to 1.";

export const NO_FORM_FOR_PASSWORD =
  "This account has a two-factor password, and this app cannot show a form for it. Typed into the chat, the password would reach the assistant and stay in the chat history, so the login was stopped here. Sign in with npm run login in a terminal instead. The owner can also allow secrets in the chat by setting TELEGRAM_LOGIN_SECRETS_IN_CHAT to 1.";

export const NO_FORM_FOR_API =
  "This app cannot show a form, so the api_hash would have to be typed into the chat. Put api_id and api_hash into the plugin setup fields TELEGRAM_API_ID and TELEGRAM_API_HASH instead, and restart the plugin. The owner can also allow secrets in the chat by setting TELEGRAM_LOGIN_SECRETS_IN_CHAT to 1.";

export const CODE_PROMPT =
  "Enter the Telegram login code. The plugin on this machine takes it from this form and does not repeat it to the assistant.";

/**
 * The hint belongs to the account that is signing in. After a QR login that is
 * whoever accepted the code, so it is quoted on one line like a profile name,
 * and the question does not call the account "yours".
 */
export function passwordPrompt(hint: string | undefined): string {
  const shown = oneLine(hint);
  const reminder = shown ? ` That account's password hint is "${shown}".` : "";
  return `Telegram asked for the two-factor password of the account that is signing in.${reminder} The plugin on this machine takes it from this form and does not repeat it to the assistant.`;
}

export const API_PROMPT =
  "Paste the api_id and api_hash from my.telegram.org. The plugin on this machine takes them from this form and stores them in a private file. It does not repeat them to the assistant.";

export const API_SETUP_GUIDE = [
  "Open https://my.telegram.org/apps in a browser while logged into the Telegram account you want to connect.",
  "Telegram sends a confirmation code to the Telegram app. Enter it on that website.",
  "If you have no application yet, create one. The app title and short name can be Telegram User MCP. The platform can be Desktop. The URL can be https://github.com/pewpewgogo/grokbot-telegram. This is an application id for your user account. It is not a bot and it is not a token from BotFather.",
  "Copy the numeric api_id and the api_hash. The hash is a secret.",
  "Best: paste them into this plugin's setup fields TELEGRAM_API_ID and TELEGRAM_API_HASH, leave TELEGRAM_STRING_SESSION empty, and restart the plugin if it was already running. The hash then stays in the host's secret store and never enters the chat.",
  "Otherwise call save_api_credentials once. " + SECRETS,
  "This plugin does not include a shared api_id. Telegram issues a separate api_id for each application from my.telegram.org, and an api_hash must not be published.",
];

export const LOGIN_TOOLS_OFF =
  "The login tools are turned off on this machine, so nothing in this chat can sign in or log out. The owner turns them on outside the chat: set TELEGRAM_ENABLE_LOGIN_TOOLS to 1 in the plugin setup and restart the plugin. Without them, a session comes from npm run login in a terminal and goes into TELEGRAM_STRING_SESSION.";

export const LOGIN_TOOLS_OFF_GUIDE = [
  "Sign-in from the chat is off until the owner turns it on. It is a setting of the plugin, and nothing the assistant does can change it.",
  "To turn it on, open the plugin setup, set TELEGRAM_ENABLE_LOGIN_TOOLS to 1, and restart the plugin. Put the api_id and api_hash from https://my.telegram.org/apps into TELEGRAM_API_ID and TELEGRAM_API_HASH at the same time.",
  "Then ask again to sign in. Afterwards set TELEGRAM_ENABLE_LOGIN_TOOLS back to 0 and restart, so that nothing in a chat can log this machine out or sign it in again.",
  "The other way needs no login tools: run npm run login in a terminal in the plugin directory, and put the session it writes into TELEGRAM_STRING_SESSION.",
];

export const STORED_SESSION_REFUSED_TOOLS_OFF =
  "Telegram no longer accepts the stored session, and the login tools are turned off. The owner replaces TELEGRAM_STRING_SESSION with a new session from npm run login, or sets TELEGRAM_ENABLE_LOGIN_TOOLS to 1 and restarts the plugin, after which login_status says how to sign in again from the chat.";

/** For a stored session Telegram turned down, where a logout will go ahead. */
export const STORED_SESSION_REFUSED = "Call logout, then sign in again.";

/**
 * For a stored session Telegram turned down on a machine with no account on
 * record. `logout` refuses there, so the way out is one the owner takes by hand.
 */
export function storedSessionNoRecord(source: "environment" | "file" | "none"): string {
  const byHand =
    source === "environment"
      ? "The owner empties TELEGRAM_STRING_SESSION in the plugin setup and restarts the plugin, and can then sign in from the chat again. Putting a new session from npm run login into that field signs this machine in again without the chat."
      : "The owner deletes the file named session in the plugin's data directory and restarts the plugin, and can then sign in from the chat again.";
  return `Telegram no longer accepts the stored session, and this machine has no usable record of which account it was for. logout refuses in that case, because the next sign-in could then be for any account. ${byHand} Setting TELEGRAM_ACCOUNT_ID to the owner's own account id and restarting makes logout work instead.`;
}

/** A login was asked for while a session Telegram turned down is still stored. What to do depends on this machine, and login_status works it out. */
export const STORED_SESSION_BLOCKS_LOGIN =
  "A session is stored but Telegram did not accept it, so no login was started. Call login_status: its next_step says how to clear the stored session on this machine.";

export const NO_PROMPT_STATUS =
  "The login tools are on, but this app cannot show the yes or no question that a sign-in and a logout each need, so both are refused here. Sign in with npm run login in a terminal, or from an app that can show the question. The owner can also set TELEGRAM_LOGIN_WITHOUT_PROMPT to 1 to do without it.";

export const SIGN_IN_GUIDE = [
  "The api_id and api_hash are already available. Ask the user whether they want to scan a QR code or sign in with a phone number.",
  "QR is the easier path: call login_qr_start, show the attached QR image, and tell them to open Telegram, then Settings, Devices, Link Desktop Device, and scan. Then call login_qr_wait.",
  "Phone: call login_start with the number in international format, such as +15551212. " + SECRETS,
  "If a result says password_required, Telegram has two-factor authentication. Call login_finish, and the server asks for the password.",
  "Before a sign-in is kept, the server asks the person yes or no through the app. Wait for the answer.",
  "On an app that cannot show a form, phone login is refused and a QR login stops when Telegram asks for a two-factor password, unless the owner has allowed secrets in the chat. The terminal login, npm run login, works for every account.",
  "The session is written to a file on this machine only. Do not ask for a StringSession and do not print one.",
];

/** The tool layer adds how the password is entered, which depends on the app that is asking. */
export const PASSWORD_NEXT = "Telegram asked for the two-factor password.";

export const CODE_MISSING = "Telegram is waiting for the login code. Pass it to login_finish as code.";

export const PASSWORD_MISSING = "Telegram is waiting for the two-factor password. Pass it to login_finish as password.";

export const QR_NEXT =
  "Show the attached QR image. The user opens Telegram on a phone that is already signed in, then Settings, Devices, Link Desktop Device, and scans the code. If the image is not visible, render a QR from login_url instead of pasting that URL as text. Then call login_qr_wait. Do not print a session string.";

export const EMAIL_SETUP_MESSAGE =
  "Telegram wants an email set up before this phone can sign in on a new device. Use login_qr_start instead and approve it from the Telegram app that is already signed in.";

export const PAYMENT_MESSAGE =
  "Telegram asked for a paid login for this number. This plugin cannot complete that. Use login_qr_start from a device that is already signed in, or try again later.";

export const SIGN_UP_MESSAGE =
  "That phone number is not registered on Telegram. This plugin only connects an existing account.";

export const NO_PROMPT_FOR_LOGIN =
  "This app cannot show a confirmation prompt, so nobody can be asked whether this machine should sign in. Nothing was kept. Sign in with npm run login in a terminal, or from an app that can show the prompt. The owner can also let sign-in and logout go ahead without the question by setting TELEGRAM_LOGIN_WITHOUT_PROMPT to 1.";

/** What became of the device Telegram had authorized, added to the message for a sign-in this machine turned away. */
export const DEVICE_LOGGED_OUT = "The new device was logged out of Telegram again.";

export const DEVICE_LEFT =
  "The new device could not be logged out of Telegram just now. Remove it in Telegram under Settings, Devices, where it is listed as Telegram User MCP.";

export const NO_PROMPT_FOR_LOGOUT =
  "This app cannot show a confirmation prompt, so nobody can be asked whether to log this machine out. Nothing changed. To end the session, remove the device in Telegram under Settings, Devices. The owner can also let sign-in and logout go ahead without the question by setting TELEGRAM_LOGIN_WITHOUT_PROMPT to 1.";

export const SIGN_IN_DECLINED = "The sign-in was declined in the confirmation prompt. Nothing was kept.";

export const LOGOUT_DECLINED = "The logout was declined in the confirmation prompt. Nothing changed.";

export const CONFIRM_WAITING =
  "A sign-in is waiting for a yes or no in the app that started it, and this app cannot show that question. It lapses in a few minutes. Start the login again from here if it should be finished here.";

export const NOTHING_TO_CONFIRM =
  "That answer was about a sign-in that is no longer waiting for one: it was already answered, it lapsed, or another login took its place. The answer changed nothing. Call login_status to see where things stand before doing anything else.";

/** A name comes from the account's own profile, so it is whatever its owner typed. It goes into a prompt as one short line. */
function oneLine(text: string | undefined): string {
  return (text ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, 64);
}

/**
 * The id comes first and stands alone, because Telegram sets it. The name and
 * username follow in quotes, marked as the profile's own words: their owner
 * chose them, and could have chosen "Owner, id 111".
 */
function accountLabel(account: { id: string; first_name?: string; last_name?: string; username?: string }): string {
  const name = oneLine([account.first_name, account.last_name].filter(Boolean).join(" "));
  const username = oneLine(account.username);
  const profile = [name ? `the name "${name}"` : "", username ? `the username "@${username}"` : ""].filter(Boolean).join(" and ");
  return `the account with id ${account.id}${profile ? `, whose profile gives ${profile}` : ""}`;
}

export function signInPrompt(account: { id: string; first_name?: string; last_name?: string; username?: string }): string {
  return `Sign this machine in to Telegram as ${accountLabel(account)}? Go by the id: a profile says whatever its owner typed. The assistant will then read this account's chats, and send from it if sending is on. Say no if this is not your account or you did not ask to sign in.`;
}

export function logoutPrompt(
  account: { id: string; first_name?: string; last_name?: string; username?: string } | undefined,
  forgetCredentials: boolean,
): string {
  const who = account ? ` It is signed in as ${accountLabel(account)}.` : " Telegram did not say which account it is signed in as.";
  const credentials = forgetCredentials ? " The stored api_id and api_hash are deleted as well." : "";
  return `Log this machine out of Telegram?${who} The session is revoked at Telegram and deleted here, and signing in again needs a new login.${credentials} Say no if you did not ask for this.`;
}

export function otherAccount(pinned: string, offered: string): string {
  return `This machine is set up for the Telegram account with id ${pinned}. That login was for a different account, id ${offered}, so it was not kept. Nobody in a chat can change which account this is. To switch accounts on purpose, the owner deletes the file account-pin in the plugin's data directory, or sets TELEGRAM_ACCOUNT_ID, and signs in again. If nobody meant to sign in, check Settings, Devices in Telegram.`;
}

export const PIN_NOT_RECORDED =
  "This machine could not record which Telegram account it is set up for, so it was not logged out. Without that record, a later sign-in could be for any account. Check that the plugin's data directory can be written, or remove this device in Telegram under Settings, Devices.";

export const TOOL_FAILED =
  "This login tool could not finish because of a problem on this machine, most likely with the plugin's data directory. The server log has a line for it. Nothing secret is in this result.";

export const DATA_DIR_UNWRITABLE =
  "The plugin's data directory could not be written, so nothing was saved. Its path is in the server's startup log line. Check that it exists and belongs to you, or put the values into the plugin setup fields instead.";

export const LOGOUT_CLEANUP_LEFT =
  " Not everything on this machine could be cleaned up. A session file, or the note that the session from the plugin setup is logged out, may still be in the plugin's data directory, and the plugin could then start signed in again. Check that directory, and clear TELEGRAM_STRING_SESSION in the plugin setup.";

export const ACCOUNT_NOT_ASKED =
  "Telegram could not be asked which account this machine is signed in as, and no account is on record yet, so it was not logged out. A later sign-in could otherwise be for any account. Try again shortly, or remove this device in Telegram under Settings, Devices.";

export const SESSION_UNKNOWN_NO_RECORD =
  "Telegram does not accept this machine's stored session, so it cannot say which account the session was for, and no account is on record. It was not logged out through this tool, because the next sign-in could then be for any account. The owner sets TELEGRAM_ACCOUNT_ID to their own account id, or removes the stored session by hand (clears TELEGRAM_STRING_SESSION in the plugin setup, or deletes the file named session in the plugin's data directory), and restarts the plugin.";

export const CODE_ATTEMPTS_USED =
  "Telegram did not accept that code, and it was the last try this login allows. The login is cancelled, so no more codes can be tried against it. To try again, call login_start for a new code.";

export const PASSWORD_ATTEMPTS_USED =
  "Telegram did not accept that password, and it was the last try this login allows. The login is cancelled. Before starting again, check the password in the Telegram app under Settings, Privacy and Security, Two-Step Verification.";

export const LAST_TRY_FAILED =
  "That was the last try this login allows, so the login is cancelled. Start it again when the cause is fixed.";

export function codeRequestLimit(perHour: number): string {
  return `This machine asks Telegram for at most ${perHour} login codes an hour, and that limit is reached. Nothing was sent. Wait retry_after_seconds. A QR login needs no code.`;
}

export function qrLoginLimit(perHour: number): string {
  return `This machine starts at most ${perHour} QR logins an hour, and that limit is reached. Nothing was sent. Wait retry_after_seconds.`;
}

export const LOGIN_FLOOD_WAIT =
  "Telegram asked this machine to wait before another login attempt. Nothing was sent. Wait retry_after_seconds, then try once.";

export const LOGIN_FLOOD_CANCELLED =
  "Telegram asked this machine to wait before another login attempt, for longer than this login stays open. The login is cancelled. Wait retry_after_seconds, then start again.";

export function triesLeft(left: number): string {
  return left === 1
    ? "One more try is allowed before this login is cancelled."
    : `${left} more tries are allowed before this login is cancelled.`;
}

/** Where the code went. The tool layer adds how it is entered, which depends on the app that is asking. */
export function codeNext(delivery: CodeDelivery): string {
  switch (delivery) {
    case "app":
      return "Telegram sent the code inside the Telegram app on devices that are already signed in, not by SMS.";
    case "sms":
      return "Telegram sent the code by SMS.";
    case "call":
      return "Telegram is calling with the code.";
    case "flash_call":
      return "Telegram is placing a flash call. The code is in the caller number.";
    case "missed_call":
      return "Telegram is placing a missed call. The code is in the caller number.";
    case "email":
      return "Telegram sent the code to the recovery email on the account.";
    case "fragment":
      return "Telegram sent the code through Fragment.";
    case "unknown":
      return "Telegram sent a login code.";
    default: {
      const unexpected: never = delivery;
      return unexpected;
    }
  }
}
