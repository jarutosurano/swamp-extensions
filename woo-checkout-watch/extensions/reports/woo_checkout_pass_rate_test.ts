import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import {
  parseDaily,
  report,
  summarise,
  toMarkdown,
} from "./woo_checkout_pass_rate.ts";
import { DAILY_KEEP, GlobalArgsSchema } from "../models/woo_checkout_watch.ts";

const d = (days: [string, number, number, number][]) => ({
  key: "shop-1",
  label: "Shop | One",
  runner: "default",
  days: days.map(([date, a, n, m]) => ({
    date,
    runs: a + n + m,
    available: a,
    notAvailable: n,
    notMeasured: m,
  })),
});

Deno.test("summarise: only the window, not-measured never counts as a pass", () => {
  const r = summarise(
    d([["2026-10-01", 9, 9, 9], ["2026-11-30", 8, 2, 5], [
      "2026-12-01",
      2,
      0,
      1,
    ]]),
    "2026-12-01",
  );
  assertEquals([
    r.checks,
    r.measured,
    r.available,
    r.notAvailable,
    r.notMeasured,
    r.availablePct,
  ], [18, 12, 10, 2, 6, 83.3]);
  assertEquals(
    summarise(d([["2026-12-01", 0, 0, 3]]), "2026-12-01").availablePct,
    null,
  );
});

Deno.test("markdown: honest wording, table cells cannot break out", () => {
  const md = toMarkdown([
    summarise(d([["2026-12-01", 3, 1, 0]]), "2026-12-01"),
  ]);
  assertStringIncludes(md, "not that payments went through");
  assertStringIncludes(md, "| Shop   One | default | 75% |");
  assertStringIncludes(toMarkdown([]), "No checks recorded yet");
});

Deno.test("report reads only daily-* records of its own model", async () => {
  const seen: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const out = await report.execute({
    modelType: "@jayr/woo-checkout-watch",
    modelId: "m1",
    dataRepository: {
      findAllForModel: () =>
        Promise.resolve([{ name: "result-shop-1" }, {
          name: "daily-shop-1-default",
        }, { name: "daily-bad" }]),
      getContent: (_t: string, _m: string, name: string) => {
        seen.push(name);
        if (name === "daily-bad") {
          return Promise.resolve(new TextEncoder().encode("{oops"));
        }
        return Promise.resolve(
          new TextEncoder().encode(JSON.stringify(d([[today, 4, 0, 0]]))),
        );
      },
    },
  });
  assertEquals(seen, ["daily-shop-1-default", "daily-bad"]);
  assertEquals(
    (out.json.stores as { availablePct: number }[])[0].availablePct,
    100,
  );
  assert(out.markdown.includes("100%"));
});

Deno.test("the report has a registry name; empty rows (removed stores) drop out", async () => {
  assertEquals([report.name, report.scope], [
    "@jayr/woo-checkout-pass-rate",
    "model",
  ]);
  const out = await report.execute({
    modelType: "t",
    modelId: "m",
    dataRepository: {
      findAllForModel: () => Promise.resolve([{ name: "daily-old-default" }]),
      getContent: () =>
        Promise.resolve(
          new TextEncoder().encode(
            JSON.stringify(d([["2020-01-01", 5, 0, 0]])),
          ),
        ),
    },
  });
  assertEquals((out.json.stores as unknown[]).length, 0);
});

Deno.test("several stored versions of one daily record count once", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const out = await report.execute({
    modelType: "t",
    modelId: "m",
    dataRepository: {
      findAllForModel: () =>
        Promise.resolve([{ name: "daily-a--x" }, { name: "daily-a--x" }, {
          name: "daily-a--x",
        }]),
      getContent: () =>
        Promise.resolve(
          new TextEncoder().encode(JSON.stringify(d([[today, 2, 0, 0]]))),
        ),
    },
  });
  assertEquals((out.json.stores as unknown[]).length, 1);
});

Deno.test("a day dated in the future never counts", () => {
  const r = summarise(
    d([["2026-12-01", 2, 0, 0], ["2099-01-01", 0, 50, 0]]),
    "2026-12-01",
  );
  assertEquals([r.checks, r.availablePct], [2, 100]);
});

// ---------- malformed daily records ----------

/** Runs the report over named records given as plain values (stored as JSON). */
function runOver(records: Record<string, unknown>) {
  return report.execute({
    modelType: "@jayr/woo-checkout-watch",
    modelId: "m1",
    dataRepository: {
      findAllForModel: () =>
        Promise.resolve(Object.keys(records).map((name) => ({ name }))),
      getContent: (_t: string, _m: string, name: string) =>
        Promise.resolve(
          new TextEncoder().encode(JSON.stringify(records[name])),
        ),
    },
  });
}

Deno.test("a malformed daily record is skipped and never stops the report", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const good = d([[today, 3, 1, 0]]);
  const out = await runOver({
    "daily-good--default": good,
    "daily-runner-number--x": { ...good, key: "r", runner: 7 },
    "daily-label-number--x": { ...good, key: "l", label: 5 },
    "daily-count-text--x": {
      ...good,
      key: "c",
      days: [{ ...good.days[0], available: "3" }],
    },
    "daily-count-negative--x": {
      ...good,
      key: "n",
      days: [{ ...good.days[0], notAvailable: -1 }],
    },
    "daily-count-fraction--x": {
      ...good,
      key: "f",
      days: [{ ...good.days[0], runs: 1.5 }],
    },
    "daily-bad-date--x": {
      ...good,
      key: "t",
      days: [{ ...good.days[0], date: "tomorrow" }],
    },
    "daily-day-null--x": { ...good, key: "z", days: [null] },
    "daily-not-object--x": "just text",
  });
  assertEquals(
    (out.json.stores as { key: string }[]).map((r) => r.key),
    ["shop-1"],
  );
  assertStringIncludes(out.markdown, "75%");
});

Deno.test("a daily record without a label still counts, under its key", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const { label: _drop, ...noLabel } = d([[today, 2, 0, 0]]);
  const out = await runOver({ "daily-shop-1--default": noLabel });
  const rows = out.json.stores as { key: string; label: string | null }[];
  assertEquals(rows.map((r) => [r.key, r.label]), [["shop-1", null]]);
});

Deno.test("the report accepts the largest record the model can write", async () => {
  const key = "k".repeat(40), runner = "r".repeat(40), label = "L".repeat(60);
  // the model's own limits: if the schema ever allows more, this parse fails and the test must follow
  GlobalArgsSchema.parse({
    runner,
    stores: [{
      key,
      label,
      url: "https://shop.example.com",
      expectedGateways: ["stripe"],
    }],
  });
  const today = new Date();
  const days = Array.from({ length: DAILY_KEEP }, (_, i) => ({
    date: new Date(today.getTime() - (DAILY_KEEP - 1 - i) * 86_400_000)
      .toISOString().slice(0, 10),
    runs: 1,
    available: 1,
    notAvailable: 0,
    notMeasured: 0,
  }));
  const out = await runOver({
    [`daily-${key}--${runner}`]: { key, label, runner, days },
  });
  const rows = out.json.stores as { key: string; checks: number }[];
  assertEquals(rows.map((r) => r.key), [key]);
});

Deno.test("a daily record with a date that does not exist is not a daily record", () => {
  const good = d([["2026-02-28", 1, 0, 0]]);
  assert(parseDaily(good));
  for (const date of ["2026-02-31", "2026-04-31", "2026-13-01", "2026-1-01"]) {
    assertEquals(
      parseDaily({ ...good, days: [{ ...good.days[0], date }] }),
      null,
      date,
    );
  }
});
