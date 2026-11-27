import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1.0.13";
import {
  checkStore,
  type Deps,
  errorCode,
  type GlobalArgs,
  GlobalArgsSchema,
  grade,
  isIpLiteral,
  isPrivateAddress,
  measure,
  model,
  pool,
  readCapped,
  realDeps,
  resolveBoth,
  rollUp,
  runCheck,
  USER_AGENT,
  VERSION,
} from "./woo_checkout_watch.ts";

// example data only
const G = GlobalArgsSchema.parse({
  stores: [{
    key: "shop-1",
    label: "Shop One",
    url: "https://shop.example.com",
    expectedGateways: ["stripe", "ppcp-gateway"],
    optionalGateways: ["afterpay"],
  }],
  retryDelayMs: 0,
});
const S = G.stores[0];
const NOW = new Date("2026-12-01T15:00:00Z");
const PUBLIC_IP = "203.0.113.10";

type Call = { url: string; init: RequestInit };
function deps(
  answers: ((url: string) => Response | Promise<Response>)[],
  opts: { ips?: string[]; resolveFails?: boolean } = {},
) {
  const calls: Call[] = [];
  const slept: number[] = [];
  let i = 0;
  const d: Deps = {
    fetch: (url, init) => {
      calls.push({ url, init });
      const a = answers[Math.min(i++, answers.length - 1)];
      return Promise.resolve(a(url));
    },
    resolve:
      () => (opts.resolveFails
        ? Promise.reject(new Error("no such host"))
        : Promise.resolve(opts.ips ?? [PUBLIC_IP])),
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    now: () => NOW,
  };
  return { d, calls, slept };
}
const json =
  (body: unknown, status = 200, headers: Record<string, string> = {}) => () =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        "cart-token": "SECRET-CART-TOKEN",
        "set-cookie": "wp_woo=SECRET",
        ...headers,
      },
    });
const cart = (pm: unknown) =>
  json({ items: [], needs_payment: false, payment_methods: pm });

Deno.test("pass: every expected gateway offered; one GET to the cart, nothing else sent", async () => {
  const { d, calls } = deps([cart(["stripe", "ppcp-gateway", "afterpay"])]);
  const r = await checkStore(G, S, d);
  assertEquals([r.status, r.found, r.missing, r.extra, r.attempts, r.error], [
    "pass",
    ["afterpay", "ppcp-gateway", "stripe"],
    [],
    [],
    1,
    null,
  ]);
  assertEquals(calls.length, 1);
  assertEquals(
    calls[0].url,
    "https://shop.example.com/wp-json/wc/store/v1/cart",
  );
  assertEquals(calls[0].init.method, "GET");
  assertEquals(calls[0].init.redirect, "manual");
  assertEquals(calls[0].init.body, undefined);
  const h = calls[0].init.headers as Record<string, string>;
  assertEquals(Object.keys(h).sort(), ["accept", "user-agent"]); // no cache-busting: the store's CDN still shields its PHP
  assertEquals(h["user-agent"], USER_AGENT);
});

Deno.test("never touches checkout, add-item or any other route", async () => {
  const { d, calls } = deps([
    () => new Response("", { status: 404 }),
    cart(["stripe", "ppcp-gateway"]),
  ]);
  await checkStore(G, S, d);
  for (const c of calls) {
    assert(!/checkout|add-item|update-customer|items/.test(c.url), c.url);
  }
});

Deno.test("statuses: missing, optional missing, extra, precedence", () => {
  const p = (found: string[], status: "pass" | "cached" = "pass") => ({
    status,
    found,
    httpStatus: 200,
    error: null,
  });
  assertEquals(grade(S, p(["stripe"])).status, "gateway-missing");
  assertEquals(grade(S, p(["stripe"])).missing, ["ppcp-gateway"]);
  assertEquals(
    grade(S, p(["stripe", "ppcp-gateway"])).status,
    "optional-missing",
  );
  assertEquals(
    grade(S, p(["stripe", "ppcp-gateway", "afterpay", "cod"])).status,
    "extra-gateway",
  );
  assertEquals(
    grade(S, p(["stripe", "ppcp-gateway", "afterpay", "cod"])).extra,
    ["cod"],
  );
  assertEquals(
    grade(S, p(["stripe", "ppcp-gateway", "afterpay"], "cached")).status,
    "cached",
  );
  assertEquals(grade(S, p(["stripe"], "cached")).status, "cached"); // an old answer proves nothing either way…
  assertEquals(grade(S, p(["stripe"], "cached")).missing, ["ppcp-gateway"]); // …but the lists are kept
});

Deno.test("blocked, broken, cached, challenge page", async () => {
  for (
    const [ans, want] of [
      [() => new Response("no", { status: 403 }), "blocked"],
      [() => new Response("slow", { status: 429 }), "blocked"],
      [() => new Response("oops", { status: 502 }), "api-broken"],
      [() =>
        new Response("<html>Just a moment...</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }), "blocked"],
      [() =>
        new Response("not json", {
          status: 200,
          headers: { "content-type": "application/json" },
        }), "api-broken"],
      [json({ items: [] }), "api-broken"],
      [
        json({ payment_methods: ["stripe", "ppcp-gateway", "afterpay"] }, 200, {
          "cf-cache-status": "HIT",
        }),
        "cached",
      ],
      [
        json({ payment_methods: ["stripe"] }, 200, {
          "x-cache": "HIT from cloudfront",
        }),
        "cached",
      ],
    ] as [() => Response, string][]
  ) {
    const { d } = deps([ans]);
    assertEquals((await checkStore(G, S, d)).status, want);
  }
});

Deno.test("plain permalinks: a 404 on /wp-json/ retries ?rest_route= once", async () => {
  const { d, calls } = deps([
    () => new Response("", { status: 404 }),
    cart(["stripe", "ppcp-gateway", "afterpay"]),
  ]);
  const r = await checkStore(G, S, d);
  assertEquals(r.status, "pass");
  assertEquals(
    calls[1].url,
    "https://shop.example.com/?rest_route=/wc/store/v1/cart",
  );
  const { d: d2 } = deps([() => new Response("", { status: 404 })]);
  assertEquals((await checkStore(G, S, d2)).error, "store-api-not-found");
});

Deno.test("redirects are never followed and their Location is not kept", async () => {
  for (
    const [loc, code] of [[
      "https://shop.example.com/cart/",
      "redirect-same-origin",
    ], ["https://evil.example.net/x?token=1", "redirect-other-host"]]
  ) {
    const { d, calls } = deps([
      () => new Response(null, { status: 302, headers: { location: loc } }),
    ]);
    const r = await checkStore(G, S, d);
    assertEquals([r.status, r.error, calls.length], ["setup", code, 1]);
    assert(!JSON.stringify(r).includes("evil"));
  }
});

Deno.test("addresses: IP literals refused by config; names resolving to private addresses refused at run time", async () => {
  for (
    const url of [
      "https://203.0.113.10",
      "https://[::1]",
      "http://shop.example.com",
      "https://shop.example.com:8443",
      "https://u:p@shop.example.com",
      "https://localhost",
      "https://shop.example.com/?a=1",
    ]
  ) {
    assert(
      !GlobalArgsSchema.safeParse({ stores: [{ ...S, url }] }).success,
      url,
    );
  }
  for (
    const ip of [
      "10.1.2.3",
      "127.0.0.1",
      "169.254.169.254",
      "172.20.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:10.0.0.1",
    ]
  ) {
    assert(isPrivateAddress(ip), ip);
  }
  for (const ip of ["203.0.113.10", "8.8.8.8", "2606:4700::1111"]) {
    assert(!isPrivateAddress(ip), ip);
  }
  const { d, calls } = deps([cart(["stripe"])], {
    ips: [PUBLIC_IP, "10.0.0.5"],
  });
  const r = await checkStore(G, S, d);
  assertEquals([r.status, r.error, calls.length], [
    "setup",
    "private-address",
    0,
  ]);
  const { d: d2 } = deps([cart([])], { resolveFails: true });
  assertEquals((await checkStore(G, S, d2)).error, "dns");
  assert(
    isIpLiteral("203.0.113.10") && isIpLiteral("[::1]") &&
      !isIpLiteral("shop.example.com"),
  );
});

Deno.test("fetch errors become fixed codes; the URL never reaches the result", async () => {
  const boom = new TypeError(
    "error sending request for url (https://shop.example.com/wp-json/wc/store/v1/cart?secret=1): connection refused",
  );
  const { d } = deps([() => Promise.reject(boom)]);
  const r = await checkStore(G, S, d);
  assertEquals([r.status, r.error], ["unreachable", "connection"]);
  assert(!JSON.stringify(r).includes("shop.example.com"));
  assertEquals(
    errorCode(Object.assign(new Error("x"), { name: "TimeoutError" })),
    "timeout",
  );
  assertEquals(errorCode(new Error("invalid peer certificate")), "tls");
});

Deno.test("the body is read up to 1 MB only", async () => {
  const big = new Response("x".repeat(1_000_001));
  assertEquals(await readCapped(big), null);
  const { d } = deps([
    () =>
      new Response("[" + "1,".repeat(600_000) + "1]", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  ]);
  const r = await checkStore(G, S, d);
  assertEquals([r.status, r.error], ["api-broken", "too-large"]);
});

Deno.test("retry: a non-pass store is checked once more after the delay; a pass is not retried", async () => {
  const g = GlobalArgsSchema.parse({ stores: [S], retryDelayMs: 90_000 });
  const a = deps([
    cart(["stripe"]),
    cart(["stripe", "ppcp-gateway", "afterpay"]),
  ]);
  const r = await checkStore(g, S, a.d);
  assertEquals([r.status, r.attempts, a.slept], ["pass", 2, [90_000]]);
  const b = deps([cart(["stripe", "ppcp-gateway", "afterpay"])]);
  assertEquals((await checkStore(g, S, b.d)).attempts, 1);
});

Deno.test("stored data is an allowlist: no URL, body, cookie or Cart-Token", async () => {
  const { d } = deps([cart(["stripe", "ppcp-gateway", "afterpay"])]);
  const writes: Record<string, unknown>[] = [];
  const logs: string[] = [];
  await runCheck({
    globalArgs: G,
    logger: { info: (m, p) => logs.push(`${m} ${JSON.stringify(p)}`) },
    readResource: () => Promise.resolve(null),
    writeResource: (_s, _n, data) => {
      writes.push(data);
      return Promise.resolve({ name: _n });
    },
  }, d);
  const out = JSON.stringify(writes) + logs.join("\n");
  for (
    const bad of ["SECRET", "shop.example.com", "cart-token", "wp_woo", "items"]
  ) assert(!out.includes(bad), bad);
  assertEquals(Object.keys(writes[0]).sort(), [
    "attempts",
    "checkedAt",
    "error",
    "extra",
    "found",
    "httpStatus",
    "key",
    "label",
    "missing",
    "missingOptional",
    "ms",
    "runner",
    "status",
  ]);
});

Deno.test("daily roll-up: per UTC day, measured vs not, at most 35 days", () => {
  const r = (status: "pass" | "gateway-missing" | "blocked", at: string) => ({
    key: "shop-1",
    label: null,
    runner: "default",
    status,
    found: [],
    missing: [],
    missingOptional: [],
    extra: [],
    httpStatus: 200,
    ms: 1,
    attempts: 1,
    error: null,
    checkedAt: at,
  });
  let d = rollUp(null, r("pass", "2026-12-01T10:00:00Z"));
  d = rollUp(d, r("gateway-missing", "2026-12-01T11:00:00Z"));
  d = rollUp(d, r("blocked", "2026-12-01T12:00:00Z"));
  assertEquals(d.days, [{
    date: "2026-12-01",
    runs: 3,
    available: 1,
    notAvailable: 1,
    notMeasured: 1,
  }]);
  for (let i = 0; i < 40; i++) {
    d = rollUp(d, r("pass", new Date(Date.UTC(2026, 11, 2 + i)).toISOString()));
  }
  assertEquals(d.days.length, 35);
  assertEquals([
    measure("extra-gateway"),
    measure("unreachable"),
    measure("cached"),
  ], ["available", "not-available", "not-measured"]);
});

Deno.test("pool keeps order and limits concurrency", async () => {
  let live = 0, max = 0;
  const out = await pool([1, 2, 3, 4, 5, 6], 2, async (n) => {
    live++;
    max = Math.max(max, live);
    await new Promise((r) => setTimeout(r, 5));
    live--;
    return n * 2;
  });
  assertEquals(out, [2, 4, 6, 8, 10, 12]);
  assertEquals(max, 2);
});

Deno.test("config: duplicate keys, bad gateway ids and odd user-agent suffixes are refused", () => {
  assert(!GlobalArgsSchema.safeParse({ stores: [S, S] }).success);
  assert(
    !GlobalArgsSchema.safeParse({
      stores: [{ ...S, expectedGateways: ["a b"] }],
    }).success,
  );
  assert(
    !GlobalArgsSchema.safeParse({
      stores: [S],
      userAgentSuffix: "x\r\nX-Evil: 1",
    }).success,
  );
  assertMatch(USER_AGENT, /^swamp-woo-checkout-watch/);
});

// ---------- address and URL safety, retry policy ----------

Deno.test("IPv6 forms that carry a private IPv4, and other IPv6 ranges, are private", () => {
  for (
    const ip of [
      "64:ff9b::a00:1",
      "2002:7f00:1::",
      "::127.0.0.1",
      "::7f00:1",
      "::ffff:7f00:1",
      "0:0:0:0:0:0:0:1",
      "::ffff:0:7f00:1",
      "fec0::1",
      "fe80::1%en0",
      "not-an-ip",
    ]
  ) {
    assert(isPrivateAddress(ip), ip);
  }
  for (
    const ip of [
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "64:ff9b::808:808",
    ]
  ) assert(!isPrivateAddress(ip), ip);
});

Deno.test("a bare ? or #, localhost with a trailing dot and .local / .internal names are refused", () => {
  for (
    const url of [
      "https://shop.example.com/?",
      "https://shop.example.com/#",
      "https://localhost.",
      "https://printer.local",
      "https://db.internal",
      "https://a.localhost",
    ]
  ) {
    assert(
      !GlobalArgsSchema.safeParse({ stores: [{ ...S, url }] }).success,
      url,
    );
  }
  assert(
    GlobalArgsSchema.safeParse({
      stores: [{ ...S, url: "https://example.com/shop" }],
    }).success,
  );
});

Deno.test("a sub-folder store keeps its path; only real failures are retried", async () => {
  const g = GlobalArgsSchema.parse({
    stores: [{ ...S, url: "https://example.com/shop/" }],
    retryDelayMs: 90_000,
  });
  const a = deps([cart(["stripe", "ppcp-gateway", "afterpay", "cod"])]);
  const r = await checkStore(g, g.stores[0], a.d);
  assertEquals(
    a.calls[0].url,
    "https://example.com/shop/wp-json/wc/store/v1/cart",
  );
  assertEquals([r.status, r.attempts, a.slept], ["extra-gateway", 1, []]); // a warning is not retried
  const b = deps([() => new Response("no", { status: 403 })]);
  assertEquals((await checkStore(g, g.stores[0], b.d)).attempts, 1); // blocked is not retried either
});

// ---------- store answers and stored names ----------

Deno.test("WordPress up but the Store API route gone (WooCommerce off or crashed) is NOT available, not 'not measured'", async () => {
  const gone = json({
    code: "rest_no_route",
    message: "No route",
    data: { status: 404 },
  }, 404);
  const { d } = deps([gone, gone]);
  const r = await checkStore(G, S, d);
  assertEquals([r.status, r.error, measure(r.status)], [
    "api-broken",
    "store-api-not-found",
    "not-available",
  ]);
  const { d: d2 } = deps([
    () =>
      new Response("<html>404</html>", {
        status: 404,
        headers: { "content-type": "text/html" },
      }),
  ]);
  assertEquals((await checkStore(G, S, d2)).status, "setup"); // no WordPress REST answer at all
});

Deno.test("a store that switched its REST API off is setup; a plain 401 is blocked", async () => {
  const off = json({ code: "rest_not_logged_in", message: "x" }, 401);
  const { d } = deps([off]);
  assertEquals([
    (await checkStore(G, S, d)).status,
    (await checkStore(G, S, deps([off]).d)).error,
  ], ["setup", "rest-disabled"]);
  const { d: d2 } = deps([() => new Response("no", { status: 401 })]);
  assertEquals((await checkStore(G, S, d2)).status, "blocked");
});

Deno.test("an HTML page served at /wp-json/ tries ?rest_route= before giving up", async () => {
  const { d, calls } = deps([
    () =>
      new Response("<html>hi</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    cart(["stripe", "ppcp-gateway", "afterpay"]),
  ]);
  assertEquals((await checkStore(G, S, d)).status, "pass");
  assertEquals(calls.length, 2);
});

Deno.test("resource names cannot collide; the daily roll-up builds on the previous one and survives a malformed one", async () => {
  const store = new Map<string, Record<string, unknown>>();
  const ctx = {
    globalArgs: G,
    logger: { info: () => {} },
    readResource: (n: string) => Promise.resolve(store.get(n) ?? null),
    writeResource: (_s: string, n: string, data: Record<string, unknown>) => {
      store.set(n, data);
      return Promise.resolve({ name: n });
    },
  };
  await runCheck(ctx, deps([cart(["stripe", "ppcp-gateway", "afterpay"])]).d);
  await runCheck(ctx, deps([cart(["stripe"])]).d);
  assertEquals([...store.keys()].sort(), [
    "daily-shop-1--default",
    "result-shop-1",
  ]);
  const day = (store.get("daily-shop-1--default") as {
    days: { runs: number; available: number; notAvailable: number }[];
  }).days[0];
  assertEquals([day.runs, day.available, day.notAvailable], [2, 1, 1]);
  store.set("daily-shop-1--default", { nonsense: true });
  await runCheck(ctx, deps([cart(["stripe", "ppcp-gateway", "afterpay"])]).d);
  assertEquals(
    (store.get("daily-shop-1--default") as { days: { runs: number }[] }).days[0]
      .runs,
    1,
  );
});

Deno.test("the exported model contract", () => {
  assertEquals(model.type, "@jayr/woo-checkout-watch");
  assertEquals(Object.keys(model.resources).sort(), ["daily", "result"]);
  assertEquals([
    model.resources.result.garbageCollection,
    model.resources.daily.garbageCollection,
  ], ["60d", 5]);
  assertEquals(Object.keys(model.methods), ["check"]);
});

Deno.test("daily names stay unique across hyphenated keys and runners", async () => {
  const names = new Set<string>();
  for (const [key, runner] of [["shop-eu", "mac"], ["shop", "eu-mac"]]) {
    const g = GlobalArgsSchema.parse({
      stores: [{ ...S, key }],
      runner,
      retryDelayMs: 0,
    });
    await runCheck({
      globalArgs: g,
      logger: { info: () => {} },
      readResource: () => Promise.resolve(null),
      writeResource: (_s, n) => {
        names.add(n);
        return Promise.resolve({ name: n });
      },
    }, deps([cart(["stripe", "ppcp-gateway", "afterpay"])]).d);
  }
  assert(names.has("daily-shop-eu--mac") && names.has("daily-shop--eu-mac"));
});

// ---------- network failures and odd answers ----------

const stream = (chunks: string[], failAfter: boolean) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
      if (failAfter) c.error(new TypeError("connection reset"));
      else c.close();
    },
  });

Deno.test("a reset while the body streams in is 'unreachable' for that store, and the run still writes every store", async () => {
  const g = GlobalArgsSchema.parse({
    stores: [S, { ...S, key: "shop-2" }],
    retryDelayMs: 0,
  });
  let n = 0;
  const d: Deps = {
    fetch: () => {
      n++;
      return Promise.resolve(
        n === 1
          ? new Response(stream(['{"pay'], true), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
          : cart(["stripe", "ppcp-gateway", "afterpay"])(),
      );
    },
    resolve: () => Promise.resolve([PUBLIC_IP]),
    sleep: () => Promise.resolve(),
    now: () => NOW,
  };
  const written: string[] = [];
  const out = await runCheck({
    globalArgs: g,
    logger: { info: () => {} },
    readResource: () => Promise.resolve(null),
    writeResource: (_s, name) => {
      written.push(name);
      return Promise.resolve({ name });
    },
  }, d);
  assertEquals(out.results.map((r) => [r.key, r.status, r.error]), [[
    "shop-1",
    "unreachable",
    "connection",
  ], ["shop-2", "pass", null]]);
  assert(
    written.includes("result-shop-1") && written.includes("result-shop-2"),
  );
});

Deno.test("PHP notices printed before the JSON are tolerated; HTML is 'blocked' only when it says it is HTML", async () => {
  const noisy = () =>
    new Response(
      '<br />\n<b>Warning</b>: x in y.php<br />\n{"payment_methods":["stripe","ppcp-gateway","afterpay"]}',
      {
        status: 200,
        headers: { "content-type": "application/json; charset=UTF-8" },
      },
    );
  assertEquals((await checkStore(G, S, deps([noisy]).d)).status, "pass");
  const fatal = () =>
    new Response("<b>Fatal error</b>: boom", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  assertEquals((await checkStore(G, S, deps([fatal]).d)).status, "api-broken");
});

Deno.test("a Cloudflare challenge (cf-mitigated) is 'blocked' even as a 503; a plain 503 is broken", async () => {
  const ch = () =>
    new Response("<html>challenge</html>", {
      status: 503,
      headers: { "cf-mitigated": "challenge", "content-type": "text/html" },
    });
  assertEquals((await checkStore(G, S, deps([ch]).d)).status, "blocked");
  assertEquals(
    (await checkStore(
      G,
      S,
      deps([() => new Response("down", { status: 503 })]).d,
    )).status,
    "api-broken",
  );
});

Deno.test("a JSON 404 from the REST server is final (no ?rest_route= try a WAF could block)", async () => {
  const gone = json({ code: "rest_no_route" }, 404);
  const a = deps([gone, () => new Response("waf", { status: 403 })]);
  const r = await checkStore(G, S, a.d);
  assertEquals([r.status, a.calls.length], ["api-broken", 1]);
});

Deno.test("a retry that cannot measure keeps the failure it saw first", async () => {
  const g = GlobalArgsSchema.parse({ stores: [S], retryDelayMs: 1 });
  const a = deps([cart(["stripe"]), () => new Response("no", { status: 403 })]);
  const r = await checkStore(g, S, a.d);
  assertEquals([r.status, r.attempts, r.missing], ["gateway-missing", 2, [
    "ppcp-gateway",
  ]]);
});

Deno.test("at most 50 gateway ids are kept; more special ranges are private", async () => {
  const many = Array.from({ length: 5000 }, (_, i) => `g${i}`);
  const r = await checkStore(G, S, deps([cart(many)]).d);
  assertEquals(r.found.length, 50);
  for (const ip of ["64:ff9b:1::a00:1", "100::1", "192.0.0.8"]) {
    assert(isPrivateAddress(ip), ip);
  }
});

// ---------- DNS answers, PHP notices and the version ----------

Deno.test("one record type failing while the other answers is not a DNS failure", async () => {
  const noRec = (e: unknown) => (e as Error).message === "no record";
  assertEquals(
    await resolveBoth(
      (
        t,
      ) => (t === "A"
        ? Promise.resolve(["203.0.113.10"])
        : Promise.reject(new Error("timed out"))),
      noRec,
    ),
    ["203.0.113.10"],
  );
  assertEquals(
    await resolveBoth(
      (
        t,
      ) => (t === "A"
        ? Promise.reject(new Error("no record"))
        : Promise.resolve(["2606:4700::1"])),
      noRec,
    ),
    ["2606:4700::1"],
  );
  assertEquals(
    await resolveBoth(() => Promise.reject(new Error("no record")), noRec),
    [],
  );
  let threw = false;
  try {
    await resolveBoth(() => Promise.reject(new Error("timed out")), noRec);
  } catch {
    threw = true;
  }
  assert(threw); // nothing answered and a real failure: a DNS failure
});

Deno.test("a notice with a brace before the JSON, or a notice after it, still reads the cart", async () => {
  const J =
    '{"items":[],"payment_methods":["stripe","ppcp-gateway","afterpay"]}';
  for (
    const body of [
      `<b>Deprecated</b>: {closure}(): x in y.php<br />\n${J}`,
      `${J}<br />\n<b>Notice</b>: shutdown in z.php`,
    ]
  ) {
    const r = () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": "application/json; charset=UTF-8" },
      });
    assertEquals(
      (await checkStore(G, S, deps([r]).d)).status,
      "pass",
      body.slice(0, 30),
    );
  }
});

Deno.test("the model version, the VERSION constant and the manifest agree", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  assertEquals(model.version, VERSION);
  assertMatch(
    manifest,
    new RegExp(`version: "${VERSION.replaceAll(".", "\\.")}"`),
  );
});

Deno.test("the model carries an upgrade entry for its current version, and every entry keeps a 2026.11.26.1 definition as it is", () => {
  const last = model.upgrades[model.upgrades.length - 1];
  assertEquals(last.toVersion, model.version);
  assertEquals(model.upgrades.map((u) => u.toVersion), [
    "2026.11.27.1",
    VERSION,
  ]);
  const attrs = {
    runner: "my-laptop",
    stores: [{
      key: "shop-1",
      url: "https://shop.example.com",
      expectedGateways: ["stripe"],
    }],
  };
  for (const u of model.upgrades) {
    assertEquals(u.upgradeAttributes(attrs), attrs);
  }
});

// ---------- cancelling a run ----------

/** Resolves after `ms`, or rejects with the signal's reason as soon as it aborts. */
function waitOrAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}

/** Runs runCheck with a cancel signal and a recording store; returns the error (if any) and what was written. */
async function cancelledRun(
  g: GlobalArgs,
  d: Deps,
  c: AbortController,
): Promise<{ error: unknown; written: string[] }> {
  const written: string[] = [];
  try {
    await runCheck({
      globalArgs: g,
      signal: c.signal,
      logger: { info: () => {} },
      readResource: () => Promise.resolve(null),
      writeResource: (_s: string, n: string) => {
        written.push(n);
        return Promise.resolve({ name: n });
      },
    }, d);
    return { error: null, written };
  } catch (e) {
    return { error: e, written };
  }
}

const full = cart(["stripe", "ppcp-gateway", "afterpay"]);

Deno.test("a cancel while a store is being read stops the run at once, and nothing is written", async () => {
  const c = new AbortController();
  let fetched = 0;
  const d: Deps = {
    fetch: async (_url, init) => {
      fetched++;
      c.abort();
      await waitOrAbort(300, init.signal);
      return full();
    },
    resolve: () => Promise.resolve([PUBLIC_IP]),
    sleep: () => Promise.resolve(),
    now: () => NOW,
  };
  const started = Date.now();
  const r = await cancelledRun(G, d, c);
  assertEquals((r.error as Error)?.name, "AbortError");
  assertEquals(r.written, []);
  assertEquals(fetched, 1);
  assert(
    Date.now() - started < 250,
    "the read must stop when the run is cancelled, not when it times out",
  );
});

Deno.test("a cancel during the retry wait ends the run without a second look", async () => {
  const c = new AbortController();
  let fetched = 0;
  const d: Deps = {
    fetch: () => {
      fetched++;
      return Promise.resolve(cart(["stripe"])()); // ppcp-gateway missing: a real failure, so a retry is due
    },
    resolve: () => Promise.resolve([PUBLIC_IP]),
    sleep: (ms, cancel) => {
      c.abort();
      return waitOrAbort(Math.min(ms, 300), cancel);
    },
    now: () => NOW,
  };
  const r = await cancelledRun(
    GlobalArgsSchema.parse({ ...G, retryDelayMs: 60_000 }),
    d,
    c,
  );
  assertEquals((r.error as Error)?.name, "AbortError");
  assertEquals(fetched, 1);
  assertEquals(r.written, []);
});

Deno.test("stores still queued when the run is cancelled are never read", async () => {
  const c = new AbortController();
  let fetched = 0;
  const d: Deps = {
    fetch: () => {
      fetched++;
      c.abort();
      return Promise.resolve(full());
    },
    resolve: () => Promise.resolve([PUBLIC_IP]),
    sleep: () => Promise.resolve(),
    now: () => NOW,
  };
  const g = GlobalArgsSchema.parse({
    ...G,
    concurrency: 1,
    stores: ["shop-1", "shop-2", "shop-3"].map((key) => ({
      ...S,
      key,
      url: `https://${key}.example.com`,
    })),
  });
  const r = await cancelledRun(g, d, c);
  assertEquals((r.error as Error)?.name, "AbortError");
  assertEquals(fetched, 1);
  assertEquals(r.written, []);
});

Deno.test("a cancel during the DNS lookup stops before any request", async () => {
  const c = new AbortController();
  let fetched = 0;
  const d: Deps = {
    fetch: () => {
      fetched++;
      return Promise.resolve(full());
    },
    resolve: async (_host, _ms, cancel) => {
      c.abort();
      await waitOrAbort(300, cancel);
      return [PUBLIC_IP];
    },
    sleep: () => Promise.resolve(),
    now: () => NOW,
  };
  const r = await cancelledRun(G, d, c);
  assertEquals((r.error as Error)?.name, "AbortError");
  assertEquals(fetched, 0);
  assertEquals(r.written, []);
});

Deno.test("a run that is not cancelled still writes every store", async () => {
  const c = new AbortController();
  const r = await cancelledRun(G, deps([full]).d, c);
  assertEquals(r.error, null);
  assertEquals(r.written.sort(), ["daily-shop-1--default", "result-shop-1"]);
});

Deno.test("the real wait ends at once when the run is cancelled, and ends normally otherwise", async () => {
  const c = new AbortController();
  const started = Date.now();
  const waiting = realDeps.sleep(60_000, c.signal);
  c.abort();
  const e = await waiting.then(() => null, (x) => x);
  assertEquals((e as Error)?.name, "AbortError");
  assert(Date.now() - started < 1000);
  await realDeps.sleep(1, new AbortController().signal); // a signal that never aborts leaves no timer behind
  const already = new AbortController();
  already.abort();
  assertEquals(
    ((await realDeps.sleep(60_000, already.signal).then(
      () => null,
      (x) => x,
    )) as Error)?.name,
    "AbortError",
  );
});

// ---------- answers served from a cache ----------

Deno.test("a cached 503 is 'cached' (not measured): its HTTP status is kept, no gateway is called missing", async () => {
  const r = await checkStore(
    G,
    S,
    deps([json({ message: "down" }, 503, { "cf-cache-status": "HIT" })]).d,
  );
  assertEquals(
    [r.status, r.httpStatus, r.missing, r.attempts],
    ["cached", 503, [], 1],
  );
  assertEquals(measure(r.status), "not-measured");
});

Deno.test("a cached rest_no_route is 'cached', keeping its error code", async () => {
  const r = await checkStore(
    G,
    S,
    deps([json({ code: "rest_no_route" }, 404, { "x-cache": "HIT from cdn" })])
      .d,
  );
  assertEquals(
    [r.status, r.httpStatus, r.error, r.missing],
    ["cached", 404, "store-api-not-found", []],
  );
});

Deno.test("a cached answer that is not the cart is 'cached', keeping its error code", async () => {
  const page = () =>
    new Response("oops", {
      status: 200,
      headers: { "content-type": "text/plain", "x-litespeed-cache": "hit" },
    });
  const r = await checkStore(G, S, deps([page]).d);
  assertEquals([r.status, r.error, r.missing], ["cached", "not-json", []]);
});

Deno.test("the same error answers without a cache header still count as broken", async () => {
  const a = await checkStore(G, S, deps([json({ message: "down" }, 503)]).d);
  const b = await checkStore(
    G,
    S,
    deps([json({ code: "rest_no_route" }, 404)]).d,
  );
  assertEquals([a.status, b.status], ["api-broken", "api-broken"]);
});

Deno.test("a cached cart still keeps its gateway lists", async () => {
  const r = await checkStore(
    G,
    S,
    deps([json({ items: [], payment_methods: ["stripe"] }, 200, {
      "cf-cache-status": "HIT",
    })]).d,
  );
  assertEquals([r.status, r.missing], ["cached", ["ppcp-gateway"]]);
});

Deno.test("a cached answer over 1 MB is 'cached', keeping its error code", async () => {
  const big = () =>
    new Response("x".repeat(1_000_001), {
      status: 200,
      headers: { "content-type": "application/json", "x-cache": "HIT" },
    });
  const r = await checkStore(G, S, deps([big]).d);
  assertEquals([r.status, r.error, r.missing], ["cached", "too-large", []]);
});

Deno.test("a cached JSON answer without payment_methods is 'cached', keeping its error code", async () => {
  const r = await checkStore(
    G,
    S,
    deps([json({ items: [] }, 200, { "cf-cache-status": "STALE" })]).d,
  );
  assertEquals([r.status, r.error, r.missing], [
    "cached",
    "no-payment-methods",
    [],
  ]);
});
