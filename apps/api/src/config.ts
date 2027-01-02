import { getNetwork } from "@wally/shared";
import { type Address, getAddress, isAddress, isHex, size } from "viem";
import { z } from "zod";

const origin = z.url().refine((v) => new URL(v).origin === v, "must be an origin such as https://example.com, without a path");
const optional = <T extends z.ZodType>(type: T) => z.preprocess((v) => (v === "" ? undefined : v), type.optional());

const base = z.object({
  DATABASE_URL: z.string().min(1),
  RPC_URL: z.url(),
  RPC_URL_FALLBACK: optional(z.url()),
  CHAIN_ID: z.coerce.number().default(84532).refine((id) => { try { getNetwork(id); return true; } catch { return false; } }, "unsupported chain"),
  APP_ORIGIN: origin,
  /** Encrypts the secrets of webhooks. Without it, webhooks are off. */
  WEBHOOK_KEY: optional(z.string().regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex characters").transform((v) => Buffer.from(v, "hex"))),
});
/** Who may sign in, or `*` for anyone. */
const allowed = z.string().transform((v, ctx): Address[] | undefined => {
  if (v.trim() === "*") return undefined;
  const list = v.split(",").map((a) => a.trim());
  if (list.every((a) => isAddress(a, { strict: false }))) return list.map((a) => getAddress(a));
  ctx.addIssue({ code: "custom", message: "must be wallet addresses separated by commas, or *" });
  return z.NEVER;
});
const api = base.extend({ PORT: z.coerce.number().default(4000), TRUST_PROXY: z.enum(["true", "false"]).default("false").transform((v) => v === "true"), ALLOWED_ADDRESSES: optional(allowed) });
const worker = base.extend({ RELAYER_PRIVATE_KEY: z.custom<`0x${string}`>((v) => isHex(v) && size(v) === 32, "must be a 32-byte hex key") });

/** Reports which variables are wrong, never their values. */
function read<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.output<T> {
  const result = schema.safeParse(env);
  if (!result.success) throw new Error(`Invalid configuration: ${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return result.data;
}
export type Config = z.output<typeof base> & { ALLOWED_ADDRESSES?: Address[] };
export const apiConfig = (env = process.env) => {
  const config = read(api, env);
  // Anyone who can sign in can spend the relayer's gas, so a hosted service must say who that is.
  if (config.APP_ORIGIN.startsWith("https://") && !env.ALLOWED_ADDRESSES) throw new Error("Invalid configuration: ALLOWED_ADDRESSES must list who may sign in when APP_ORIGIN is https. Use * for anyone.");
  return config;
};
export const workerConfig = (env = process.env) => read(worker, env);
