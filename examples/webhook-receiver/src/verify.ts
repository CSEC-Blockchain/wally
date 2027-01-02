import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_AGE_SECONDS = 300;

/**
 * True if Wally signed exactly this text in the last five minutes. `body` must be the raw text of the request: parsing
 * it and writing it out again can change it, and then the signature no longer fits.
 */
export function isFromWally(secret: string, header: string | undefined, body: string, now = Date.now() / 1000): boolean {
  const [, time, signature] = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? "") ?? [];
  if (!time || !signature || Math.abs(now - Number(time)) > MAX_AGE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${time}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
