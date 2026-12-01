import type { ErrorCode } from "./errors.js";

export interface ToolSuccess<T> {
  ok: true;
  data: T;
}

export interface ToolFailure {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
    retry_after_seconds?: number;
  };
}

export type ToolResult<T> = ToolSuccess<T> | ToolFailure;

export function failure(
  code: ErrorCode,
  message: string,
  retryAfterSeconds?: number,
): ToolFailure {
  const error: ToolFailure["error"] = { code, message };
  if (retryAfterSeconds !== undefined) error.retry_after_seconds = retryAfterSeconds;
  return { ok: false, error };
}

export interface ToolImage {
  data: Buffer;
  mimeType: "image/png";
}

export interface PresentedTool {
  result: ToolResult<unknown>;
  images?: ToolImage[];
}

export interface CallToolResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
}

export function toCallToolResult(result: ToolResult<unknown>, images?: readonly ToolImage[]): CallToolResult {
  return {
    content: [
      { type: "text", text: JSON.stringify(result, null, 2) },
      ...(images ?? []).map((image) => ({
        type: "image" as const,
        data: image.data.toString("base64"),
        mimeType: image.mimeType,
      })),
    ],
    ...(result.ok ? {} : { isError: true }),
  };
}
