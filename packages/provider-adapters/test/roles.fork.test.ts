/**
 * The role compileRoles writes, run on a fork of Base Sepolia: the real
 * Roles Modifier v2 mastercopy, Zodiac's real ModuleProxyFactory, a real
 * Safe 1.4.1 and the real test USDC. No key that exists outside this
 * test, and nothing is sent to the network.
 *
 * Needs anvil (Foundry). Run with `npm run test:fork`; set ANVIL to the
 * binary when it is not on the PATH, and FORK_RPC_URL to fork from
 * another RPC.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicClient, createTestClient, createWalletClient, decodeErrorResult, encodeFunctionData, erc20Abi, http, parseAbi, parseEventLogs, parseUnits, zeroAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { compileRoles, rolesTransfer, type ApplyRolesOutput } from "../src/apply-roles.js";
import { SAFE_MODULE_ABI } from "../src/kinds/allowance-module.js";
import { BASE_SEPOLIA_PUBLIC_RPC } from "../src/kinds/base-sepolia-chain.js";
import { MODULE_PROXY_FACTORY, ROLES_ABI, ROLES_MASTERCOPY, ROLES_VIOLATION } from "../src/kinds/roles-modifier.js";

const PORT = 8546;
const RPC = `http://127.0.0.1:${PORT}`;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
// Safe 1.4.1, as deployed on Base Sepolia.
const SAFE_PROXY_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
const SAFE_L2_SINGLETON = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762";
const SAFE_FALLBACK_HANDLER = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
const SAFE_ABI = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "event ProxyCreation(address indexed proxy, address singleton)",
  "function execTransactionFromModule(address to, uint256 value, bytes data, uint8 operation) returns (bool)",
  "function addOwnerWithThreshold(address owner, uint256 threshold)",
]);

const usdc = (amount: string) => parseUnits(amount, 6);
const owner = privateKeyToAccount(generatePrivateKey());
const agent = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const vendor = privateKeyToAccount(generatePrivateKey()).address;
const other = privateKeyToAccount(generatePrivateKey()).address;

const transport = http(RPC);
const pub = createPublicClient({ chain: baseSepolia, transport });
const test = createTestClient({ chain: baseSepolia, transport, mode: "anvil" });
const wallet = (account: typeof owner) => createWalletClient({ account, chain: baseSepolia, transport });

let anvil: ChildProcess;
let safe: `0x${string}`;
let role: ApplyRolesOutput;

const balance = (address: string) => pub.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [address as `0x${string}`] });

/** Sends a call and waits. Resolves to why it was refused, or "paid". */
async function attempt(from: typeof owner, call: { to: `0x${string}`; data: Hex }): Promise<string> {
  try {
    await pub.call({ account: from.address, to: call.to, data: call.data });
  } catch (err) {
    const data = (function find(e: unknown): Hex | undefined {
      if (!e || typeof e !== "object") return undefined;
      const d = (e as { data?: unknown }).data;
      if (typeof d === "string" && d.startsWith("0x")) return d as Hex;
      return find((e as { cause?: unknown }).cause);
    })(err);
    if (!data || data === "0x") return "reverted without a reason";
    try {
      const decoded = decodeErrorResult({ abi: ROLES_ABI, data });
      return decoded.errorName === "ConditionViolation" ? (ROLES_VIOLATION[Number(decoded.args[0])] ?? `status ${decoded.args[0]}`) : decoded.errorName;
    } catch {
      return `unknown error ${data.slice(0, 10)}`;
    }
  }
  const hash = await wallet(from).sendTransaction({ to: call.to, data: call.data, gas: 1_000_000n });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  return receipt.status === "success" ? "paid" : "reverted on chain";
}

const pay = (to: string, amount: string, from = agent) => attempt(from, rolesTransfer({ rolesModifier: role.rolesModifier, roleKey: role.roleKey, token: USDC, to, amount: usdc(amount) }));
const exec = (to: string, data: Hex, operation = 0, value = 0n) =>
  attempt(agent, { to: role.rolesModifier as `0x${string}`, data: encodeFunctionData({ abi: ROLES_ABI, functionName: "execTransactionWithRole", args: [to as `0x${string}`, value, data, operation, role.roleKey, true] }) });

beforeAll(async () => {
  anvil = spawn(process.env.ANVIL ?? "anvil", ["--fork-url", process.env.FORK_RPC_URL ?? BASE_SEPOLIA_PUBLIC_RPC, "--port", String(PORT), "--silent"], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      await pub.getChainId();
      break;
    } catch (err) {
      if (i > 100) throw new Error(`anvil did not start: ${String(err)}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  for (const address of [ROLES_MASTERCOPY, MODULE_PROXY_FACTORY, SAFE_PROXY_FACTORY, SAFE_L2_SINGLETON, USDC] as const) {
    expect(await pub.getCode({ address }), `no contract at ${address} on the fork`).toBeTruthy();
  }
  for (const a of [owner, agent, stranger]) await test.setBalance({ address: a.address, value: 10n ** 18n });

  // A fresh 1-of-1 Safe.
  const initializer = encodeFunctionData({ abi: SAFE_ABI, functionName: "setup", args: [[owner.address], 1n, zeroAddress, "0x", SAFE_FALLBACK_HANDLER, zeroAddress, 0n, zeroAddress] });
  const hash = await wallet(owner).writeContract({ address: SAFE_PROXY_FACTORY, abi: SAFE_ABI, functionName: "createProxyWithNonce", args: [SAFE_L2_SINGLETON, initializer, BigInt(Date.now())] });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  safe = parseEventLogs({ abi: SAFE_ABI, logs: receipt.logs, eventName: "ProxyCreation" })[0]!.args.proxy;
  expect(await pub.readContract({ address: safe, abi: SAFE_MODULE_ABI, functionName: "getOwners" })).toEqual([owner.address]);

  // 10 test USDC in the Safe.
  await test.request({ method: "anvil_dealERC20" as never, params: [safe, USDC, "0x" + usdc("10").toString(16)] as never });
  expect(await balance(safe)).toBe(usdc("10"));

  // The pilot's rules: approval above 1 USDC, 3 USDC a day, one vendor.
  role = compileRoles({
    chainId: baseSepolia.id,
    safe,
    signer: agent.address,
    owners: [owner.address],
    roleKey: "treasury-agent",
    payees: [vendor],
    maxTransaction: { USDC: "2" },
    humanApprovalThreshold: { USDC: "1" },
    dailySpend: { USDC: "3" },
    tokens: { USDC: { address: USDC, decimals: 6 } },
  });

  // What the owners' signature does: the Safe makes each call of the batch.
  await test.setBalance({ address: safe, value: 10n ** 18n });
  await test.impersonateAccount({ address: safe });
  for (const t of role.batch.transactions) {
    const h = await createWalletClient({ account: safe, chain: baseSepolia, transport }).sendTransaction({ to: t.to as `0x${string}`, data: t.data, gas: 3_000_000n });
    const r = await pub.waitForTransactionReceipt({ hash: h });
    expect(r.status, `${t.contractMethod.name} failed`).toBe("success");
  }
  await test.stopImpersonatingAccount({ address: safe });
});

afterAll(() => {
  anvil?.kill();
});

describe("the role compileRoles writes, on a fork of Base Sepolia", () => {
  it("puts the Safe's own modifier where the batch said, owned by the Safe and enabled on it", async () => {
    const roles = role.rolesModifier as `0x${string}`;
    expect(await pub.readContract({ address: roles, abi: ROLES_ABI, functionName: "owner" })).toBe(safe);
    expect(await pub.readContract({ address: roles, abi: ROLES_ABI, functionName: "avatar" })).toBe(safe);
    expect(await pub.readContract({ address: roles, abi: ROLES_ABI, functionName: "target" })).toBe(safe);
    expect(await pub.readContract({ address: safe, abi: SAFE_MODULE_ABI, functionName: "isModuleEnabled", args: [roles] })).toBe(true);
  });

  it("refuses what is outside the role, and moves nothing", async () => {
    const before = await balance(safe);
    const transfer = (to: string, amount: string) => encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to as `0x${string}`, usdc(amount)] });

    expect(await pay(vendor, "1.000001")).toBe("ParameterGreaterThanAllowed");
    expect(await pay(vendor, "2")).toBe("ParameterGreaterThanAllowed");
    expect(await pay(other, "0.5")).toBe("OrViolation");
    expect(await pay(agent.address, "0.5")).toBe("OrViolation");
    // A key that was never given any role isn't known to the modifier at all.
    expect(await pay(vendor, "0.5", stranger)).toBe("NotAuthorized");
    expect(await exec(USDC, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [agent.address, usdc("1")] }))).toBe("FunctionNotAllowed");
    expect(await exec(USDC, encodeFunctionData({ abi: erc20Abi, functionName: "transferFrom", args: [safe, agent.address, usdc("1")] }))).toBe("FunctionNotAllowed");
    expect(await exec(USDC, transfer(vendor, "0.5"), 1)).toBe("DelegateCallNotAllowed");
    expect(await exec(vendor, "0x", 0, 1n)).toBe("TargetAddressNotAllowed");
    // Raising its own allowance, giving the role to someone else, making itself an owner.
    expect(await exec(role.rolesModifier, encodeFunctionData({ abi: ROLES_ABI, functionName: "setAllowance", args: [role.rules[0]!.allowanceKey!, usdc("1000"), usdc("1000"), usdc("1000"), 1n, 0n] }))).toBe("TargetAddressNotAllowed");
    expect(await exec(role.rolesModifier, encodeFunctionData({ abi: ROLES_ABI, functionName: "assignRoles", args: [stranger.address, [role.roleKey], [true]] }))).toBe("TargetAddressNotAllowed");
    expect(await exec(safe, encodeFunctionData({ abi: SAFE_ABI, functionName: "addOwnerWithThreshold", args: [agent.address, 1n] }))).toBe("TargetAddressNotAllowed");
    // Straight to the modifier or to the Safe, around the role.
    expect(await attempt(agent, { to: role.rolesModifier as `0x${string}`, data: encodeFunctionData({ abi: ROLES_ABI, functionName: "setAllowance", args: [role.rules[0]!.allowanceKey!, usdc("1000"), usdc("1000"), usdc("1000"), 1n, 0n] }) })).not.toBe("paid");
    expect(await attempt(agent, { to: safe, data: encodeFunctionData({ abi: SAFE_ABI, functionName: "execTransactionFromModule", args: [USDC, 0n, transfer(agent.address, "1"), 0] }) })).not.toBe("paid");

    expect(await balance(safe)).toBe(before);
    expect(await balance(vendor)).toBe(0n);
  });

  it("pays the vendor inside the role, up to the cap and the day's allowance", async () => {
    expect(await pay(vendor, "0.5")).toBe("paid");
    expect(await balance(vendor)).toBe(usdc("0.5"));
    expect(await pay(vendor, "1")).toBe("paid"); // the cap itself goes through
    expect(await pay(vendor, "1")).toBe("paid");
    expect(await balance(vendor)).toBe(usdc("2.5"));
    // 0.5 of the day's 3 is left.
    expect(await pay(vendor, "0.6")).toBe("AllowanceExceeded");
    expect(await pay(vendor, "0.5")).toBe("paid");
    expect(await pay(vendor, "0.000001")).toBe("AllowanceExceeded");
    expect(await balance(vendor)).toBe(usdc("3"));
    expect(await balance(safe)).toBe(usdc("7"));
  });

  it("refills the allowance after 24 hours", async () => {
    await test.increaseTime({ seconds: 86_400 });
    await test.mine({ blocks: 1 });
    expect(await pay(vendor, "1")).toBe("paid");
    expect(await balance(vendor)).toBe(usdc("4"));
  });

  it("stops the agent once the owners take the role away", async () => {
    await test.impersonateAccount({ address: safe });
    const h = await createWalletClient({ account: safe, chain: baseSepolia, transport }).writeContract({ address: role.rolesModifier as `0x${string}`, abi: ROLES_ABI, functionName: "assignRoles", args: [agent.address, [role.roleKey], [false]] });
    await pub.waitForTransactionReceipt({ hash: h });
    await test.stopImpersonatingAccount({ address: safe });
    expect(await pay(vendor, "0.5")).toBe("NoMembership");
  });
});
