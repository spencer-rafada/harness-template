/**
 * Start the HTTP API:  npm run serve:http
 *   HARNESS_API_KEYS=key1,key2   required in production
 *   PORT=8787
 */
import { serve } from "@hono/node-server";
import { createManagerFromEnv } from "../core/setup.js";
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
  maxConcurrentRunsPerKey: Number(process.env.HARNESS_MAX_CONCURRENT_RUNS ?? 3),
  maxRequestsPerMinutePerKey: Number(process.env.HARNESS_MAX_REQUESTS_PER_MINUTE ?? 60),
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port });
console.log(`[http] listening on http://localhost:${port}  agents: ${manager.listAgents().map((a) => a.name).join(", ")}`);
