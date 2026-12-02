const LONG_TOKEN = /[A-Za-z0-9+/_-]{100,}/g;

export function redactSecrets(text: string, secrets: readonly string[], minLength = 8): string {
  const sorted = secrets.filter((secret) => secret.length >= minLength).sort((left, right) => right.length - left.length);
  let out = text;
  for (const secret of sorted) out = out.split(secret).join("[redacted]");
  return out;
}

/** Remember a secret so later errors and logs can be scrubbed. Short values are kept so login codes are covered. */
export function rememberSecret(secrets: string[], value: string | undefined): void {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length < 4 || secrets.includes(trimmed)) return;
  secrets.push(trimmed);
}

/** For logs only. Also hides long unbroken tokens that look like a StringSession. */
export function redactLog(text: string, secrets: readonly string[]): string {
  return redactSecrets(text, secrets).replace(LONG_TOKEN, "[redacted]");
}
