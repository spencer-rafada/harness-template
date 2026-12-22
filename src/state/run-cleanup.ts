/**
 * Module: state.
 * Deletes old run folders. The HTTP server starts it when HARNESS_KEEP_RUNS_DAYS is set.
 *
 * Only a real directory named like a run id, directly inside the runs folder, is ever deleted.
 * Its age is the date of the newest file in it: writing to a file doesn't change its folder's date.
 * On disk, a run going in another process looks the same as one that crashed. Both go by age.
 */
import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RUN_ID } from "./run-store.js";

const DAY_MS = 86_400_000;

export interface RunCleanupOptions {
  runsDir: string;
  /** Folders last written more than this many days ago are deleted. */
  days: number;
  /** The runs of this process that haven't ended. Read again before each delete. */
  going: () => Array<{ runId: string; startedAt: string }>;
  /** Clock (tests). */
  now?: () => Date;
  /** Deletes one folder (tests). */
  remove?: (path: string) => void;
}

/** Checks now and every 24 hours. Without `days` it does nothing. Returns a stop function. */
export function startRunCleanup(opts: Omit<RunCleanupOptions, "days"> & { days: number | undefined }): () => void {
  const { days } = opts;
  if (days === undefined) return () => {};
  const check = () => void deleteOldRuns({ ...opts, days });
  check();
  const timer = setInterval(check, DAY_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** One check of the runs folder. Never rejects: a failure is logged, without paths, and the next check tries again. */
export async function deleteOldRuns(opts: RunCleanupOptions): Promise<void> {
  let root: string;
  let names: string[];
  try {
    root = realpathSync(opts.runsDir);
    names = readdirSync(root).filter((name) => RUN_ID.test(name));
  } catch (err) {
    // No run has made the folder yet.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("[run-cleanup] could not read the runs folder");
    return;
  }
  for (const runId of names) {
    try {
      deleteIfOld(root, runId, opts);
    } catch {
      // The error's message has the path in it.
      console.error(`[run-cleanup] could not delete the folder of run ${runId}`);
    }
    // Lets requests through between folders.
    await nextTurn();
  }
}

/** Keep this synchronous: then no run in this process can start or write between the checks and the delete. */
function deleteIfOld(root: string, runId: string, { days, going, now, remove = removeFolder }: RunCleanupOptions): void {
  const path = join(root, runId);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  if (dirname(realpathSync(path)) !== root) return;
  const written = lastWritten(path);
  const age = (now?.() ?? new Date()).getTime() - written;
  if (!(age > days * DAY_MS)) return;
  // A sub-agent's folder isn't in `going`, but it is always written after its parent started.
  if (going().some((run) => run.runId === runId || written >= Date.parse(run.startedAt))) return;
  remove(path);
}

/** Removes links inside the folder, not what they point to. */
function removeFolder(path: string): void {
  rmSync(path, { recursive: true });
}

/** The newest file's date, at any depth. With no file, the newest folder's date. Doesn't follow links. */
function lastWritten(dir: string): number {
  let file = -Infinity;
  let folder = -Infinity;
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) {
      file = Math.max(file, stat.mtimeMs);
      return;
    }
    folder = Math.max(folder, stat.mtimeMs);
    for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(dir);
  return file === -Infinity ? folder : file;
}
