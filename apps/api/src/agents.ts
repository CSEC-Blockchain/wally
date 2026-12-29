import { type Address, isAddressEqual, zeroAddress } from "viem";
import type { PublicClient } from "viem";
import { cancelApprovals } from "./approval-state";
import { type User, hashSecret, newSecret } from "./auth";
import { fromChain } from "./chain";
import { type Db, address, audit, bytes, newId, transaction, violated } from "./db";
import { conflict, notFound, unprocessable } from "./errors";

const agentView = (row: any) => ({
  id: row.id as string, slug: row.slug as string, name: row.name as string, signerAddress: address(row.signer_address),
  status: row.status as "active" | "disabled", walletId: (row.wallet_id ?? null) as string | null,
  /** Disabling an agent here does not remove its role on-chain. Only a revocation does. */
  onChainAccess: row.wallet_id != null, createdAt: row.created_at as Date,
});
const SELECT = `SELECT a.*, d.wallet_id FROM agents a LEFT JOIN delegations d ON d.agent_id = a.id AND d.status = 'active'`;

export async function getAgent(db: Db, projectId: string, id: string) {
  const { rows: [row] } = await db.query(`${SELECT} WHERE a.project_id = $1 AND a.id = $2`, [projectId, id]);
  if (!row) throw notFound("Agent");
  return agentView(row);
}
export async function listAgents(db: Db, projectId: string) {
  const { rows } = await db.query(`${SELECT} WHERE a.project_id = $1 ORDER BY a.created_at DESC, a.id LIMIT 100`, [projectId]);
  return { data: rows.map(agentView) };
}

export async function createAgent(db: Db, chain: PublicClient, user: User, input: { slug: string; name: string; signerAddress: Address }) {
  const signer = input.signerAddress;
  if (isAddressEqual(signer, zeroAddress)) throw unprocessable("invalid_signer", "The zero address cannot sign.");
  if (isAddressEqual(signer, user.address)) throw unprocessable("signer_is_owner", "An agent needs its own key. It must never use yours.");
  if (await fromChain(() => chain.getCode({ address: signer }))) {
    throw unprocessable("signer_is_contract", "That address holds contract code. An agent's signer must be a plain key.");
  }
  if ((await db.query("SELECT FROM relayers WHERE address = $1", [bytes(signer)])).rowCount) throw unprocessable("invalid_signer", "That address belongs to Wally's relayer.");
  const id = newId("agt");
  try {
    await transaction(db, async (tx) => {
      await tx.query("INSERT INTO agents (id, project_id, slug, name, signer_address) VALUES ($1, $2, $3, $4, $5)", [id, user.projectId, input.slug, input.name, bytes(signer)]);
      await audit(tx, { projectId: user.projectId, type: "agent.created", actor: { type: "user", id: user.userId }, data: { agentId: id, signerAddress: signer } });
    });
  } catch (error) {
    if (violated(error) === "agents_project_id_slug_key") throw conflict("slug_taken", "You already have an agent with that slug.");
    if (violated(error) === "agents_signer_address_key") throw conflict("signer_in_use", "That signer address already belongs to an agent. Use a new key.");
    throw error;
  }
  return getAgent(db, user.projectId, id);
}

export async function disableAgent(db: Db, user: User, id: string) {
  await transaction(db, async (tx) => {
    await tx.query("SELECT FROM wallets WHERE id IN (SELECT wallet_id FROM approvals WHERE agent_id = $1) ORDER BY id FOR KEY SHARE", [id]);
    const done = await tx.query("UPDATE agents SET status = 'disabled', updated_at = now() WHERE id = $1 AND project_id = $2 AND status = 'active'", [id, user.projectId]);
    if (done.rowCount) await cancelApprovals(tx, { agentId: id }, "agent_disabled", { type: "user", id: user.userId });
    if (done.rowCount) await audit(tx, { projectId: user.projectId, type: "agent.disabled", actor: { type: "user", id: user.userId }, data: { agentId: id } });
  });
  return getAgent(db, user.projectId, id);
}

/** The secret is returned once and only its hash is stored. */
export async function createAgentKey(db: Db, user: User, agentId: string, name: string) {
  const agent = await getAgent(db, user.projectId, agentId);
  if (agent.status !== "active") throw conflict("agent_disabled", "That agent is disabled.");
  const secret = newSecret("wly_agt_");
  const key = { id: newId("key"), prefix: secret.slice(0, 14) };
  await transaction(db, async (tx) => {
    await tx.query("INSERT INTO api_keys (id, project_id, agent_id, kind, name, prefix, secret_hash) VALUES ($1, $2, $3, 'agent', $4, $5, $6)",
      [key.id, user.projectId, agentId, name, key.prefix, hashSecret(secret)]);
    await audit(tx, { projectId: user.projectId, type: "api_key.created", actor: { type: "user", id: user.userId }, data: { keyId: key.id, agentId } });
  });
  return { ...key, secret };
}

/** Every key, including revoked ones, so the owner can see what was once given out. */
export async function listAgentKeys(db: Db, user: User, agentId: string) {
  await getAgent(db, user.projectId, agentId);
  const { rows } = await db.query("SELECT id, name, prefix, created_at, last_used_at, revoked_at FROM api_keys WHERE project_id = $1 AND agent_id = $2 ORDER BY created_at DESC, id LIMIT 100", [user.projectId, agentId]);
  return { data: rows.map((r) => ({ id: r.id as string, name: r.name as string, prefix: r.prefix as string, createdAt: r.created_at as Date, lastUsedAt: r.last_used_at as Date | null, revokedAt: r.revoked_at as Date | null })) };
}

export async function revokeKey(db: Db, user: User, id: string) {
  await transaction(db, async (tx) => {
    const { rowCount } = await tx.query("UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 AND project_id = $2", [id, user.projectId]);
    if (!rowCount) throw notFound("Key");
    await audit(tx, { projectId: user.projectId, type: "api_key.revoked", actor: { type: "user", id: user.userId }, data: { keyId: id } });
  });
}
