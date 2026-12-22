import { encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, keccak256, parseUnits, stringToHex, toFunctionSelector, toHex, type Hex } from "viem";
import { SAFE_MODULE_ABI } from "./kinds/allowance-module.js";
import type { BuilderInput, BuilderTransaction, TransactionBuilderBatch } from "./apply-limits.js";
import { ExecutionOptions, MAX_UINT128, MODULE_PROXY_FACTORY, MODULE_PROXY_FACTORY_ABI, Operator, ParameterType, ROLES_ABI, ROLES_MASTERCOPY, predictRolesAddress, rolesInitializer, type ConditionFlat } from "./kinds/roles-modifier.js";

/**
 * Turns an agent's pay rules into the Safe transactions that make the
 * chain enforce them with the Zodiac Roles Modifier v2: give the Safe
 * its own modifier (if it has none), and give the agent's signer a role
 * that can only call `transfer` on the allowed tokens, to the listed
 * payees, up to a cap per transfer and an allowance per day.
 *
 * Like compileLimits, it only compiles. Nothing here signs or sends,
 * and it takes no key: the output is a batch the Safe's owners review
 * and sign.
 *
 * What the chain holds after the batch, and what it doesn't:
 * - The per-transfer cap is the lower of `maxTransaction` and
 *   `humanApprovalThreshold`. A payment above the approval threshold
 *   needs a person, and on chain the only people are the Safe's owners:
 *   they send it themselves. The agent's signer never can.
 * - `dailySpend` becomes an allowance that refills every 24 hours.
 * - The payees are addresses. Who stands behind an address (a vendor's
 *   record, its reputation) stays with the policy check in the API.
 */
export interface ApplyRolesInput {
  /** EIP-155 chain id, e.g. 84532. */
  chainId: number;
  safe: string;
  /** The agent's signer: the address that will be the role's only member. Never one of the Safe's owners. */
  signer: string;
  /** The Safe's owners, when known: the signer must not be one of them. */
  owners?: string[];
  /** The Safe's modifier, when it already has one. Without it, the batch deploys one and enables it. */
  rolesModifier?: string;
  /** Whether that modifier is enabled on the Safe (read from the chain by the caller). Ignored when the batch deploys it. */
  modifierEnabled?: boolean;
  /** Tells apart several modifiers of one Safe. Leave it alone unless the Safe needs a second one. */
  saltNonce?: bigint;
  /** A short name for the agent's role, at most 31 characters. One role per agent. */
  roleKey: string;
  /** The addresses the agent may pay. At least one: a role that can pay anyone holds nothing back from a stolen key. */
  payees: string[];
  /** The declared limits, by asset symbol, as decimal amounts. The keys of alma.yaml's `authority`. */
  maxTransaction?: Record<string, string>;
  humanApprovalThreshold?: Record<string, string>;
  dailySpend?: Record<string, string>;
  /** Where each asset lives on this chain. */
  tokens: Record<string, { address: string; decimals: number }>;
  rolesMastercopy?: string;
  moduleProxyFactory?: string;
  createdAt?: number;
}

export interface ApplyRolesOutput {
  batch: TransactionBuilderBatch;
  /** The Safe's modifier: where the agent's signer sends its payments. */
  rolesModifier: string;
  /** The role's key as the chain stores it. The agent's signer names it in every payment. */
  roleKey: Hex;
  /** One line per token the role can transfer. */
  rules: { asset: string; token: string; payees: string[]; perTransfer: string; perTransferBaseUnits: string; daily?: string; dailyBaseUnits?: string; allowanceKey?: Hex }[];
  /** What the chain will enforce after this batch. */
  enforced: string[];
  /** What the chain will NOT enforce after this batch. Show these to whoever signs. */
  notes: string[];
}

const DAY_SECONDS = 86_400n;
const DECIMAL = /^\d+(\.\d+)?$/;
const TRANSFER_SELECTOR = toFunctionSelector("transfer(address,uint256)");

/** `type` is the ABI type; `internalType` differs from it only for structs and enums. */
const input = (type: string, name: string, internalType: string = type, components?: BuilderInput[]): BuilderInput => ({ internalType, name, type, ...(components ? { components } : {}) });
const word = (type: "address" | "uint256" | "bytes32", value: string | bigint): Hex => encodeAbiParameters([{ type }], [value as never]);

function baseUnits(label: string, asset: string, amount: string, decimals: number): bigint {
  if (!DECIMAL.test(amount)) throw new Error(`${label}.${asset} is "${amount}", which is not a decimal amount`);
  if ((amount.split(".")[1] ?? "").length > decimals) throw new Error(`${label}.${asset} is ${amount}, and ${asset} has only ${decimals} decimals`);
  const units = parseUnits(amount, decimals);
  if (units === 0n) throw new Error(`${label}.${asset} is zero: leave the asset out instead, and the role can't move it`);
  if (units >= MAX_UINT128) throw new Error(`${label}.${asset} is larger than the modifier can hold`);
  return units;
}

/**
 * The conditions on `transfer(to, amount)`, as the flat tree the
 * modifier stores: nodes in breadth-first order, each naming its parent.
 */
export function transferConditions(payees: string[], cap: bigint, allowanceKey?: Hex): ConditionFlat[] {
  const to: ConditionFlat[] = payees.map((p) => ({ parent: 1, paramType: ParameterType.Static, operator: Operator.EqualTo, compValue: word("address", getAddress(p)) }));
  // LessThan is strict, so cap + 1 lets the cap itself through, as the policy engine does.
  const amount: ConditionFlat[] = [{ parent: 2, paramType: ParameterType.Static, operator: Operator.LessThan, compValue: word("uint256", cap + 1n) }];
  if (allowanceKey) amount.push({ parent: 2, paramType: ParameterType.Static, operator: Operator.WithinAllowance, compValue: allowanceKey });
  return [
    { parent: 0, paramType: ParameterType.Calldata, operator: Operator.Matches, compValue: "0x" },
    { parent: 0, paramType: ParameterType.None, operator: Operator.Or, compValue: "0x" },
    { parent: 0, paramType: ParameterType.None, operator: Operator.And, compValue: "0x" },
    ...to,
    ...amount,
  ];
}

export function compileRoles(args: ApplyRolesInput): ApplyRolesOutput {
  const safe = getAddress(args.safe);
  const signer = getAddress(args.signer);
  if (signer === safe) throw new Error("the agent's signer can't be the Safe itself");
  if (args.owners?.some((o) => getAddress(o) === signer)) {
    throw new Error(`${signer} is an owner of the Safe. An owner can move everything and change any role: the agent's signer must be a role member only`);
  }
  if (!args.roleKey || new TextEncoder().encode(args.roleKey).length > 31) throw new Error("roleKey must be 1 to 31 characters");
  const roleKey = stringToHex(args.roleKey, { size: 32 });

  const payees = [...new Set(args.payees.map((p) => getAddress(p)))];
  if (payees.length === 0) throw new Error("no payee is listed: a role that can pay any address holds nothing back from a stolen key");
  if (payees.includes(safe)) throw new Error("the Safe is listed as a payee of itself");
  if (payees.includes(signer)) throw new Error("the agent's signer is listed as a payee: the role would let the agent pay itself");

  const assets = [...new Set([...Object.keys(args.maxTransaction ?? {}), ...Object.keys(args.humanApprovalThreshold ?? {})])];
  if (assets.length === 0) throw new Error("no maxTransaction or humanApprovalThreshold is declared: there is no per-transfer cap to give the role");

  const mastercopy = getAddress(args.rolesMastercopy ?? ROLES_MASTERCOPY);
  const factory = getAddress(args.moduleProxyFactory ?? MODULE_PROXY_FACTORY);
  const saltNonce = args.saltNonce ?? 0n;
  const deploys = args.rolesModifier === undefined;
  const roles = deploys ? predictRolesAddress(safe, saltNonce, mastercopy, factory) : getAddress(args.rolesModifier!);

  const transactions: BuilderTransaction[] = [];
  if (deploys) {
    const initializer = rolesInitializer(safe);
    transactions.push({
      to: factory,
      value: "0",
      data: encodeFunctionData({ abi: MODULE_PROXY_FACTORY_ABI, functionName: "deployModule", args: [mastercopy, initializer, saltNonce] }),
      contractMethod: { name: "deployModule", payable: false, inputs: [input("address", "masterCopy"), input("bytes", "initializer"), input("uint256", "saltNonce")] },
      contractInputsValues: { masterCopy: mastercopy, initializer, saltNonce: saltNonce.toString() },
    });
  }
  if (deploys || !args.modifierEnabled) {
    transactions.push({
      to: safe,
      value: "0",
      data: encodeFunctionData({ abi: SAFE_MODULE_ABI, functionName: "enableModule", args: [roles] }),
      contractMethod: { name: "enableModule", payable: false, inputs: [input("address", "module")] },
      contractInputsValues: { module: roles },
    });
  }

  const rules: ApplyRolesOutput["rules"] = [];
  const enforced: string[] = [];
  const notes: string[] = [];
  for (const asset of assets) {
    const token = args.tokens[asset];
    if (!token) throw new Error(`no token address is known for ${asset} on chain ${args.chainId}: pass it explicitly`);
    const tokenAddress = getAddress(token.address);
    const max = args.maxTransaction?.[asset];
    const approval = args.humanApprovalThreshold?.[asset];
    const maxUnits = max === undefined ? undefined : baseUnits("maxTransaction", asset, max, token.decimals);
    const approvalUnits = approval === undefined ? undefined : baseUnits("humanApprovalThreshold", asset, approval, token.decimals);
    const fromApproval = approvalUnits !== undefined && (maxUnits === undefined || approvalUnits < maxUnits);
    const cap = fromApproval ? approvalUnits! : maxUnits!;
    const perTransfer = fromApproval ? approval! : max!;

    const day = args.dailySpend?.[asset];
    const dayUnits = day === undefined ? undefined : baseUnits("dailySpend", asset, day, token.decimals);
    if (dayUnits !== undefined && dayUnits < cap) throw new Error(`dailySpend.${asset} (${day}) is below the per-transfer cap (${perTransfer}): the cap could never be reached`);
    const allowanceKey = dayUnits === undefined ? undefined : keccak256(toHex(`alma:${args.roleKey}:${asset}:daily`));

    if (allowanceKey && dayUnits !== undefined) {
      transactions.push({
        to: roles,
        value: "0",
        // timestamp 0: the first period starts when the transaction is mined.
        data: encodeFunctionData({ abi: ROLES_ABI, functionName: "setAllowance", args: [allowanceKey, dayUnits, dayUnits, dayUnits, DAY_SECONDS, 0n] }),
        contractMethod: { name: "setAllowance", payable: false, inputs: [input("bytes32", "key"), input("uint128", "balance"), input("uint128", "maxRefill"), input("uint128", "refill"), input("uint64", "period"), input("uint64", "timestamp")] },
        contractInputsValues: { key: allowanceKey, balance: dayUnits.toString(), maxRefill: dayUnits.toString(), refill: dayUnits.toString(), period: DAY_SECONDS.toString(), timestamp: "0" },
      });
    }
    transactions.push({
      to: roles,
      value: "0",
      data: encodeFunctionData({ abi: ROLES_ABI, functionName: "scopeTarget", args: [roleKey, tokenAddress] }),
      contractMethod: { name: "scopeTarget", payable: false, inputs: [input("bytes32", "roleKey"), input("address", "targetAddress")] },
      contractInputsValues: { roleKey, targetAddress: tokenAddress },
    });
    const conditions = transferConditions(payees, cap, allowanceKey);
    transactions.push({
      to: roles,
      value: "0",
      data: encodeFunctionData({ abi: ROLES_ABI, functionName: "scopeFunction", args: [roleKey, tokenAddress, TRANSFER_SELECTOR, conditions, ExecutionOptions.None] }),
      contractMethod: {
        name: "scopeFunction",
        payable: false,
        inputs: [
          input("bytes32", "roleKey"),
          input("address", "targetAddress"),
          input("bytes4", "selector"),
          input("tuple[]", "conditions", "struct ConditionFlat[]", [input("uint8", "parent"), input("uint8", "paramType", "enum ParameterType"), input("uint8", "operator", "enum Operator"), input("bytes", "compValue")]),
          input("uint8", "options", "enum ExecutionOptions"),
        ],
      },
      contractInputsValues: {
        roleKey,
        targetAddress: tokenAddress,
        selector: TRANSFER_SELECTOR,
        conditions: JSON.stringify(conditions.map((c) => [String(c.parent), String(c.paramType), String(c.operator), c.compValue])),
        options: String(ExecutionOptions.None),
      },
    });

    rules.push({
      asset,
      token: tokenAddress,
      payees,
      perTransfer,
      perTransferBaseUnits: cap.toString(),
      ...(day !== undefined && dayUnits !== undefined && allowanceKey ? { daily: day, dailyBaseUnits: dayUnits.toString(), allowanceKey } : {}),
    });
    enforced.push(`${asset}: only transfer(), only to ${payees.join(", ")}, at most ${perTransfer} ${asset} per transfer${day !== undefined ? ` and ${day} ${asset} per 24 hours` : ""}`);
    if (fromApproval) notes.push(`The cap is the human-approval threshold (${approval} ${asset})${max !== undefined ? `, not maxTransaction (${max} ${asset})` : ""}: the agent's signer can't send more than that in one transfer, even after an approval. An approved payment above it is sent by the Safe's owners.`);
    if (day === undefined) notes.push(`${asset} has no dailySpend: the chain limits each transfer, not how many the agent's signer makes in a day.`);
  }
  for (const asset of Object.keys(args.dailySpend ?? {})) {
    if (!assets.includes(asset)) notes.push(`${asset} has a daily limit and no per-transaction limit: the role is not given ${asset} at all. Declare a maxTransaction for ${asset} to allow it.`);
  }

  transactions.push({
    to: roles,
    value: "0",
    data: encodeFunctionData({ abi: ROLES_ABI, functionName: "assignRoles", args: [signer, [roleKey], [true]] }),
    contractMethod: { name: "assignRoles", payable: false, inputs: [input("address", "module"), input("bytes32[]", "roleKeys"), input("bool[]", "memberOf")] },
    contractInputsValues: { module: signer, roleKeys: JSON.stringify([roleKey]), memberOf: JSON.stringify([true]) },
  });

  enforced.push("Nothing else: no other token, no ETH, no approve() or transferFrom(), no delegatecall, no change to the role or the Safe.");
  notes.push("The chain checks the payee's address, not who it belongs to. Whether a vendor has a verified record is decided by the policy check before the payment, not by the chain.");
  notes.push("The daily period is 24 hours from when the allowance is set, not a calendar day.");
  notes.push("Any other module enabled on the Safe goes around this role. Check the Safe's modules before relying on it.");
  notes.push("Only the Safe's owners can change or remove the role. Size each limit as what you accept losing if everything above the chain fails.");

  return {
    batch: {
      version: "1.0",
      chainId: String(args.chainId),
      createdAt: args.createdAt ?? Date.now(),
      meta: { name: "ALMA role", description: `Zodiac Roles role "${args.roleKey}" for the agent signer ${signer}, compiled from alma.yaml`, createdFromSafeAddress: safe },
      transactions,
    },
    rolesModifier: roles,
    roleKey,
    rules,
    enforced,
    notes,
  };
}

/** The agent's payment: the call its signer sends to the modifier so that the Safe transfers the token. */
export function rolesTransfer(args: { rolesModifier: string; roleKey: Hex; token: string; to: string; amount: bigint }): { to: `0x${string}`; data: Hex; value: 0n } {
  const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [getAddress(args.to), args.amount] });
  return {
    to: getAddress(args.rolesModifier),
    // operation 0 (call), shouldRevert true: a refused or failed transfer reverts the whole transaction.
    data: encodeFunctionData({ abi: ROLES_ABI, functionName: "execTransactionWithRole", args: [getAddress(args.token), 0n, transfer, 0, args.roleKey, true] }),
    value: 0n,
  };
}
