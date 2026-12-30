import { WallyAuthError, WallyNetworkError, WallyValidationError, redactSecrets, toApiError } from "./errors";

export type HttpMethod = "GET" | "POST" | "DELETE";

export interface HttpClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxRetries?: number;
  /** Injectable sleep helper for deterministic retry tests. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseRetryAfterMs(res: Response, body: unknown, attempt: number): number {
  const details = (body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object"
    ? (body.error as { details?: { retryAfterSeconds?: unknown } }).details
    : undefined);
  if (typeof details?.retryAfterSeconds === "number" && details.retryAfterSeconds >= 0) {
    return Math.min(30, details.retryAfterSeconds) * 1000;
  }
  const header = res.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30, seconds) * 1000;
  }
  return Math.min(30, 2 ** attempt) * 1000;
}

/** Minimal fetch wrapper with Bearer auth, timeouts, safe backoff retries, and secret redaction. */
export class HttpClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: HttpClientOptions) {
    if (!options.apiKey || !options.apiKey.startsWith("wly_agt_")) {
      throw new WallyAuthError("invalid_api_key", "Provide a valid Wally agent API key starting with wly_agt_.");
    }
    if (!options.baseUrl || !URL.canParse(options.baseUrl)) {
      throw new WallyValidationError("invalid_base_url", "Provide a valid baseUrl for the Wally API.");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.sleep = options.sleep ?? defaultSleep;
  }

  async request<T>(
    method: HttpMethod,
    path: string,
    options: { body?: unknown; idempotencyKey?: string; query?: Record<string, string | number | boolean | undefined> } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }

    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}` };
    const serialized = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (serialized !== undefined) headers["content-type"] = "application/json";
    if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;

    for (let attempt = 0; ; attempt++) {
      let res: Response | null = null;
      let lastError: unknown;
      try {
        res = await this.fetchImpl(url.toString(), {
          method,
          headers,
          body: serialized,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        lastError = err;
      }

      if (!res) {
        if (attempt >= this.maxRetries) {
          const detail = lastError instanceof Error ? redactSecrets(lastError.message) : "request failed";
          throw new WallyNetworkError("unreachable", `Wally did not answer: ${detail}`, { status: 0 });
        }
        await this.sleep(Math.min(30, 2 ** attempt) * 1000);
        continue;
      }

      if (res.status === 204) return undefined as T;
      const json = await res.json().catch(() => null);
      if (res.ok) return json as T;

      const retryable = res.status === 429 || res.status >= 500;
      const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res, json, attempt) : Math.min(30, 2 ** attempt) * 1000;
      if (!retryable || attempt >= this.maxRetries) {
        throw toApiError(res.status, json, res.status === 429 ? retryAfterMs : undefined);
      }
      await this.sleep(retryAfterMs);
    }
  }
}
