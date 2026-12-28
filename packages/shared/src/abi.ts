import { parseAbi } from "viem";

export const safeAbi = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function enableModule(address module)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 indexed txHash, uint256 payment)",
  "event SafeModuleTransaction(address module, address to, uint256 value, bytes data, uint8 operation)",
]);

export const safeProxyFactoryAbi = parseAbi([
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
]);
export const multiSendAbi = parseAbi(["function multiSend(bytes transactions) payable"]);
export const moduleProxyFactoryAbi = parseAbi([
  "function deployModule(address masterCopy, bytes initializer, uint256 saltNonce) returns (address proxy)",
]);
export const erc20Abi = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const rolesAbi = parseAbi([
  "struct ConditionFlat { uint8 parent; uint8 paramType; uint8 operator; bytes compValue; }",
  "function setUp(bytes initParams)",
  "function owner() view returns (address)",
  "function avatar() view returns (address)",
  "function target() view returns (address)",
  "function scopeTarget(bytes32 roleKey, address targetAddress)",
  "function scopeFunction(bytes32 roleKey, address targetAddress, bytes4 selector, ConditionFlat[] conditions, uint8 options)",
  "function assignRoles(address module, bytes32[] roleKeys, bool[] memberOf)",
  "function execTransactionWithRole(address to, uint256 value, bytes data, uint8 operation, bytes32 roleKey, bool shouldRevert) returns (bool success)",
  "function setAllowance(bytes32 key, uint128 balance, uint128 maxRefill, uint128 refill, uint64 period, uint64 timestamp)",
  "function allowances(bytes32 key) view returns (uint128 refill, uint128 maxRefill, uint64 period, uint128 balance, uint64 timestamp)",
  "function consumed(address signer, bytes32 hash) view returns (bool)",
  "event AssignRoles(address module, bytes32[] roleKeys, bool[] memberOf)",
  "event ScopeTarget(bytes32 roleKey, address targetAddress)",
  "event ScopeFunction(bytes32 roleKey, address targetAddress, bytes4 selector, ConditionFlat[] conditions, uint8 options)",
  "event SetAllowance(bytes32 allowanceKey, uint128 balance, uint128 maxRefill, uint128 refill, uint64 period, uint64 timestamp)",
  "event AllowTarget(bytes32 roleKey, address targetAddress, uint8 options)",
  "event RevokeTarget(bytes32 roleKey, address targetAddress)",
  "event AllowFunction(bytes32 roleKey, address targetAddress, bytes4 selector, uint8 options)",
  "event RevokeFunction(bytes32 roleKey, address targetAddress, bytes4 selector)",
  "event ConsumeAllowance(bytes32 allowanceKey, uint128 consumed, uint128 newBalance)",
  "event HashExecuted(bytes32 hash)",
  "error ConditionViolation(uint8 status, bytes32 info)",
  "error NoMembership()",
  "error NotAuthorized(address unacceptedAddress)",
  "error HashAlreadyConsumed(bytes32 hash)",
  "error ModuleTransactionFailed()",
  "error Error(string)",
]);

export const budgetCheckAbi = parseAbi([
  "function check(address roles, bytes32 key, uint128 expectedBalance, uint64 expectedTimestamp) view",
  "error BudgetChanged(bytes32 key, uint128 balance, uint64 timestamp)",
]);

export const approvalCheckAbi = parseAbi([
  "function check(bytes32 request, address agent, uint256 policyVersion, uint256 deadline)",
  "event ApprovalUsed(address indexed wallet, bytes32 indexed request, address indexed agent, uint256 policyVersion)",
  "error ApprovalExpired(uint256 deadline)",
]);
