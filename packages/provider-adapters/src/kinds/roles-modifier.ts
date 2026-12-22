import { concatHex, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, getContractAddress, keccak256, parseAbi, type Hex } from "viem";

/**
 * Zodiac Roles Modifier v2: a module on the owners' Safe that lets a
 * member of a role make only the calls that role allows. The agent's
 * signer sends `execTransactionWithRole` to the modifier, the modifier
 * checks the call against the role's conditions, and only then makes
 * the Safe execute it. Anything outside the role reverts, whatever
 * AdaSouls says or whoever holds the agent's key.
 *
 * Unlike the Allowance Module it can hold a per-transfer cap and a list
 * of payees, as well as an allowance that refills.
 *
 * Each Safe has its own modifier: a minimal proxy of the mastercopy,
 * made by Zodiac's ModuleProxyFactory, owned by the Safe.
 *
 * Function signatures are those of the modifier's source
 * (gnosisguild/zodiac-modifier-roles, packages/evm/contracts). Checked
 * on 2026-12-22 against https://sepolia.base.org: every selector below
 * is in the bytecode at ROLES_MASTERCOPY, and the whole flow (deploy,
 * enable, scope, assign, pay, be refused) passes on a fork of Base
 * Sepolia: see test/roles.fork.test.ts.
 */
export const ROLES_ABI = parseAbi([
  "struct ConditionFlat { uint8 parent; uint8 paramType; uint8 operator; bytes compValue; }",
  "function setUp(bytes initParams)",
  "function owner() view returns (address)",
  "function avatar() view returns (address)",
  "function target() view returns (address)",
  "function assignRoles(address module, bytes32[] roleKeys, bool[] memberOf)",
  "function scopeTarget(bytes32 roleKey, address targetAddress)",
  "function revokeTarget(bytes32 roleKey, address targetAddress)",
  "function scopeFunction(bytes32 roleKey, address targetAddress, bytes4 selector, ConditionFlat[] conditions, uint8 options)",
  "function setAllowance(bytes32 key, uint128 balance, uint128 maxRefill, uint128 refill, uint64 period, uint64 timestamp)",
  "function allowances(bytes32 key) view returns (uint128 refill, uint128 maxRefill, uint64 period, uint128 balance, uint64 timestamp)",
  "function execTransactionWithRole(address to, uint256 value, bytes data, uint8 operation, bytes32 roleKey, bool shouldRevert) returns (bool success)",
  "error ConditionViolation(uint8 status, bytes32 info)",
  "error NoMembership()",
  "error NotAuthorized(address from)",
  "error ModuleTransactionFailed()",
]);

export const MODULE_PROXY_FACTORY_ABI = parseAbi([
  "function deployModule(address masterCopy, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "event ModuleProxyCreation(address indexed proxy, address indexed masterCopy)",
]);

/** Roles Modifier v2 mastercopy, as listed in the modifier's README. The same address on every chain it is deployed to. */
export const ROLES_MASTERCOPY = "0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5" as const;
/** Zodiac's ModuleProxyFactory. The same address on every chain it is deployed to. */
export const MODULE_PROXY_FACTORY = "0x000000000000aDdB49795b0f9bA5BC298cDda236" as const;

/** The modifier's enums, by their on-chain values (zodiac-roles-deployments 3.3.0). */
export const ParameterType = { None: 0, Static: 1, Dynamic: 2, Tuple: 3, Array: 4, Calldata: 5, AbiEncoded: 6 } as const;
export const Operator = { Pass: 0, And: 1, Or: 2, Matches: 5, EqualTo: 16, GreaterThan: 17, LessThan: 18, WithinAllowance: 28 } as const;
export const ExecutionOptions = { None: 0, Send: 1, DelegateCall: 2, Both: 3 } as const;

/** Why the modifier refused a call: the `status` of its ConditionViolation error. */
export const ROLES_VIOLATION: Record<number, string> = {
  1: "DelegateCallNotAllowed",
  2: "TargetAddressNotAllowed",
  3: "FunctionNotAllowed",
  4: "SendNotAllowed",
  5: "OrViolation",
  6: "NorViolation",
  7: "ParameterNotAllowed",
  8: "ParameterLessThanAllowed",
  9: "ParameterGreaterThanAllowed",
  10: "ParameterNotAMatch",
  11: "NotEveryArrayElementPasses",
  12: "NoArrayElementPasses",
  13: "ParameterNotSubsetOfAllowed",
  14: "BitmaskOverflow",
  15: "BitmaskNotAllowed",
  16: "CustomConditionViolation",
  17: "AllowanceExceeded",
  18: "CallAllowanceExceeded",
  19: "EtherAllowanceExceeded",
};

/** The largest amount an allowance can hold: its amounts are uint128. */
export const MAX_UINT128 = (1n << 128n) - 1n;

export interface ConditionFlat {
  parent: number;
  paramType: number;
  operator: number;
  compValue: Hex;
}

/** The call that initializes a Safe's own modifier: the Safe is its owner, its avatar and its target. */
export function rolesInitializer(safe: string): Hex {
  const s = getAddress(safe);
  return encodeFunctionData({ abi: ROLES_ABI, functionName: "setUp", args: [encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [s, s, s])] });
}

/** Where ModuleProxyFactory.deployModule will put a Safe's modifier: it deploys an EIP-1167 proxy with CREATE2. */
export function predictRolesAddress(safe: string, saltNonce: bigint, mastercopy: string = ROLES_MASTERCOPY, factory: string = MODULE_PROXY_FACTORY): `0x${string}` {
  const bytecode = concatHex(["0x602d8060093d393df3363d3d373d3d3d363d73", getAddress(mastercopy), "0x5af43d82803e903d91602b57fd5bf3"]);
  const salt = keccak256(encodePacked(["bytes32", "uint256"], [keccak256(rolesInitializer(safe)), saltNonce]));
  return getContractAddress({ opcode: "CREATE2", from: getAddress(factory), salt, bytecode });
}
