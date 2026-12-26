import { getNetwork } from "@wally/shared";
import { isHex, size } from "viem";
import { z } from "zod";

const origin = z.url().refine((v) => new URL(v).origin === v, "must be an origin such as https://example.com, without a path");
const optional = <T extends z.ZodType>(type: T) => z.preprocess((v) => (v === "" ? undefined : v), type.optional());

const base = z.object({
  DATABASE_URL: z.string().min(1),
  RPC_URL: z.url(),
  RPC_URL_FALLBACK: optional(z.url()),
  CHAIN_ID: z.coerce.number().default(84532).refine((id) => { try { getNetwork(id); return true; } catch { return false; } }, "unsupported chain"),
  APP_ORIGIN: origin,
});
const api = base.extend({ PORT: z.coerce.number().default(4000), TRUST_PROXY: z.enum(["true", "false"]).default("false").transform((v) => v === "true") });
const worker = base.extend({ RELAYER_PRIVATE_KEY: z.custom<`0x${string}`>((v) => isHex(v) && size(v) === 32, "must be a 32-byte hex key") });

/** Reports which variables are wrong, never their values. */
function read<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.output<T> {
  const result = schema.safeParse(env);
  if (!result.success) throw new Error(`Invalid configuration: ${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return result.data;
}
export type Config = z.output<typeof base>;
export const apiConfig = (env = process.env) => read(api, env);
export const workerConfig = (env = process.env) => read(worker, env);
