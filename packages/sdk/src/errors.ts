/** Base error thrown by the Wally SDK. Secrets and signatures are never included in messages. */
export class WallyError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options: { status?: number; requestId?: string; details?: Record<string, unknown> } = {},
  ) {
    super(redactSecrets(message));
    this.name = new.target.name;
    this.code = code;
    this.status = options.status;
    this.requestId = options.requestId;
    this.details = options.details;
  }
}

/** Thrown on 401 or 403 responses (invalid, revoked, or insufficient-scope API key). */
export class WallyAuthError extends WallyError {}

/** Thrown on 400 or 422 responses (malformed request, invalid key format, or bad signature). */
export class WallyValidationError extends WallyError {}

/** Thrown on 409 responses (idempotency conflict, wrong status, expired window, or policy changed). */
export class WallyConflictError extends WallyError {}

/** Thrown on 429 responses after retries are exhausted. */
export class WallyRateLimitError extends WallyError {
  readonly retryAfterMs: number;

  constructor(
    code: string,
    message: string,
    options: { status?: number; requestId?: string; details?: Record<string, unknown>; retryAfterMs: number },
  ) {
    super(code, message, options);
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** Thrown when Wally cannot be reached or times out; the outcome on the server may be unknown. */
export class WallyNetworkError extends WallyError {}

/**
 * Thrown when the server asks the agent to sign typed data that does not match the caller's request,
 * pinned wallet/Roles address, expected chain ID, or derived salt. Never retried.
 */
export class WallySigningError extends WallyError {
  constructor(message: string, code = "unexpected_payload", requestId?: string) {
    super(code, message, { status: 0, requestId });
  }
}

const API_KEY_PATTERN = /wly_(?:agt|proj)_[A-Za-z0-9_-]+/g;
const HEX_SECRET_PATTERN = /\b0x[0-9a-fA-F]{128,132}\b/g;

/** Removes API keys and raw 65-byte signatures from error messages before surfacing them. */
export function redactSecrets(text: string): string {
  return text.replace(API_KEY_PATTERN, "[redacted-key]").replace(HEX_SECRET_PATTERN, "[redacted-signature]");
}

/** Maps an HTTP error response from the Wally API to the matching error subclass. */
export function toApiError(
  status: number,
  body: unknown,
  retryAfterMs?: number,
): WallyError {
  const err = (body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object"
    ? body.error
    : null) as { code?: unknown; message?: unknown; requestId?: unknown; details?: unknown } | null;

  const code = typeof err?.code === "string" ? err.code : "unknown";
  const message = typeof err?.message === "string" ? err.message : "Wally gave an unexpected answer.";
  const requestId = typeof err?.requestId === "string" ? err.requestId : undefined;
  const details = err?.details && typeof err.details === "object" ? (err.details as Record<string, unknown>) : undefined;
  const opts = { status, requestId, details };

  if (status === 401 || status === 403) return new WallyAuthError(code, message, opts);
  if (status === 400 || status === 422) return new WallyValidationError(code, message, opts);
  if (status === 409) return new WallyConflictError(code, message, opts);
  if (status === 429) return new WallyRateLimitError(code, message, { ...opts, retryAfterMs: retryAfterMs ?? 1000 });
  return new WallyError(code, message, opts);
}
