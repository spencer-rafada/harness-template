/**
 * Module: sandbox — human approval for risky actions.
 * A policy returns { allow: "ask" }; the loop pauses and asks the Approver.
 * Plug in any surface: terminal prompt, Slack button, web modal.
 */
import { createInterface } from "node:readline/promises";
import type { Approver } from "../core/types.js";

/** Asks in the terminal. Use for local runs. */
export function cliApprover(): Approver {
  return {
    async approve(req) {
      if (!process.stdin.isTTY) return { approved: false, note: "No terminal to ask for approval" };
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await rl.question(
          `\n[approval] ${req.toolName} wants to run (${req.reason}):\n${JSON.stringify(req.input, null, 2)}\nAllow? [y/N] `,
        );
        return { approved: /^y(es)?$/i.test(answer.trim()) };
      } finally {
        rl.close();
      }
    },
  };
}

/** Fixed answer. Useful in tests and evals. */
export function staticApprover(approved: boolean, note?: string): Approver {
  return { approve: async () => ({ approved, note }) };
}
