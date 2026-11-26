import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { report, summarise, toMarkdown } from "./woo_checkout_pass_rate.ts";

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

Deno.test("rt: the report has a registry name; empty rows (removed stores) drop out", async () => {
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

Deno.test("r3: several stored versions of one daily record count once", async () => {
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

Deno.test("codex: a day dated in the future never counts", () => {
  const r = summarise(
    d([["2026-12-01", 2, 0, 0], ["2099-01-01", 0, 50, 0]]),
    "2026-12-01",
  );
  assertEquals([r.checks, r.availablePct], [2, 100]);
});
