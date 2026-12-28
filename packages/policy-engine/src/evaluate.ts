import type {
  EvaluationContext,
  MatchedPolicy,
  Policy,
  PolicyEvaluation,
  PolicyKind,
  RulesFor,
} from "./types.js";
import { POLICY_EVALUATION_ORDER } from "./types.js";
import { combineSelfRulesRestrictive, evaluateSelfRules, type KindResult } from "./kinds/self.js";
import { combineCounterpartyRulesRestrictive, evaluateCounterpartyRules } from "./kinds/counterparty.js";
import { combineMarketRulesRestrictive, evaluateMarketRules } from "./kinds/market.js";
import { combineExecutionRulesRestrictive, evaluateExecutionRules } from "./kinds/execution.js";

export type { KindResult };

const KIND_HANDLERS: {
  [K in PolicyKind]: {
    combineRestrictive: (a: RulesFor<K>, b: RulesFor<K>) => RulesFor<K>;
    evaluateRules: (rules: RulesFor<K>, ctx: EvaluationContext) => KindResult;
  };
} = {
  self: { combineRestrictive: combineSelfRulesRestrictive, evaluateRules: evaluateSelfRules },
  counterparty: { combineRestrictive: combineCounterpartyRulesRestrictive, evaluateRules: evaluateCounterpartyRules },
  market: { combineRestrictive: combineMarketRulesRestrictive, evaluateRules: evaluateMarketRules },
  execution: { combineRestrictive: combineExecutionRulesRestrictive, evaluateRules: evaluateExecutionRules },
};

function isAgentScoped(policy: Policy, agentId: string): boolean {
  return policy.scope.agentId === agentId;
}

function isOrgScoped(policy: Policy): boolean {
  return policy.scope.agentId === undefined;
}

/** A policy this agent answers to: its own, or one with no agent named. */
function concernsAgent(policy: Policy, agentId: string): boolean {
  return isOrgScoped(policy) || isAgentScoped(policy, agentId);
}

/**
 * Resolves the effective rule set for one kind from every applicable
 * policy of that kind:
 * - Multiple policies at the SAME scope level (e.g. two org policies)
 *   combine restrictively (most-restrictive-wins per field) -- this is
 *   "fail-closed AND semantics," implemented at the rule-value level so
 *   a tighter earlier policy can never be silently dropped by a later
 *   one (see merge.ts).
 * - Agent-scoped policies are then combined with the org-scoped ones
 *   the same way. An organization's rules are a ceiling: an agent's own
 *   policy can tighten any of them and loosen none. (Until 0.2.0 an
 *   agent policy REPLACED the org's value for the same rule key, so an
 *   agent-scoped policy could raise its own limit.)
 */
function resolveEffectiveRules<K extends PolicyKind>(
  kind: K,
  policiesOfKind: Policy<K>[],
  agentId: string
): RulesFor<K> {
  const handler = KIND_HANDLERS[kind];
  const orgRules = policiesOfKind.filter(isOrgScoped).map((p) => p.rules);
  const agentRules = policiesOfKind.filter((p) => isAgentScoped(p, agentId)).map((p) => p.rules);

  const orgMerged = orgRules.reduce<RulesFor<K> | undefined>(
    (acc, r) => (acc ? handler.combineRestrictive(acc, r) : r),
    undefined
  ) ?? ({} as RulesFor<K>);
  const agentMerged = agentRules.reduce<RulesFor<K> | undefined>(
    (acc, r) => (acc ? handler.combineRestrictive(acc, r) : r),
    undefined
  );

  return agentMerged ? handler.combineRestrictive(orgMerged, agentMerged) : orgMerged;
}

/** Both layers must pass: any fail denies, otherwise any approval asked for is needed. */
function combineLayers(layers: KindResult[]): KindResult {
  const failed = layers.filter((l) => l.outcome === "fail");
  if (failed.length > 0) {
    return { outcome: "fail", reasons: failed.flatMap((l) => l.reasons), approvalsRequired: [] };
  }
  const approvals = [...new Set(layers.flatMap((l) => l.approvalsRequired))];
  return approvals.length > 0
    ? { outcome: "requires_approval", reasons: layers.flatMap((l) => l.reasons), approvalsRequired: approvals }
    : { outcome: "pass", reasons: [], approvalsRequired: [] };
}

/**
 * The only entry point. Evaluates self -> counterparty -> market ->
 * execution in that fixed order (11-policy-model.md). Short-circuits on
 * the first hard "fail" (remaining kinds aren't evaluated -- there's no
 * reason to, the action is already denied), but a "requires_approval"
 * outcome does NOT short-circuit -- evaluation continues so the caller
 * sees every approval needed, not just the first one. A later "fail"
 * discards those approvals: a denied action is never approvable.
 *
 * Policies scoped to a payment rail (`scope.rail`) are a second layer
 * inside each kind. The policies without a rail are evaluated first, as
 * always; then those for the action's rail, with the day's spend on
 * that rail. Both must pass, so a rail's policy can only tighten. An
 * action that does not say which rail it uses is denied as soon as one
 * of the agent's policies names a rail: leaving the rail out must not
 * be a way around a rail's limit.
 */
export function evaluatePolicy(policies: Policy[], context: EvaluationContext): PolicyEvaluation {
  const reasons: string[] = [];
  const approvalsRequired: string[] = [];
  const matchedPolicies: MatchedPolicy[] = [];
  let allowed = true;

  const rail = context.intent.paymentRail;
  if (rail === undefined && policies.some((p) => p.scope.rail !== undefined && concernsAgent(p, context.agentId))) {
    return {
      allowed: false,
      reasons: ["the action does not state its payment rail, and a policy sets limits per rail"],
      approvalsRequired,
      matchedPolicies,
    };
  }
  const railContext: EvaluationContext =
    rail !== undefined && context.dailySpendSoFarByRail?.[rail] !== undefined
      ? { ...context, dailySpendSoFar: context.dailySpendSoFarByRail[rail] }
      : context;

  for (const kind of POLICY_EVALUATION_ORDER) {
    const ofKind = policies.filter((p) => p.kind === kind) as Policy<typeof kind>[];
    const policiesOfKind = ofKind.filter((p) => p.scope.rail === undefined);
    const railPolicies = rail === undefined ? [] : ofKind.filter((p) => p.scope.rail === rail);
    const handler = KIND_HANDLERS[kind];

    // Individual per-policy outcomes, for the audit-facing matchedPolicies
    // list -- evaluated against each policy's own (unmerged) rules, since
    // that's what "which policyId contributed what" means.
    for (const policy of policiesOfKind) {
      const individual = handler.evaluateRules(policy.rules, context);
      matchedPolicies.push({ policyId: policy.id, kind, outcome: individual.outcome });
    }

    for (const policy of railPolicies) {
      const individual = handler.evaluateRules(policy.rules, railContext);
      matchedPolicies.push({ policyId: policy.id, kind, outcome: individual.outcome });
    }

    if (policiesOfKind.length === 0 && railPolicies.length === 0) continue;

    const layers: KindResult[] = [];
    if (policiesOfKind.length > 0) {
      layers.push(handler.evaluateRules(resolveEffectiveRules(kind, policiesOfKind, context.agentId), context));
    }
    if (railPolicies.length > 0) {
      layers.push(handler.evaluateRules(resolveEffectiveRules(kind, railPolicies, context.agentId), railContext));
    }
    const result = combineLayers(layers);

    if (result.outcome === "fail") {
      allowed = false;
      reasons.push(...result.reasons);
      // A hard deny wins over any approval an earlier kind asked for:
      // callers route "approvalsRequired non-empty" to pending_approval,
      // so leaving them here would let a human approve a denied action.
      approvalsRequired.length = 0;
      break; // short-circuit: no reason to evaluate later kinds
    }
    if (result.outcome === "requires_approval") {
      allowed = false;
      approvalsRequired.push(...result.approvalsRequired);
    }
  }

  return { allowed, reasons, approvalsRequired, matchedPolicies };
}
