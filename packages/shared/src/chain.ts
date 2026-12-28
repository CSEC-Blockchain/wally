import { type Address, type Hex, concat, getContractAddress, zeroHash } from "viem";
import { baseSepolia } from "viem/chains";
import { APPROVAL_CHECK_CREATION_CODE, BUDGET_CHECK_CREATION_CODE, EXPIRY_CONDITION_CREATION_CODE } from "./bytecode";

/** Arachnid's deterministic deployer. Its calldata is a 32-byte salt followed by creation code. */
export const CREATE2_DEPLOYER: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";

const deployment = (code: Hex) => ({
  address: getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt: zeroHash, bytecode: code }),
  call: { to: CREATE2_DEPLOYER, data: concat([zeroHash, code]) },
});

/** Wally's own contracts. None has an owner, storage or access to funds. */
export const ownContracts = {
  expiryCondition: deployment(EXPIRY_CONDITION_CREATION_CODE),
  budgetCheck: deployment(BUDGET_CHECK_CREATION_CODE),
  approvalCheck: deployment(APPROVAL_CHECK_CREATION_CODE),
} as const;

type Pinned = { address: Address; codeHash: Hex };
export type Contracts = Record<
  "safeSingleton" | "safeProxyFactory" | "multiSendCallOnly" | "fallbackHandler" | "rolesMastercopy" | "moduleProxyFactory" | "usdc" | "eurc" | "expiryCondition" | "budgetCheck" | "approvalCheck",
  Pinned
>;

/** Only tokens whose behaviour and decimals we have checked. A policy cannot name any other. */
export type TokenSymbol = "USDC" | "EURC";
type Token = { address: Address; decimals: number };

/**
 * Every address Wally relies on, with the hash of the code expected there.
 * To support another network, add an entry here. Nothing else holds an address.
 */
export const networks = {
  [baseSepolia.id]: {
    chain: baseSepolia,
    name: "Base Sepolia",
    explorer: "https://sepolia.basescan.org",
    contracts: {
      safeSingleton: { address: "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762", codeHash: "0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff" },
      safeProxyFactory: { address: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67", codeHash: "0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317" },
      multiSendCallOnly: { address: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2", codeHash: "0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939" },
      fallbackHandler: { address: "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99", codeHash: "0x7c6007a5d711cea8dfd5d91f5940ec29c7f200fe511eb1fc1397b367af3c42f9" },
      // Roles 2.1.1. Never 2.1.0, which has a critical authentication bypass (docs/SMART-ACCOUNT.md §9).
      rolesMastercopy: { address: "0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5", codeHash: "0x471d8b3b419f1eb955230c0326c8812176df49bf3c7b414a563fda5a3c6c10b6" },
      moduleProxyFactory: { address: "0x000000000000aDdB49795b0f9bA5BC298cDda236", codeHash: "0x01623cbcf010a1c326230f1b2d5f48a66b440232ee49096102bc84967dc5f21e" },
      usdc: { address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", codeHash: "0xedc5281a85c0efecd49999a1ef668390c59b88702f2d4a07029d7f5d63059d6c" },
      eurc: { address: "0x808456652fdb597867f38412077A9182bf77359F", codeHash: "0xdc7d03167b2b33566fa1cf50046e5bf4828f6d401678ed832d2cd7973ea17380" },
      expiryCondition: { address: ownContracts.expiryCondition.address, codeHash: "0x628df6e2ab777a8a9a158744caee915f8f2e8c6f7dde041ad4d986dfecd7535f" },
      budgetCheck: { address: ownContracts.budgetCheck.address, codeHash: "0x5b0655354c774c30f0266f113a945ff1178869efe1c9552a6a25e26b6692cf6d" },
      approvalCheck: { address: ownContracts.approvalCheck.address, codeHash: "0x648092bc87dd99238bc08212b261c53cfec77b7f786be4229c6e2f799d3b414c" },
    },
    tokens: {
      USDC: { address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6 },
      EURC: { address: "0x808456652fdb597867f38412077A9182bf77359F", decimals: 6 },
    },
  },
} as const satisfies Record<number, { chain: typeof baseSepolia; name: string; explorer: string; contracts: Contracts; tokens: Record<TokenSymbol, Token> }>;

export type ChainId = keyof typeof networks;
export const DEFAULT_CHAIN_ID: ChainId = 84532;

export function getNetwork(chainId: number) {
  const network = networks[chainId as ChainId];
  if (!network) throw new Error(`Unsupported chain ${chainId}`);
  return network;
}
