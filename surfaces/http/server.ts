/**
 * Start the HTTP API:  npm run serve:http
 *   HARNESS_API_KEYS=key1,key2   required in production
 *   PORT=8787
 */
import { serve } from "@hono/node-server";
import { startRunCleanup } from "../../src/state/run-cleanup.js";
import { createManagerFromEnv, httpLimitsFromEnv, keepRunsDaysFromEnv } from "../core/setup.js";
import { createHttpApp } from "./app.js";

const manager = await createManagerFromEnv();
const apiKeys = (process.env.HARNESS_API_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const production = process.env.NODE_ENV === "production";
if (!apiKeys.length && production) {
  console.error("Set HARNESS_API_KEYS before running in production.");
  process.exit(1);
}
if (!apiKeys.length) console.warn("[http] No HARNESS_API_KEYS set: auth is OFF (development only).");

const app = createHttpApp(manager, {
  apiKeys,
  allowNoAuth: !production,
  ...httpLimitsFromEnv(),
});

const port = Number(process.env.PORT ?? 8787);
const days = keepRunsDaysFromEnv();
// Starts once the port is bound: a second server on the same port knows no runs, and must fail before it deletes one.
serve({ fetch: app.fetch, port }, () => startRunCleanup({ runsDir: manager.runsDir, days, going: () => manager.going() }));
console.log(`[http] listening on http://localhost:${port}  agents: ${manager.listAgents().map((a) => a.name).join(", ")}`);
