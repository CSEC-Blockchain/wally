import { timingSafeEqual } from "node:crypto";

export const dynamic = "force-dynamic";
/** Seconds. A server that was asleep needs about one minute to start. */
export const maxDuration = 180;

const matches = (given: string, expected: string) => given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));

/**
 * Wakes the wallet server so that it reads what happened on the network and sends what is waiting. It then stays up for
 * about 15 minutes by itself. Called by the schedule in vercel.json, which sends CRON_SECRET. A failed run shows in Vercel.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET, server = process.env.WALLY_API_URL;
  if (!secret || !matches(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  if (!server) return new Response("WALLY_API_URL is not set, so there is nothing to wake.");
  try {
    const res = await fetch(`${server}/health`, { cache: "no-store", signal: AbortSignal.timeout(170_000) });
    if (res.ok) return new Response("Awake");
    console.error("wake: the wallet server answered", res.status);
  } catch (e) {
    console.error("wake: the wallet server did not answer:", e instanceof Error ? e.name : "unknown error");
  }
  return new Response("The wallet server is not available", { status: 502 });
}
