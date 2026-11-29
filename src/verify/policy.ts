/**
 * Module: sandbox / permissions.
 * Policies run before every non-read-only tool call. Start strict; loosen after real need.
 */
import type { Policy, PolicyDecision } from "../core/types.js";

/** Only allow tools in the list. Everything else is denied. */
export function allowList(names: string[]): Policy {
  return {
    check(name): PolicyDecision {
      return names.includes(name) ? { allow: true } : { allow: false, reason: `"${name}" is not on the allow list` };
    },
  };
}

/** Deny calls whose input matches a pattern (e.g. destructive SQL or shell commands). */
export function denyPatterns(rules: Array<{ tool?: string; pattern: RegExp; reason: string }>): Policy {
  return {
    check(name, input): PolicyDecision {
      const text = JSON.stringify(input ?? "");
      for (const r of rules) {
        if (r.tool && r.tool !== name) continue;
        if (r.pattern.test(text)) return { allow: false, reason: r.reason };
      }
      return { allow: true };
    },
  };
}

/** Ask a human before calls that match (needs an Approver on runAgent; denied otherwise). */
export function askFor(rules: Array<{ tool?: string; pattern?: RegExp; reason: string }>): Policy {
  return {
    check(name, input): PolicyDecision {
      const text = JSON.stringify(input ?? "");
      for (const r of rules) {
        if (r.tool && r.tool !== name) continue;
        if (r.pattern && !r.pattern.test(text)) continue;
        return { allow: "ask", reason: r.reason };
      }
      return { allow: true };
    },
  };
}

/** All policies must allow. The first deny wins; otherwise the first "ask" wins. */
export function combine(...policies: Policy[]): Policy {
  return {
    async check(name, input) {
      let ask: PolicyDecision | undefined;
      for (const p of policies) {
        const d = await p.check(name, input);
        if (d.allow === false) return d;
        if (d.allow === "ask" && !ask) ask = d;
      }
      return ask ?? { allow: true };
    },
  };
}

/** Common destructive patterns. Extend per domain. */
export const DESTRUCTIVE = [
  { pattern: /\b(drop|truncate|delete\s+from|alter\s+table|update\s+\w+\s+set)\b/i, reason: "Destructive SQL is blocked" },
  { pattern: /rm\s+-rf|git\s+push\s+(-f|--force)|mkfs|shutdown/i, reason: "Destructive shell command is blocked" },
];
