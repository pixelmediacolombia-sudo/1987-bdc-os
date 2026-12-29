import { createHash } from "node:crypto";

const SAFE_CODES = new Set([
  "ABORT_ERR",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "08006",
  "23503",
  "23505",
  "23514",
  "40001",
  "42501",
  "53300",
  "57014",
  "57P01",
]);

export function safeErrorLabel(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (typeof code === "string" && SAFE_CODES.has(code)) return code;
  if (error instanceof Error && error.name === "AbortError") return "timeout";
  return "unknown";
}

export function safeCorrelationId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
