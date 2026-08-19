import type { JsonObject, JsonValue, PermissionContext, PermissionDecision, PolicyRule, ToolRisk } from "../types.js";
import { getPath, stableStringify } from "../util/json.js";
import { matchesGlob } from "../util/text.js";

const riskRank: Record<ToolRisk, number> = { low: 0, medium: 1, high: 2, critical: 3 };

function matchesValue(actual: unknown, operator: NonNullable<PolicyRule["argumentConditions"]>[number]["operator"], expected?: JsonValue): boolean {
  switch (operator) {
    case "exists": return actual !== undefined;
    case "equals": return stableStringify(actual) === stableStringify(expected);
    case "not_equals": return stableStringify(actual) !== stableStringify(expected);
    case "contains": {
      if (typeof actual === "string") return actual.includes(String(expected ?? ""));
      if (Array.isArray(actual)) return actual.some((item) => stableStringify(item) === stableStringify(expected));
      return false;
    }
    case "matches": {
      if (typeof actual !== "string" || typeof expected !== "string") return false;
      try { return new RegExp(expected, "u").test(actual); } catch { return false; }
    }
  }
}

function ruleMatches(rule: PolicyRule, context: PermissionContext): boolean {
  if (rule.toolPattern && !matchesGlob(context.tool.name, rule.toolPattern)) return false;
  if (rule.agentPattern && !matchesGlob(context.agentId, rule.agentPattern)) return false;
  if (rule.userPattern && !matchesGlob(context.userId ?? "", rule.userPattern)) return false;
  if (rule.workspacePattern && !matchesGlob(context.workspaceId ?? "", rule.workspacePattern)) return false;
  if (rule.sideEffects && !rule.sideEffects.includes(context.tool.sideEffect)) return false;
  if (rule.risks && !rule.risks.includes(context.tool.risk)) return false;
  if (rule.argumentConditions && !rule.argumentConditions.every((condition) => matchesValue(getPath(context.arguments, condition.path), condition.operator, condition.value))) return false;
  return true;
}

export class PermissionEngine {
  readonly rules: PolicyRule[];

  constructor(rules: PolicyRule[] = [], private readonly defaultEffect: PermissionDecision["effect"] = "ask") {
    this.rules = [...rules].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  }

  decide(context: PermissionContext): PermissionDecision {
    if (context.tool.requiresApproval === "always") return { effect: "ask", reason: `${context.tool.name} always requires approval` };
    for (const rule of this.rules) {
      if (ruleMatches(rule, context)) return { effect: rule.effect, reason: rule.reason, ruleId: rule.id };
    }
    if (context.tool.requiresApproval === "never") return { effect: "allow", reason: "Tool explicitly does not require approval" };
    if (context.tool.sideEffect === "none" || context.tool.sideEffect === "local_read" || context.tool.sideEffect === "network_read") {
      if (riskRank[context.tool.risk] <= riskRank.medium) return { effect: "allow", reason: "Low-risk read-only default" };
    }
    return { effect: this.defaultEffect, reason: `Default policy for ${context.tool.risk}-risk ${context.tool.sideEffect} tool` };
  }

  explain(context: PermissionContext): JsonObject {
    const matching = this.rules.filter((rule) => ruleMatches(rule, context)).map((rule) => ({ id: rule.id, priority: rule.priority, effect: rule.effect, reason: rule.reason }));
    const decision = this.decide(context);
    return { decision: decision as unknown as JsonObject, matching: matching as unknown as JsonValue };
  }
}
