/**
 * Module: state. A question budget across runs, per key (for example a team) and week.
 *   <runsDir>/budgets/<sha256 of the key>.json   {"<Monday's date>": <questions counted>}
 *
 * The week starts Monday 00:00 in the caller's time zone. Counts are on disk. Places held by
 * running questions are in this process's memory, so one server process must own the folder.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

export const WeeklyBudget = z.object({
  key: z.string().min(1, "key must not be empty").max(200),
  cap: z.number().int("cap must be a whole number").min(0, "cap must be 0 or more"),
  timeZone: z.string().refine(isTimeZone, "timeZone must be an IANA name like America/New_York"),
});
export type WeeklyBudget = z.infer<typeof WeeklyBudget>;

export interface WeeklyCount {
  /** Questions counted this week. Running questions are not in it. */
  used: number;
  left: number;
  cap: number;
  /** The Monday the week starts on, as YYYY-MM-DD. */
  week: string;
}

export type Admission =
  /** `settle` must be called once, when the run ends. It gives the place back and returns the new count. */
  | { ok: true; settle(counted: boolean): WeeklyCount }
  /** used_up: nothing left this week. in_progress: running questions hold what is left. */
  | { ok: false; reason: "used_up" | "in_progress"; count: WeeklyCount };

const Counts = z.record(z.string(), z.number().int().min(0));

export class WeeklyBudgetStore {
  private readonly dir: string;
  private readonly held = new Map<string, number>();

  constructor(runsDir = ".runs") {
    this.dir = resolve(runsDir, "budgets");
  }

  /** Synchronous on purpose: nothing can run between the check and the hold. */
  admit(b: WeeklyBudget, now: Date): Admission {
    const week = weekOf(now, b.timeZone);
    const count = this.count(b, week);
    const place = `${week} ${b.key}`;
    const held = this.held.get(place) ?? 0;
    // Written so a NaN cap refuses instead of admitting everything.
    if (!(count.left > 0)) return { ok: false, reason: "used_up", count };
    if (held >= count.left) return { ok: false, reason: "in_progress", count };
    this.held.set(place, held + 1);
    return {
      ok: true,
      settle: (counted) => {
        // If the save throws, the place stays held, so the cap still applies.
        if (counted) this.add(b.key, week);
        const rest = this.held.get(place)! - 1;
        if (rest) this.held.set(place, rest);
        else this.held.delete(place);
        return this.count(b, week);
      },
    };
  }

  read(b: WeeklyBudget, now: Date): WeeklyCount {
    return this.count(b, weekOf(now, b.timeZone));
  }

  private count(b: WeeklyBudget, week: string): WeeklyCount {
    const used = this.load(b.key)[week] ?? 0;
    return { used, left: Math.max(0, b.cap - used), cap: b.cap, week };
  }

  private load(key: string): Record<string, number> {
    const name = fileName(key);
    try {
      return Counts.parse(JSON.parse(readFileSync(join(this.dir, name), "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      // Reading a damaged file as 0 would lift the cap.
      throw new Error(`The weekly count in budgets/${name} can't be read. Restore that file, or delete it to count from 0.`, { cause: err });
    }
  }

  private add(key: string, week: string) {
    const counts = this.load(key);
    counts[week] = (counts[week] ?? 0) + 1;
    const file = join(this.dir, fileName(key));
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(counts));
    renameSync(`${file}.tmp`, file);
  }
}

/** The date of the Monday that starts the week `now` falls in, in that time zone. */
export function weekOf(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(now);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const date = new Date(Date.UTC(part("year"), part("month") - 1, part("day")));
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The key is caller input, so only its hash reaches the file system. */
function fileName(key: string): string {
  return `${createHash("sha256").update(key).digest("hex")}.json`;
}
