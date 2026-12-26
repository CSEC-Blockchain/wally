import {
  type Address, type Hex, concat, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress,
  getContractAddress, keccak256, pad, parseSignature, recoverTypedDataAddress, serializeSignature, size, toHex, zeroAddress,
} from "viem";
import { moduleProxyFactoryAbi, multiSendAbi, rolesAbi, safeAbi, safeProxyFactoryAbi } from "./abi";
import { SAFE_PROXY_CREATION_CODE } from "./bytecode";
import { getNetwork } from "./chain";

export type Call = { to: Address; data: Hex };

/** The salt comes from the wallet ID, so one Wally wallet can only ever have one address. */
export const safeSaltNonce = (walletId: string) => BigInt(keccak256(toHex(`wally:safe:${walletId}`)));

function safeInitializer(chainId: number, owner: Address) {
  return encodeFunctionData({
    abi: safeAbi, functionName: "setup",
    args: [[owner], 1n, zeroAddress, "0x", getNetwork(chainId).contracts.fallbackHandler.address, zeroAddress, 0n, zeroAddress],
  });
}

export function predictSafe(chainId: number, owner: Address, saltNonce: bigint): Address {
  const { contracts } = getNetwork(chainId);
  return getContractAddress({
    opcode: "CREATE2",
    from: contracts.safeProxyFactory.address,
    salt: keccak256(encodePacked(["bytes32", "uint256"], [keccak256(safeInitializer(chainId, owner)), saltNonce])),
    bytecode: concat([SAFE_PROXY_CREATION_CODE, pad(contracts.safeSingleton.address)]),
  });
}

/** The owner is fixed here, at creation. Anyone may submit this without gaining anything. */
export function encodeSafeDeployment(chainId: number, owner: Address, saltNonce: bigint): Call {
  const { contracts } = getNetwork(chainId);
  return {
    to: contracts.safeProxyFactory.address,
    data: encodeFunctionData({
      abi: safeProxyFactoryAbi, functionName: "createProxyWithNonce",
      args: [contracts.safeSingleton.address, safeInitializer(chainId, owner), saltNonce],
    }),
  };
}

const ROLES_SALT = 0n;

/** Roles is owned by the Safe and acts only on the Safe. */
function rolesInitializer(safe: Address) {
  return encodeFunctionData({
    abi: rolesAbi, functionName: "setUp",
    args: [encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [safe, safe, safe])],
  });
}

export function predictRoles(chainId: number, safe: Address): Address {
  const { contracts } = getNetwork(chainId);
  return getContractAddress({
    opcode: "CREATE2",
    from: contracts.moduleProxyFactory.address,
    salt: keccak256(encodePacked(["bytes32", "uint256"], [keccak256(rolesInitializer(safe)), ROLES_SALT])),
    bytecode: concat(["0x602d8060093d393df3363d3d373d3d3d363d73", contracts.rolesMastercopy.address, "0x5af43d82803e903d91602b57fd5bf3"]),
  });
}

export function encodeRolesDeployment(chainId: number, safe: Address): Call {
  const { contracts } = getNetwork(chainId);
  return {
    to: contracts.moduleProxyFactory.address,
    data: encodeFunctionData({
      abi: moduleProxyFactoryAbi, functionName: "deployModule",
      args: [contracts.rolesMastercopy.address, rolesInitializer(safe), ROLES_SALT],
    }),
  };
}

export type SafeTx = {
  to: Address; value: bigint; data: Hex; operation: 0 | 1;
  safeTxGas: bigint; baseGas: bigint; gasPrice: bigint; gasToken: Address; refundReceiver: Address; nonce: bigint;
};

export function buildSafeTx(call: Call, nonce: bigint, operation: 0 | 1 = 0): SafeTx {
  return {
    ...call, operation, nonce, value: 0n, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n,
    gasToken: zeroAddress, refundReceiver: zeroAddress,
  };
}

export function encodeMultiSend(calls: Call[]): Hex {
  const packed = concat(calls.map((c) =>
    encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, c.to, 0n, BigInt(size(c.data)), c.data])));
  return encodeFunctionData({ abi: multiSendAbi, functionName: "multiSend", args: [packed] });
}

export function safeTypedData(chainId: number, safe: Address, tx: SafeTx) {
  return {
    domain: { chainId, verifyingContract: safe },
    types: {
      SafeTx: [
        { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" },
        { name: "operation", type: "uint8" }, { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" },
        { name: "gasPrice", type: "uint256" }, { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" },
        { name: "nonce", type: "uint256" },
      ],
    },
    primaryType: "SafeTx",
    message: tx,
  } as const;
}

/** Some wallet apps return a recovery value of 0 or 1. Safe and Roles need 27 or 28. */
export function normalizeSignature(signature: Hex): Hex {
  if (size(signature) !== 65) throw new Error("Expected a 65-byte signature");
  const { r, s, yParity } = parseSignature(signature);
  return serializeSignature({ r, s, yParity });
}

export async function recoverSafeSigner(chainId: number, safe: Address, tx: SafeTx, signature: Hex) {
  return getAddress(await recoverTypedDataAddress({ ...safeTypedData(chainId, safe, tx), signature: normalizeSignature(signature) }));
}

export function encodeSafeExecution(safe: Address, tx: SafeTx, signature: Hex): Call {
  return {
    to: safe,
    data: encodeFunctionData({
      abi: safeAbi, functionName: "execTransaction",
      args: [tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, normalizeSignature(signature)],
    }),
  };
}
