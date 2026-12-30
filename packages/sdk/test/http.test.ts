import { describe, expect, test, vi } from "vitest";
import {
  WallyAuthError,
  WallyConflictError,
  WallyNetworkError,
  WallyRateLimitError,
  WallyValidationError,
} from "../src/errors";
import { HttpClient } from "../src/http";

const API_KEY = `wly_agt_${"A".repeat(43)}`;
const BASE_URL = "http://localhost:4000/v1/";

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("HttpClient", () => {
  test("validates apiKey prefix and baseUrl", () => {
    expect(() => new HttpClient({ apiKey: "bad_key", baseUrl: BASE_URL })).toThrow(WallyAuthError);
    expect(() => new HttpClient({ apiKey: API_KEY, baseUrl: "not-a-url" })).toThrow(WallyValidationError);
  });

  test("sends Authorization, JSON content-type, idempotency-key, and query params", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse({ ok: true }));
    const client = new HttpClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: fetchMock });

    const result = await client.request<{ ok: boolean }>("POST", "/wallets/wal_1/transactions", {
      body: { amount: "1.50" },
      idempotencyKey: "invoice-1042",
      query: { dryRun: false, empty: undefined },
    });

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:4000/v1/wallets/wal_1/transactions?dryRun=false");
    expect(init?.headers).toEqual({
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "invoice-1042",
    });
  });

  test("maps 401/403, 400/422, 409 immediately without retrying", async () => {
    const cases: [number, new (...args: never[]) => Error][] = [
      [401, WallyAuthError],
      [403, WallyAuthError],
      [400, WallyValidationError],
      [422, WallyValidationError],
      [409, WallyConflictError],
    ];
    for (const [status, ErrClass] of cases) {
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        jsonResponse({ error: { code: "some_code", message: "Nope", requestId: "req_123" } }, status),
      );
      const client = new HttpClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: fetchMock, sleep: async () => {} });
      await expect(client.request("GET", "/test")).rejects.toBeInstanceOf(ErrClass);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test("retries 429 and 5xx up to maxRetries using backoff / retryAfterSeconds", async () => {
    const delays: number[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: { code: "rate_limited", message: "slow", details: { retryAfterSeconds: 2 } } }, 429))
      .mockResolvedValueOnce(jsonResponse({ error: { code: "internal_error", message: "boom" } }, 502))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const client = new HttpClient({
      apiKey: API_KEY,
      baseUrl: BASE_URL,
      fetch: fetchMock,
      sleep: async (ms) => { delays.push(ms); },
    });

    expect(await client.request("GET", "/wallets/wal_1")).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([2000, 2000]);
  });

  test("throws WallyRateLimitError with retryAfterMs when 429 exhausts retries", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      jsonResponse({ error: { code: "rate_limited", message: "too many" } }, 429, { "retry-after": "3" }),
    );
    const client = new HttpClient({
      apiKey: API_KEY,
      baseUrl: BASE_URL,
      fetch: fetchMock,
      maxRetries: 2,
      sleep: async () => {},
    });

    await expect(client.request("GET", "/wallets/wal_1")).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
      retryAfterMs: 3000,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(WallyRateLimitError.prototype).toBeInstanceOf(Error);
  });

  test("retries network failures and redacts secrets from final WallyNetworkError", async () => {
    const sig = `0x${"ab".repeat(65)}`;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockRejectedValue(
      new Error(`Failed with ${API_KEY} and ${sig}`),
    );
    const client = new HttpClient({
      apiKey: API_KEY,
      baseUrl: BASE_URL,
      fetch: fetchMock,
      maxRetries: 1,
      sleep: async () => {},
    });

    let caught: unknown;
    try {
      await client.request("GET", "/test");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WallyNetworkError);
    const msg = (caught as Error).message;
    expect(msg).not.toContain(API_KEY);
    expect(msg).not.toContain(sig);
    expect(msg).toContain("[redacted-key]");
    expect(msg).toContain("[redacted-signature]");
  });
});
