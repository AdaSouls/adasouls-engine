/**
 * Compiles an agent's alma.yaml into the Safe transactions that make the
 * chain enforce its pay rules with the Zodiac Roles Modifier v2: give
 * the Safe its own modifier if it has none, and give the agent's signer
 * a role that can only transfer the allowed tokens, to the listed
 * payees, up to a cap per transfer and an allowance per day.
 *
 * It signs and sends NOTHING, and takes no key. It reads the Safe (its
 * owners, whether the modifier is there and enabled) and each token's
 * decimals, and writes a file the Safe's owners import in Safe{Wallet} >
 * Apps > Transaction Builder, review, and sign.
 *
 * Usage:
 *   npm run apply-roles -- --safe 0xSafe… --signer 0xAgentSigner… --payee 0xVendor… [--payee 0x…] \
 *     [--manifest ./alma.yaml] [--role treasury-agent] [--out ./alma-role.json] \
 *     [--rpc https://sepolia.base.org] [--token DAI=0x…]
 *
 * The batch's transactions were executed on a fork of Base Sepolia and
 * did what they say: see test/roles.fork.test.ts. NOT YET VERIFIED:
 * importing the file into Safe{Wallet}. Check what the Transaction
 * Builder shows before signing. On a 1-of-1 TESTNET Safe,
 * scripts/execute-batch-testnet.ts sends the same batch from code.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createPublicClient, erc20Abi, getAddress, http } from "viem";
import { parseManifestYaml } from "@adasouls/alma-manifest";
import { compileRoles } from "../src/apply-roles.js";
import { SAFE_MODULE_ABI } from "../src/kinds/allowance-module.js";
import { BASE_SEPOLIA_PUBLIC_RPC } from "../src/kinds/base-sepolia-chain.js";
import { MODULE_PROXY_FACTORY, ROLES_MASTERCOPY, predictRolesAddress } from "../src/kinds/roles-modifier.js";

/** Token addresses this script knows without being told, per chain id. Anything else: --token SYMBOL=0x… */
const KNOWN_TOKENS: Record<number, Record<string, string>> = {
  84532: { USDC: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
};

const { values } = parseArgs({
  options: {
    manifest: { type: "string", default: "./alma.yaml" },
    safe: { type: "string" },
    signer: { type: "string" },
    payee: { type: "string", multiple: true, default: [] },
    role: { type: "string" },
    rpc: { type: "string", default: BASE_SEPOLIA_PUBLIC_RPC },
    token: { type: "string", multiple: true, default: [] },
    out: { type: "string", default: "./alma-role.json" },
  },
});

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (!values.safe || !values.signer) fail("--safe (the Safe's address) and --signer (the agent signer's address) are required");
if (values.payee!.length === 0) fail("--payee is required, once per address the agent may pay");

const manifest = parseManifestYaml(readFileSync(values.manifest!, "utf-8"));
const authority = manifest.authority ?? {};

const client = createPublicClient({ transport: http(values.rpc) });
const chainId = await client.getChainId();
const safe = getAddress(values.safe);
for (const address of [ROLES_MASTERCOPY, MODULE_PROXY_FACTORY] as const) {
  if (((await client.getCode({ address })) ?? "0x") === "0x") fail(`there is no contract at ${address} on chain ${chainId}: the Roles Modifier is not deployed there`);
}

const predicted = predictRolesAddress(safe, 0n);
const [owners, deployed] = await Promise.all([
  client.readContract({ address: safe, abi: SAFE_MODULE_ABI, functionName: "getOwners" }),
  client.getCode({ address: predicted }).then((code) => (code ?? "0x") !== "0x"),
]).catch(() => fail(`${safe} doesn't answer as a Safe on chain ${chainId}`));
const modifierEnabled = deployed ? await client.readContract({ address: safe, abi: SAFE_MODULE_ABI, functionName: "isModuleEnabled", args: [predicted] }) : false;

const addresses: Record<string, string> = { ...KNOWN_TOKENS[chainId] };
for (const pair of values.token!) {
  const [symbol, address] = pair.split("=");
  if (!symbol || !address) fail(`--token: write it as SYMBOL=0x…, got "${pair}"`);
  addresses[symbol.toUpperCase()] = address;
}
const tokens: Record<string, { address: string; decimals: number }> = {};
for (const symbol of new Set([...Object.keys(authority.maxTransaction ?? {}), ...Object.keys(authority.humanApprovalThreshold ?? {})])) {
  const address = addresses[symbol];
  if (!address) continue; // compileRoles names the missing asset.
  // The token's own decimals(), never assumed.
  tokens[symbol] = { address, decimals: await client.readContract({ address: getAddress(address), abi: erc20Abi, functionName: "decimals" }) };
}

let output: ReturnType<typeof compileRoles>;
try {
  output = compileRoles({
    chainId,
    safe,
    signer: values.signer,
    owners: [...owners],
    ...(deployed ? { rolesModifier: predicted, modifierEnabled } : {}),
    roleKey: values.role ?? manifest.metadata.name,
    payees: values.payee!,
    maxTransaction: authority.maxTransaction,
    humanApprovalThreshold: authority.humanApprovalThreshold,
    dailySpend: authority.dailySpend,
    tokens,
  });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

writeFileSync(values.out!, JSON.stringify(output.batch, null, 2) + "\n", "utf-8");

console.log(`Safe ${safe} on chain ${chainId} (${owners.length} owner${owners.length === 1 ? "" : "s"})`);
console.log(`Roles Modifier ${output.rolesModifier} ${deployed ? (modifierEnabled ? "already deployed and enabled" : "deployed, not enabled yet") : "not deployed yet: the batch deploys it"}`);
console.log(`Agent signer ${getAddress(values.signer)}, role key ${output.roleKey}`);
console.log("");
console.log(`${output.batch.transactions.length} transactions written to ${values.out}:`);
for (const t of output.batch.transactions) console.log(`  - ${t.contractMethod.name}`);
console.log("");
console.log("After the owners sign it, the chain allows the agent's signer:");
for (const line of output.enforced) console.log(`  - ${line}`);
console.log("");
console.log("Know before signing:");
for (const note of output.notes) console.log(`  - ${note}`);
console.log("");
console.log("Nothing was signed or sent. Import the file in Safe{Wallet} > Apps > Transaction Builder, check each transaction there, and sign as the owners.");
