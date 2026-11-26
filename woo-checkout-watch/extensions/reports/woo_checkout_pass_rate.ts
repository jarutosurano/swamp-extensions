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
        const d = JSON.parse(new TextDecoder().decode(raw)) as Daily;
        if (!Array.isArray(d.days) || typeof d.key !== "string") continue;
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
