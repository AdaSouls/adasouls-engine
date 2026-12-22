# @adasouls/provider-adapters

`WalletProvider`/`AccountProvider`/`ChainAdapter`/... interfaces per
ADR-006, plus a mock (fully self-contained) and a real Safe-on-Base-Sepolia
implementation. Providers are the custody boundary, and they run where
the keys are: in the agent developer's own runtime, with the developer's
own keys. AdaSouls never holds a key that moves money and never executes
a real payment with these adapters (its worker uses only the mock): the
agent pays by itself and AdaSouls verifies the payment.

## What's implemented (Phase 5)

- `AccountProvider` + `ChainAdapter` interfaces (`src/types.ts`).
- `MockAccountProvider` / `MockChainAdapter` — in-memory, deterministic,
  what the default test suite runs against.
- `SafeAccountProvider` / `BaseSepoliaChainAdapter` — a real
  implementation, per `src/kinds/safe.ts`'s onboarding-checklist comment.
  A transfer takes one of two paths, depending on what the connection's
  signer is on chain:
  - a **delegate** of Safe's Allowance Module (and not an owner): it goes
    through `executeAllowanceTransfer`, and the module contract refuses
    anything over what is left of the allowance. This is the path an
    agent's connection should be on. `checkSpendingLimit()` reads the
    allowance and answers with `enforcedBy: "allowance-module"`.
  - an **owner** of the Safe: a normal Safe transaction, with no on-chain
    limit. `checkSpendingLimit()` says so rather than pretend one was
    checked.

  `ExecutionResult.path` records which one ran.
- `compileLimits()` and the `apply-limits` script (below): an agent's
  declared limits as the Safe transactions that set them on chain.

- `StripePaymentProvider` — a `PaymentProvider` for card payments, in
  Stripe **test mode only** (`src/kinds/stripe.ts`):
  - `verify(reference)` reads a PaymentIntent and returns its status,
    amount (smallest currency unit), currency, creation time, `livemode`
    and `metadata.action_id`.
  - `pay({ actionId, amount, currency })`, for buyer agents, creates and
    confirms a PaymentIntent in one server-side call with a Stripe test
    card (`pm_card_visa` by default), redirect-based methods off
    (`allow_redirects: "never"`, so no `return_url`) and
    `error_on_requires_action`. The action id goes in
    `metadata.action_id` and is the idempotency key, so a retry never
    charges twice.
  - The constructor refuses a live key (`sk_live_`, `rk_live_`) and
    anything else that isn't `sk_test_`/`rk_test_`; any PaymentIntent that
    comes back with `livemode: true` is refused, not returned.
  - Nothing is logged. Results carry only the fields above, and errors
    (`StripeAdapterError`) only Stripe's message, codes, request id and
    PaymentIntent id, never the raw response or the key.

  Against Stripe's test mode for real (not run by `npm test`):
  ```bash
  STRIPE_TEST_SECRET_KEY=sk_test_... npm run test:stripe
  ```

`npm test` runs only against the mocks — no credentials needed. It's a
real dependency-free unit/contract test suite, safe to run anywhere,
including CI.

## Verifying against a real testnet Safe

This needs a throwaway testnet wallet you control — **not** an AdaSouls
credential, and not real money at any point. The keys stay with whoever
runs the adapter; this only proves the adapter's plumbing works against
a real chain.

1. Generate a throwaway private key (anything works, e.g.
   `npx viem generatePrivateKey` or any wallet tool) — **never reuse a
   key that holds anything real.**
2. Fund it with a little Base Sepolia ETH (for gas) from a public faucet,
   e.g. <https://www.alchemy.com/faucets/base-sepolia> — no account
   needed for most faucets.
3. Deploy a 1-of-1 Safe you own:
   ```bash
   TESTNET_SIGNER_PRIVATE_KEY=0x... npm run deploy:testnet-safe
   ```
   Run against Base Sepolia on 2026-10-07.
4. Fund the resulting Safe address with a little testnet USDC (Circle's
   Base Sepolia faucet, or bridge/swap a small amount).
5. Run the real test:
   ```bash
   TESTNET_SIGNER_PRIVATE_KEY=0x... TESTNET_SAFE_ADDRESS=0x... npm run test:testnet
   ```

## Putting an agent's limits on chain

```bash
npm run apply-limits -- --manifest path/to/alma.yaml \
  --safe 0xSafe… --delegate 0xAgentSigner… --out alma-limits.json
```

Reads the Safe and the tokens (read-only calls), and writes a batch for
Safe{Wallet}'s Transaction Builder: enable the Allowance Module if it
isn't, add the agent's signer as a delegate, and set one allowance per
asset from `dailySpend`, resetting every 1440 minutes. It takes no key
and sends nothing: the Safe's owners review and sign the batch, since
raising a limit must stay something only they can do. It refuses to make
an owner the delegate.

It prints what the chain will **not** enforce afterwards. The module has
no per-transfer cap, so `maxTransaction` stays with the custody service
(the Zodiac Roles modifier could enforce it on chain); it doesn't
restrict who is paid; approval thresholds have no equivalent.

What has and hasn't been checked against Base Sepolia (2026-10-07):

- The module: there is no Base Sepolia entry in Safe's published
  deployment list for it. The address used
  (`0xAA46724893dedD72658219405185Fb0Fc91e091C`, v0.1.1) is the one
  listed for Base mainnet; on Base Sepolia it holds byte-identical code
  and answers `NAME()`, `VERSION()`, `getTokenAllowance`, `getDelegates`.
- The batch was executed on a 1-of-1 Safe
  (`0x4cA489903D7A13432ba9A0d3999E82dc43A1e86a`) with a 5 USDC daily
  limit, as one MultiSend signed by its owner
  (`scripts/execute-batch-testnet.ts`, a testnet-only helper): the
  module was enabled, the delegate added and the allowance set, as read
  back from the chain.
- The delegate then paid through `execute()`: 1 USDC went through the
  module; 5 USDC was refused before broadcast with 4 left of the
  allowance and 19 USDC in the Safe; the same 5 USDC broadcast without a
  simulation was mined as reverted and moved nothing; the remaining 4
  USDC went through, and 0.01 more was refused.
- **Not done:** importing the batch into Safe{Wallet}'s Transaction
  Builder (it was executed from code), a Safe with more than one owner,
  and the allowance's reset after 1440 minutes.

The delegate cases in `test/safe.testnet.test.ts` need
`TESTNET_DELEGATE_PRIVATE_KEY` (a delegate with an allowance left,
funded with a little ETH for its own gas).

`test:testnet` is a **separate** vitest config/script from `npm test` —
the default suite never touches the network, matching
`adasouls-worker/REPOSITORY.md`'s documented pattern for provider
adapter tests ("skipped by default in CI unless credentials are
present").

## Putting an agent's pay rules on chain with Zodiac Roles

```bash
npm run apply-roles -- --manifest ./alma.yaml --safe 0xSafe… --signer 0xAgentSigner… --payee 0xVendor…
```

The Allowance Module holds a daily limit and nothing else. The Zodiac
Roles Modifier v2 also holds a cap per transfer and a list of payees, so
`compileRoles` turns more of the policy into something the chain
enforces. The batch gives the Safe its own modifier (a proxy of the
mastercopy `0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5`, owned by the
Safe) if it has none, and gives the agent's signer one role: `transfer`
on each allowed token, only to the listed payees, at most the cap per
transfer, within an allowance that refills every 24 hours. Like
`apply-limits`, it takes no key and sends nothing, and it refuses to
give the role to an owner.

The cap per transfer is the lower of `maxTransaction` and
`humanApprovalThreshold`. A payment above the approval threshold needs a
person, and on chain the only people are the Safe's owners, so they send
it themselves; the agent's signer never can. The chain checks a payee's
address, not who stands behind it: counterparty rules stay with the
policy check.

The agent's signer pays by sending `rolesTransfer(...)` to the modifier
(`execTransactionWithRole`), and the Safe makes the transfer.

What has and hasn't been checked (2026-12-22):

- On a fork of Base Sepolia (`npm run test:fork`, needs anvil), with the
  real mastercopy, Zodiac's ModuleProxyFactory, a fresh 1-of-1 Safe 1.4.1
  and the real test USDC: the batch runs, a payment inside the role goes
  through, the cap itself goes through, and the allowance refills after
  24 hours. Refused, with nothing moved: over the cap
  (`ParameterGreaterThanAllowed`), an unlisted payee or the agent itself
  (`OrViolation`), over the day's allowance (`AllowanceExceeded`),
  `approve` and `transferFrom` (`FunctionNotAllowed`), a delegatecall,
  sending ETH, raising its own allowance, assigning the role, making
  itself an owner, going around the modifier, a key with no role, and the
  agent after the owners revoked it (`NoMembership`).
- **Not done:** the same on Base Sepolia itself, importing the batch into
  Safe{Wallet}'s Transaction Builder, a Safe with more than one owner,
  several agents on one Safe, and hiring through a router.

## Status

Phase 5 (`09-custody-and-key-management.md`'s onboarding checklist
documented in `src/kinds/safe.ts`): authorization model, revocation path,
and failure semantics are real and documented. Independent limit
enforcement (Safe's Allowance Module) is wired: reads are verified
against Base Sepolia, the delegate's transfer is not yet. Unit and
contract tests (against the mock, and of the allowance arithmetic and
the compiled batch) pass; the real testnet integration test is written
but not yet run against a Safe you own
— needs the setup above.
