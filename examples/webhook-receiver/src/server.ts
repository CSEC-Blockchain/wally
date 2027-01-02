import { createServer } from "node:http";
import { isFromWally } from "./verify";

const secret = process.env.WALLY_WEBHOOK_SECRET?.trim();
if (!secret?.startsWith("whsec_")) throw new Error("Put WALLY_WEBHOOK_SECRET in examples/webhook-receiver/.env. The dashboard shows it when you add the webhook.");
const port = Number(process.env.PORT || 4100);
const MAX_BYTES = 64 * 1024;

/** Wally can send a message more than once. A real program would keep these IDs in its database. */
const seen = new Set<string>();

createServer(async (req, res) => {
  const answer = (status: number) => { res.statusCode = status; res.end(); };
  if (req.method !== "POST") return answer(405);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) { size += chunk.length; if (size > MAX_BYTES) return answer(413); chunks.push(chunk); }
  } catch { return; } // the sender hung up
  const body = Buffer.concat(chunks).toString("utf8");
  if (!isFromWally(secret, req.headers["wally-signature"] as string | undefined, body)) return answer(401);

  const event = JSON.parse(body) as { id: string; type: string; createdAt: string; data: unknown };
  if (!seen.has(event.id)) {
    // Messages can arrive in any order, so compare `createdAt` before you replace something newer.
    console.log(event.createdAt, event.type, JSON.stringify(event.data));
    seen.add(event.id);
  }
  answer(204); // only now: any other answer makes Wally try again
}).listen(port, () => console.log(`Waiting for Wally on port ${port}`));
