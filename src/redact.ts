const LONG_TOKEN = /[A-Za-z0-9+/_-]{100,}/g;

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

/** For logs only. Also hides long unbroken tokens that look like a StringSession. */
export function redactLog(text: string, secrets: readonly string[]): string {
  return redactSecrets(text, secrets).replace(LONG_TOKEN, "[redacted]");
}
