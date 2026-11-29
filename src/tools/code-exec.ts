/**
 * Code execution in a sandbox (Trivedy: "the default general-purpose tool").
 * Lets the agent analyze data on the fly instead of needing a pre-built tool per question.
 *
 * Sandboxes:
 * - DockerSandbox: isolated container, no network, CPU/memory limits, read-only data mount. Use this.
 * - LocalProcessSandbox: NO isolation. Only for trusted local development and tests.
 * - Bring your own (E2B, Modal, Daytona, Firecracker...) by implementing Sandbox.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Tool } from "../core/types.js";
import { defineTool } from "./registry.js";

export type Language = "python" | "javascript";

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface Sandbox {
  readonly name: string;
  run(code: string, language: Language, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
}

const FILE = { python: "main.py", javascript: "main.mjs" } as const;

function exec(cmd: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = 200_000;
    child.stdout.on("data", (d) => (stdout = (stdout + d).slice(0, cap)));
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(0, cap)));
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      resolve({ stdout, stderr, exitCode, timedOut });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: String(err), exitCode: null, timedOut });
    });
  });
}

export class DockerSandbox implements Sandbox {
  readonly name = "docker";
  constructor(
    private opts: {
      image?: Partial<Record<Language, string>>;
      /** Host folder mounted read-only at /data (e.g. exported parquet/CSV files). */
      dataDir?: string;
      memory?: string;
      cpus?: string;
    } = {},
  ) {}

  async run(code: string, language: Language, { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }) {
    const dir = mkdtempSync(join(tmpdir(), "harness-exec-"));
    writeFileSync(join(dir, FILE[language]), code);
    const image = this.opts.image?.[language] ?? (language === "python" ? "python:3.12-slim" : "node:22-slim");
    const args = [
      "run", "--rm", "--network", "none",
      "--memory", this.opts.memory ?? "512m", "--cpus", this.opts.cpus ?? "1",
      "--pids-limit", "128", "--read-only", "--tmpfs", "/tmp",
      "-v", `${dir}:/code:ro`,
      ...(this.opts.dataDir ? ["-v", `${this.opts.dataDir}:/data:ro`] : []),
      "-w", "/tmp", image,
      language === "python" ? "python" : "node", `/code/${FILE[language]}`,
    ];
    try {
      return await exec("docker", args, timeoutMs, signal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** WARNING: runs code directly on this machine. Trusted local development and tests only. */
export class LocalProcessSandbox implements Sandbox {
  readonly name = "local-process (UNSAFE)";
  async run(code: string, language: Language, { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }) {
    const dir = mkdtempSync(join(tmpdir(), "harness-exec-"));
    const file = join(dir, FILE[language]);
    writeFileSync(file, code);
    try {
      return await exec(language === "python" ? "python3" : process.execPath, [file], timeoutMs, signal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export function codeExecTool(opts: {
  sandbox: Sandbox;
  languages?: Language[];
  timeoutMs?: number;
  /** Describe what is available in the sandbox (files under /data, installed packages). */
  environmentNote?: string;
}): Tool {
  const languages = opts.languages ?? ["python"];
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return defineTool({
    name: "run_code",
    description:
      `Run a short ${languages.join(" or ")} program in a sandbox and get stdout/stderr. ` +
      `Use it to compute numbers from data; print the results you need. No network. ` +
      (opts.environmentNote ?? ""),
    input: z.object({
      language: z.enum(languages as [Language, ...Language[]]),
      code: z.string().min(1).describe("The full program. Print results to stdout."),
    }),
    // Isolation is the sandbox's job, so this tool is treated as read-only for policy purposes.
    readOnly: true,
    timeoutMs: timeoutMs + 5_000,
    async run({ language, code }, ctx) {
      const r = await opts.sandbox.run(code, language, { timeoutMs, signal: ctx.signal });
      if (r.timedOut) return { isError: true, output: `Timed out after ${timeoutMs}ms. Process less data or simplify the code.` };
      const out = [r.stdout && `stdout:\n${r.stdout}`, r.stderr && `stderr:\n${r.stderr}`].filter(Boolean).join("\n");
      if (r.exitCode !== 0) return { isError: true, output: `Exit code ${r.exitCode}.\n${out}\nRead the error, fix the code, and run it again.` };
      return out || "(no output — print the values you need)";
    },
  });
}
