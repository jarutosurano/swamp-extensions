// Pass rate of @jayr/woo-checkout-watch: per store and runner, how often its payment options were all offered over the
// last N days (default 30), from the small `daily-*` records `check` keeps. Reads only those records: no store is
// contacted. "Not measured" (the monitor was blocked, the answer came from a cache, or the store is set up wrong) is
// counted apart and never as a pass.
//
// It is not run by default: add it to a definition's `reports.require` (see the README) when you want the numbers.

/** Days the pass rate covers. */
export const WINDOW_DAYS = 30;

type Day = {
  date: string;
  runs: number;
  available: number;
  notAvailable: number;
  notMeasured: number;
};
type Daily = { key: string; label: string | null; runner: string; days: Day[] };
type DataItem = { name: string };
type Context = {
  modelType: string;
  modelId: string;
  dataRepository: {
    findAllForModel(type: string, modelId: string): Promise<DataItem[]>;
    getContent(
      type: string,
      modelId: string,
      name: string,
      version?: number,
    ): Promise<Uint8Array | null>;
  };
};

/** One store's pass-rate row. */
export type Row = {
  key: string;
  label: string | null;
  runner: string;
  checks: number;
  measured: number;
  available: number;
  notAvailable: number;
  notMeasured: number;
  availablePct: number | null;
};

/** Sums one store's days inside the window (dates are UTC YYYY-MM-DD; `today` too). */
export function summarise(
  d: Daily,
  today: string,
  windowDays = WINDOW_DAYS,
): Row {
  const from = new Date(`${today}T00:00:00Z`).getTime() -
    (windowDays - 1) * 86_400_000;
  const to = new Date(`${today}T00:00:00Z`).getTime(); // a day dated in the future (a wrong clock) never counts
  const inWin = d.days.filter((x) => {
    const t = new Date(`${x.date}T00:00:00Z`).getTime();
    return t >= from && t <= to;
  });
  const sum = (k: keyof Omit<Day, "date">) =>
    inWin.reduce((n, x) => n + x[k], 0);
  const available = sum("available"),
    notAvailable = sum("notAvailable"),
    notMeasured = sum("notMeasured");
  const measured = available + notAvailable;
  return {
    key: d.key,
    label: d.label,
    runner: d.runner,
    checks: sum("runs"),
    measured,
    available,
    notAvailable,
    notMeasured,
    availablePct: measured
      ? Math.round((available / measured) * 1000) / 10
      : null,
  };
}

/** Most days one record may hold (the model keeps 35); a longer list is not one of its records. */
export const MAX_DAYS = 400;

const COUNT = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const TEXT = (v: unknown, max = 200): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;

/** A YYYY-MM-DD date that exists: Date.parse rolls "2026-02-31" over to March, so read it back and compare. */
const realDate = (s: string) => {
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
};

/**
 * A daily record as the model writes it, or null when any part is not: text key and runner, a text or missing label,
 * at most MAX_DAYS days, each with a YYYY-MM-DD date and whole, non-negative counts. A malformed record is skipped as a
 * whole rather than half counted.
 */
export function parseDaily(v: unknown): Daily | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const label = r.label ?? null;
  if (!TEXT(r.key) || !TEXT(r.runner) || !(label === null || TEXT(label))) {
    return null;
  }
  if (!Array.isArray(r.days) || r.days.length > MAX_DAYS) return null;
  const days: Day[] = [];
  for (const x of r.days) {
    if (x === null || typeof x !== "object") return null;
    const y = x as Record<string, unknown>;
    if (
      typeof y.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(y.date) ||
      !realDate(y.date) ||
      !COUNT(y.runs) || !COUNT(y.available) || !COUNT(y.notAvailable) ||
      !COUNT(y.notMeasured)
    ) return null;
    days.push({
      date: y.date,
      runs: y.runs,
      available: y.available,
      notAvailable: y.notAvailable,
      notMeasured: y.notMeasured,
    });
  }
  return { key: r.key, label, runner: r.runner, days };
}

const cell = (t: string) => t.replace(/[|\n\r]/g, " ").slice(0, 60);

/** The pass-rate table as markdown. */
export function toMarkdown(rows: Row[], windowDays = WINDOW_DAYS): string {
  if (!rows.length) {
    return `# Payment options available\n\nNo checks recorded yet.\n`;
  }
  const lines = rows.map((r) =>
    `| ${cell(r.label ?? r.key)} | ${cell(r.runner)} | ${
      r.availablePct === null ? "not measured" : `${r.availablePct}%`
    } | ${r.measured} | ${r.notAvailable} | ${r.notMeasured} |`
  );
  return [
    `# Payment options available (last ${windowDays} days)`,
    "",
    "Share of measured checks in which every expected payment option was offered. This shows that the options were offered, not that payments went through.",
    "",
    "| Store | Runner | Available | Measured checks | Not available | Not measured |",
    "| --- | --- | --- | --- | --- | --- |",
    ...lines,
    "",
  ].join("\n");
}

/** The swamp report @jayr/woo-checkout-pass-rate (model scope). */
export const report = {
  name: "@jayr/woo-checkout-pass-rate",
  description:
    "Payment options available: per store, the share of measured checks in the last 30 days in which every expected gateway was offered",
  scope: "model",
  labels: ["checkout", "pass-rate"],
  execute: async (context: Context) => {
    const items = await context.dataRepository.findAllForModel(
      context.modelType,
      context.modelId,
    );
    const today = new Date().toISOString().slice(0, 10);
    const rows: Row[] = [];
    const names = [
      ...new Set(
        items.map((x) => x.name).filter((n) => n.startsWith("daily-")),
      ),
    ]; // one row per store, whatever the versions
    for (const name of names) {
      const it = { name };
      const raw = await context.dataRepository.getContent(
        context.modelType,
        context.modelId,
        it.name,
      );
      if (!raw) continue;
      try {
        const d = parseDaily(JSON.parse(new TextDecoder().decode(raw)));
        if (!d) continue; // not a daily record this model wrote
        const row = summarise(d, today);
        if (row.checks > 0) rows.push(row); // a removed store or an old runner name drops out after the window
      } catch { /* not a daily record */ }
    }
    rows.sort((a, b) =>
      (a.availablePct ?? -1) - (b.availablePct ?? -1) ||
      a.key.localeCompare(b.key)
    );
    return {
      markdown: toMarkdown(rows),
      json: { windowDays: WINDOW_DAYS, stores: rows },
    };
  },
};
