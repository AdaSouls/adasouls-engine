import { describe, expect, it } from "vitest";
import { decodeFunctionData, erc20Abi } from "viem";
import { compileRoles, rolesTransfer, transferConditions, type ApplyRolesInput } from "../src/apply-roles.js";
import { MODULE_PROXY_FACTORY, Operator, ParameterType, ROLES_ABI, ROLES_MASTERCOPY, predictRolesAddress } from "../src/kinds/roles-modifier.js";

const SAFE = "0x4cA489903D7A13432ba9A0d3999E82dc43A1e86a";
const SIGNER = "0x1111111111111111111111111111111111111111";
const OWNER = "0x2222222222222222222222222222222222222222";
const VENDOR = "0x3333333333333333333333333333333333333333";
const VENDOR_2 = "0x4444444444444444444444444444444444444444";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

const input = (over: Partial<ApplyRolesInput> = {}): ApplyRolesInput => ({
  chainId: 84532,
  safe: SAFE,
  signer: SIGNER,
  owners: [OWNER],
  roleKey: "treasury-agent",
  payees: [VENDOR],
  maxTransaction: { USDC: "2" },
  humanApprovalThreshold: { USDC: "1" },
  dailySpend: { USDC: "3" },
  tokens: { USDC: { address: USDC, decimals: 6 } },
  createdAt: 1,
  ...over,
});
const names = (over?: Partial<ApplyRolesInput>) => compileRoles(input(over)).batch.transactions.map((t) => t.contractMethod.name);

describe("compileRoles", () => {
  it("deploys the Safe's modifier, enables it, sets the allowance, scopes transfer and assigns the role", () => {
    const out = compileRoles(input());
    expect(out.batch.transactions.map((t) => t.contractMethod.name)).toEqual(["deployModule", "enableModule", "setAllowance", "scopeTarget", "scopeFunction", "assignRoles"]);
    expect(out.batch.chainId).toBe("84532");
    expect(out.batch.meta.createdFromSafeAddress).toBe(SAFE);
    expect(out.rolesModifier).toBe(predictRolesAddress(SAFE, 0n));
    const [deploy, enable, , scopeTarget, scopeFunction, assign] = out.batch.transactions;
    expect(deploy!.to).toBe(MODULE_PROXY_FACTORY);
    expect(deploy!.contractInputsValues.masterCopy).toBe(ROLES_MASTERCOPY);
    expect(enable!.to).toBe(SAFE);
    expect(enable!.contractInputsValues.module).toBe(out.rolesModifier);
    for (const t of [scopeTarget!, scopeFunction!, assign!]) expect(t.to).toBe(out.rolesModifier);
    expect(decodeFunctionData({ abi: ROLES_ABI, data: assign!.data }).args).toEqual([SIGNER, [out.roleKey], [true]]);
  });

  it("caps each transfer at the approval threshold when it is below maxTransaction, and says so", () => {
    const out = compileRoles(input());
    expect(out.rules).toMatchObject([{ asset: "USDC", token: USDC, payees: [VENDOR], perTransfer: "1", perTransferBaseUnits: "1000000", daily: "3", dailyBaseUnits: "3000000" }]);
    expect(out.notes.join("\n")).toContain("An approved payment above it is sent by the Safe's owners");
    expect(compileRoles(input({ humanApprovalThreshold: undefined })).rules[0]!.perTransferBaseUnits).toBe("2000000");
    expect(compileRoles(input({ maxTransaction: { USDC: "0.5" } })).rules[0]!.perTransferBaseUnits).toBe("500000");
  });

  it("writes the conditions the modifier expects: payee one of the list, amount under the cap and within the allowance", () => {
    const out = compileRoles(input({ payees: [VENDOR, VENDOR_2] }));
    const scope = out.batch.transactions.find((t) => t.contractMethod.name === "scopeFunction")!;
    const { args } = decodeFunctionData({ abi: ROLES_ABI, data: scope.data });
    const [roleKey, target, selector, conditions, options] = args as [string, string, string, { parent: number; paramType: number; operator: number; compValue: string }[], number];
    expect(roleKey).toBe(out.roleKey);
    expect(target).toBe(USDC);
    expect(selector).toBe("0xa9059cbb");
    expect(options).toBe(0);
    expect(conditions.map((c) => [c.parent, c.paramType, c.operator])).toEqual([
      [0, ParameterType.Calldata, Operator.Matches],
      [0, ParameterType.None, Operator.Or],
      [0, ParameterType.None, Operator.And],
      [1, ParameterType.Static, Operator.EqualTo],
      [1, ParameterType.Static, Operator.EqualTo],
      [2, ParameterType.Static, Operator.LessThan],
      [2, ParameterType.Static, Operator.WithinAllowance],
    ]);
    expect(BigInt(conditions[5]!.compValue)).toBe(1_000_001n);
    expect(conditions[6]!.compValue).toBe(out.rules[0]!.allowanceKey);
    expect(JSON.parse(scope.contractInputsValues.conditions!)).toHaveLength(7);
  });

  it("leaves the allowance out when no dailySpend is declared, and says what that means", () => {
    expect(names({ dailySpend: undefined })).toEqual(["deployModule", "enableModule", "scopeTarget", "scopeFunction", "assignRoles"]);
    expect(transferConditions([VENDOR], 1n)).toHaveLength(5);
    expect(compileRoles(input({ dailySpend: undefined })).notes.join("\n")).toContain("not how many the agent's signer makes in a day");
  });

  it("uses the Safe's existing modifier instead of deploying one", () => {
    const roles = "0x5555555555555555555555555555555555555555";
    expect(names({ rolesModifier: roles, modifierEnabled: true })).toEqual(["setAllowance", "scopeTarget", "scopeFunction", "assignRoles"]);
    expect(names({ rolesModifier: roles, modifierEnabled: false })[0]).toBe("enableModule");
    expect(compileRoles(input({ rolesModifier: roles, modifierEnabled: true })).rolesModifier).toBe(roles);
  });

  it("refuses a signer that could change its own role, and a role with nobody or itself to pay", () => {
    expect(() => compileRoles(input({ signer: OWNER }))).toThrow(/is an owner of the Safe/);
    expect(() => compileRoles(input({ signer: SAFE }))).toThrow(/can't be the Safe itself/);
    expect(() => compileRoles(input({ payees: [] }))).toThrow(/no payee is listed/);
    expect(() => compileRoles(input({ payees: [SIGNER] }))).toThrow(/pay itself/);
    expect(() => compileRoles(input({ payees: [SAFE] }))).toThrow(/payee of itself/);
  });

  it("refuses limits it can't turn into a role", () => {
    expect(() => compileRoles(input({ maxTransaction: undefined, humanApprovalThreshold: undefined }))).toThrow(/no per-transfer cap/);
    expect(() => compileRoles(input({ tokens: {} }))).toThrow(/no token address is known for USDC/);
    expect(() => compileRoles(input({ humanApprovalThreshold: { USDC: "1.0000001" } }))).toThrow(/only 6 decimals/);
    expect(() => compileRoles(input({ maxTransaction: { USDC: "abc" } }))).toThrow(/not a decimal amount/);
    expect(() => compileRoles(input({ dailySpend: { USDC: "0.5" } }))).toThrow(/below the per-transfer cap/);
    expect(() => compileRoles(input({ roleKey: "x".repeat(32) }))).toThrow(/1 to 31 characters/);
  });

  it("says what the chain does not enforce", () => {
    const notes = compileRoles(input()).notes.join("\n");
    expect(notes).toContain("verified record");
    expect(notes).toContain("Any other module enabled on the Safe goes around this role");
  });
});

describe("rolesTransfer", () => {
  it("is a call to the modifier that makes the Safe transfer the token, and reverts when refused", () => {
    const roleKey = compileRoles(input()).roleKey;
    const call = rolesTransfer({ rolesModifier: "0x5555555555555555555555555555555555555555", roleKey, token: USDC, to: VENDOR, amount: 500_000n });
    expect(call.to).toBe("0x5555555555555555555555555555555555555555");
    const { functionName, args } = decodeFunctionData({ abi: ROLES_ABI, data: call.data });
    expect(functionName).toBe("execTransactionWithRole");
    const [to, value, data, operation, key, shouldRevert] = args as [string, bigint, `0x${string}`, number, string, boolean];
    expect([to, value, operation, key, shouldRevert]).toEqual([USDC, 0n, 0, roleKey, true]);
    expect(decodeFunctionData({ abi: erc20Abi, data }).args).toEqual([VENDOR, 500_000n]);
  });
});
