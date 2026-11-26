// Payment options a WooCommerce store offers, read from outside the way a shopper's browser sees them.
//
// `check` sends ONE anonymous GET per store to WooCommerce's public Store API (/wp-json/wc/store/v1/cart) and compares
// the payment methods it lists with the ones you expect. It never adds to a cart, never sends an address, an email or a
// name, never calls /checkout (a GET there creates a draft order) and never pays. In WooCommerce core an empty-cart
// read keeps no session and sets no cookie; with geolocation on, the store may cache a lookup of the monitor's IP, and
// plugins hooked on cart totals still run.
//
// What it can tell you: a gateway that was switched off, crashed or dropped by an update; a gateway switched on that
// you did not expect; the Store API itself broken. What it cannot tell you: whether a payment would go through (keys,
// webhooks, declines). Pair it with an orders signal for that.
//
// Safety: https only; host names only (no IP literals, no localhost / .local / .internal); a name that resolves to a
// private, loopback or link-local address at check time is refused (https certificate checks stop a DNS-rebinding
// trick from reading an internal service); redirects are never followed; each answer is read up to 1 MB; nothing is sent but a fixed
// user agent and two plain headers. Stored data is an allowlist: status, gateway ids, HTTP status, timing and a fixed
// error code. Never the URL, the body, cookies or the Cart-Token / Nonce headers the store sends back, and never raw
// error text (fetch errors carry the URL).
import { z } from "npm:zod@4.6.7";

export const VERSION = "2026.11.26.1";
export const USER_AGENT = "swamp-woo-checkout-watch (+https://github.com/jarutosurano/swamp-extensions)";
export const MAX_BODY_BYTES = 1_000_000;
export const MAX_STORES = 200;
export const DAILY_KEEP = 35;

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A WooCommerce payment gateway id as the Store API lists it, e.g. stripe, ppcp-gateway, woocommerce_payments. */
export const GATEWAY = /^[A-Za-z0-9_.:-]{1,60}$/;

const StoreUrl = z.string().refine((v) => {
  try {
    const u = new URL(v);
    const host = u.hostname.replace(/\.+$/, "");
    return u.protocol === "https:" && !u.username && !u.password && !u.port && !v.includes("?") && !v.includes("#") &&
      !isIpLiteral(host) && host.includes(".") && !/(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i.test(host);
  } catch {
    return false;
  }
}, "an https URL with a public host name: no IP address, port, login, query or #fragment");

const StoreSchema = z.object({
  key: z.string().regex(SLUG, "a short slug such as shop-1").max(40).describe("Your name for the store; data is stored under it"),
  label: z.string().min(1).max(60).optional().describe("Display name for the report (optional)"),
  url: StoreUrl.describe("The store's home URL, e.g. https://shop.example.com (a sub-folder install is fine)"),
  expectedGateways: z.array(z.string().regex(GATEWAY, "a gateway id such as stripe")).min(1).max(30).describe(
    "Gateway ids that must be offered. Take them from a first run: Afterpay, Klarna and some currencies can depend on the visitor's country",
  ),
  optionalGateways: z.array(z.string().regex(GATEWAY, "a gateway id such as afterpay")).max(30).default([]).describe(
    "Gateway ids that may come and go (e.g. buy-now-pay-later): missing is a warning, not a failure",
  ),
});
export type Store = z.infer<typeof StoreSchema>;

export const GlobalArgsSchema = z.object({
  stores: z.array(StoreSchema).min(1).max(MAX_STORES),
  runner: z.string().regex(SLUG).max(40).default("default").describe(
    "Name of the machine that runs the checks. The gateway list can depend on its country, so results are kept per runner",
  ),
  userAgentSuffix: z.string().regex(/^[A-Za-z0-9 ._/+-]{0,40}$/, "letters, digits, space and ._/+- only").default(""),
  timeoutMs: z.number().int().min(1000).max(60_000).default(20_000),
  concurrency: z.number().int().min(1).max(16).default(4),
  retryDelayMs: z.number().int().min(0).max(600_000).default(90_000).describe(
    "A store that does not pass is checked once more after this wait, in the same run (0 = no retry)",
  ),
}).superRefine((g, ctx) => {
  const seen = new Set<string>();
  g.stores.forEach((s, i) => {
    if (seen.has(s.key)) ctx.addIssue({ code: "custom", path: ["stores", i, "key"], message: "duplicate key" });
    seen.add(s.key);
  });
});
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

export const STATUSES = [
  "pass",
  "gateway-missing",
  "optional-missing",
  "extra-gateway",
  "api-broken",
  "blocked",
  "cached",
  "setup",
  "unreachable",
] as const;
export type Status = typeof STATUSES[number];

/** How each status counts in the pass rate. */
export function measure(s: Status): "available" | "not-available" | "not-measured" {
  if (s === "pass" || s === "extra-gateway" || s === "optional-missing") return "available";
  if (s === "gateway-missing" || s === "api-broken" || s === "unreachable") return "not-available";
  return "not-measured";
}

export const ERROR_CODES = [
  "dns",
  "private-address",
  "timeout",
  "tls",
  "connection",
  "redirect-same-origin",
  "redirect-other-host",
  "store-api-not-found",
  "rest-disabled",
  "not-json",
  "no-payment-methods",
  "too-large",
  "other",
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

const ResultSchema = z.object({
  key: z.string(),
  label: z.string().nullable(),
  runner: z.string(),
  status: z.enum(STATUSES),
  found: z.array(z.string()),
  missing: z.array(z.string()),
  missingOptional: z.array(z.string()),
  extra: z.array(z.string()),
  httpStatus: z.number().int().nullable(),
  ms: z.number().int(),
  attempts: z.number().int(),
  error: z.enum(ERROR_CODES).nullable(),
  checkedAt: z.string(),
});
export type Result = z.infer<typeof ResultSchema>;

const DaySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  runs: z.number().int(),
  available: z.number().int(),
  notAvailable: z.number().int(),
  notMeasured: z.number().int(),
});
const DailySchema = z.object({ key: z.string(), label: z.string().nullable(), runner: z.string(), days: z.array(DaySchema) });
export type Daily = z.infer<typeof DailySchema>;

// ---------- address checks ----------

export function isIpLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":");
}

/** Private, loopback, link-local, carrier-grade NAT, unique-local, unspecified, multicast or reserved. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const b = ipv6Bytes(ip);
  if (!b) return true; // not an address we can read: refuse
  const emb = (o: number) => `${b[o]}.${b[o + 1]}.${b[o + 2]}.${b[o + 3]}`;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 16) || (zero(0, 15) && b[15] === 1)) return true; // :: and ::1
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateAddress(emb(12)); // ::ffff:a.b.c.d
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) return isPrivateAddress(emb(12)); // ::ffff:0:a.b.c.d
  if (zero(0, 12)) return isPrivateAddress(emb(12)); // ::a.b.c.d (IPv4-compatible)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return isPrivateAddress(emb(12)); // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateAddress(emb(2)); // 6to4
  if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true; // fec0::/10 site local
  if (b[0] === 0xff) return true; // multicast
  return false;
}

/** The 16 bytes of an IPv6 address (any spelling, with or without an embedded IPv4), or null. */
export function ipv6Bytes(ip: string): number[] | null {
  let x = ip.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const tail = x.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (tail) {
    const q = tail.slice(1).map(Number);
    if (q.some((n) => n > 255)) return null;
    x = x.slice(0, -tail[0].length) + `${((q[0] << 8) | q[1]).toString(16)}:${((q[2] << 8) | q[3]).toString(16)}`;
  }
  const parts = x.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const rest = parts.length === 2 ? (parts[1] ? parts[1].split(":") : []) : [];
  if (parts.length === 1 && head.length !== 8) return null;
  const fill = 8 - head.length - rest.length;
  if (fill < 0 || (parts.length === 2 && fill < 1)) return null;
  const groups = [...head, ...Array(parts.length === 2 ? fill : 0).fill("0"), ...rest];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 0xff]);
}

// ---------- one store ----------

export type Deps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  resolve: (host: string, timeoutMs: number) => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
};

const sortU = (a: string[]) => [...new Set(a)].sort();

/** Fetch errors carry the URL: only a fixed code is kept. */
export function errorCode(e: unknown): ErrorCode {
  const name = (e as { name?: string })?.name ?? "";
  const msg = String((e as { message?: string })?.message ?? "").toLowerCase();
  if (name === "TimeoutError" || name === "AbortError" || msg.includes("timed out")) return "timeout";
  if (msg.includes("certificate") || msg.includes("tls") || msg.includes("ssl")) return "tls";
  if (msg.includes("dns") || msg.includes("lookup") || msg.includes("name or service")) return "dns";
  if (msg.includes("connect") || msg.includes("reset") || msg.includes("refused") || msg.includes("broken pipe")) return "connection";
  return "other";
}

/** Reads at most `max` bytes; past that it stops and returns null. */
export async function readCapped(res: Response, max = MAX_BODY_BYTES): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(out);
}

type Probe = { status: Status; found: string[]; httpStatus: number | null; error: ErrorCode | null };

async function probeOnce(g: GlobalArgs, s: Store, d: Deps): Promise<Probe> {
  const base = new URL(s.url);
  let addrs: string[];
  try {
    addrs = await d.resolve(base.hostname, g.timeoutMs);
  } catch {
    return { status: "unreachable", found: [], httpStatus: null, error: "dns" };
  }
  if (!addrs.length) return { status: "unreachable", found: [], httpStatus: null, error: "dns" };
  if (addrs.some(isPrivateAddress)) return { status: "setup", found: [], httpStatus: null, error: "private-address" };
  const root = (base.origin + base.pathname).replace(/\/+$/, "");
  const urls = [`${root}/wp-json/wc/store/v1/cart`, `${root}/?rest_route=/wc/store/v1/cart`];
  const ua = g.userAgentSuffix ? `${USER_AGENT} ${g.userAgentSuffix}` : USER_AGENT;
  let res: Response | null = null;
  for (let i = 0; i < urls.length; i++) {
    try {
      res = await d.fetch(urls[i], {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(g.timeoutMs),
        headers: { "user-agent": ua, accept: "application/json", "cache-control": "no-cache" },
      });
    } catch (e) {
      return { status: "unreachable", found: [], httpStatus: null, error: errorCode(e) };
    }
    const htmlOk = res.status === 200 && /text\/html/i.test(res.headers.get("content-type") ?? "");
    if ((res.status === 404 || htmlOk) && i === 0) {
      await res.body?.cancel();
      continue; // plain permalinks (404), or a plugin serving HTML at /wp-json/: try ?rest_route=
    }
    break;
  }
  const r = res!;
  const http = r.status;
  if (http >= 300 && http < 400) {
    const loc = r.headers.get("location") ?? "";
    await r.body?.cancel();
    let same = false;
    try {
      same = new URL(loc, base).host === base.host;
    } catch { /* unreadable Location */ }
    return { status: "setup", found: [], httpStatus: http, error: same ? "redirect-same-origin" : "redirect-other-host" };
  }
  if (http === 404 || http === 401) {
    // WordPress answers JSON: rest_no_route = WordPress is up but the Store API is gone (WooCommerce off or crashed):
    // the store cannot sell, so not available. rest_not_logged_in on 401 = the store switched its REST API off.
    const body = (await readCapped(r, 20_000)) ?? "";
    let code = "";
    try {
      code = String((JSON.parse(body) as { code?: unknown })?.code ?? "");
    } catch { /* not JSON */ }
    if (http === 404 && code === "rest_no_route") return { status: "api-broken", found: [], httpStatus: http, error: "store-api-not-found" };
    if (http === 401 && /^rest_(not_logged_in|forbidden|cannot_access)/.test(code)) {
      return { status: "setup", found: [], httpStatus: http, error: "rest-disabled" };
    }
    if (http === 404) return { status: "setup", found: [], httpStatus: http, error: "store-api-not-found" };
    return { status: "blocked", found: [], httpStatus: http, error: null };
  }
  if (http === 403 || http === 429) {
    await r.body?.cancel();
    return { status: "blocked", found: [], httpStatus: http, error: null };
  }
  if (http >= 500) {
    await r.body?.cancel();
    return { status: "api-broken", found: [], httpStatus: http, error: null };
  }
  const cached = ["cf-cache-status", "x-cache", "x-proxy-cache", "x-kinsta-cache"]
    .some((h) => /\b(hit|stale|updating)\b/i.test(r.headers.get(h) ?? ""));
  const text = await readCapped(r);
  if (text === null) return { status: "api-broken", found: [], httpStatus: http, error: "too-large" };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // a bot-challenge page is HTML with a 200: the monitor is blocked, not the store
    const html = /text\/html/i.test(r.headers.get("content-type") ?? "") || /^\s*</.test(text);
    return { status: html ? "blocked" : "api-broken", found: [], httpStatus: http, error: html ? null : "not-json" };
  }
  const pm = (json as { payment_methods?: unknown })?.payment_methods;
  if (!Array.isArray(pm)) return { status: "api-broken", found: [], httpStatus: http, error: "no-payment-methods" };
  const found = sortU(pm.filter((x): x is string => typeof x === "string" && GATEWAY.test(x)));
  return { status: cached ? "cached" : "pass", found, httpStatus: http, error: null };
}

/** Status precedence: broken > cached (an old answer proves nothing either way; the lists are kept) > missing > warnings > pass. */
export function grade(s: Store, p: Probe): Pick<Result, "status" | "missing" | "missingOptional" | "extra"> {
  const exp = sortU(s.expectedGateways);
  const opt = sortU(s.optionalGateways);
  if (p.status !== "pass" && p.status !== "cached") return { status: p.status, missing: [], missingOptional: [], extra: [] };
  const missing = exp.filter((x) => !p.found.includes(x));
  const missingOptional = opt.filter((x) => !p.found.includes(x));
  const extra = p.found.filter((x) => !exp.includes(x) && !opt.includes(x));
  const status: Status = p.status === "cached" ? "cached" : missing.length ? "gateway-missing" : missingOptional.length
    ? "optional-missing"
    : extra.length
    ? "extra-gateway"
    : "pass";
  return { status, missing, missingOptional, extra };
}

export async function checkStore(g: GlobalArgs, s: Store, d: Deps): Promise<Result> {
  let attempts = 0;
  let started = d.now().getTime();
  let p: Probe;
  let graded: ReturnType<typeof grade>;
  do {
    if (attempts > 0) await d.sleep(g.retryDelayMs);
    attempts++;
    started = d.now().getTime();
    p = await probeOnce(g, s, d);
    graded = grade(s, p);
  } while (measure(graded.status) === "not-available" && attempts < 2 && g.retryDelayMs > 0); // only real failures are retried
  return {
    key: s.key,
    label: s.label ?? null,
    runner: g.runner,
    ...graded,
    found: p.found,
    httpStatus: p.httpStatus,
    ms: Math.max(0, d.now().getTime() - started), // the last attempt only
    attempts,
    error: p.error,
    checkedAt: d.now().toISOString(),
  };
}

/** Runs `fn` over `items` with at most `n` at a time, keeping the input order. */
export async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Adds one result to its store's rolling daily counts (UTC days, newest last, at most DAILY_KEEP days). */
export function rollUp(prev: Daily | null, r: Result): Daily {
  const date = r.checkedAt.slice(0, 10);
  const days = (prev?.days ?? []).filter((x) => x.date !== date);
  const today = prev?.days.find((x) => x.date === date) ?? { date, runs: 0, available: 0, notAvailable: 0, notMeasured: 0 };
  const m = measure(r.status);
  const t = {
    ...today,
    runs: today.runs + 1,
    available: today.available + (m === "available" ? 1 : 0),
    notAvailable: today.notAvailable + (m === "not-available" ? 1 : 0),
    notMeasured: today.notMeasured + (m === "not-measured" ? 1 : 0),
  };
  return { key: r.key, label: r.label, runner: r.runner, days: [...days, t].sort((a, b) => a.date.localeCompare(b.date)).slice(-DAILY_KEEP) };
}

// ---------- swamp wiring ----------

type Ctx = {
  globalArgs: GlobalArgs;
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
};

export const realDeps: Deps = {
  fetch: (url, init) => fetch(url, init),
  resolve: async (host, timeoutMs) => {
    const out: string[] = [];
    const both = await Promise.all((["A", "AAAA"] as const).map((t) =>
      Deno.resolveDns(host, t, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => [] as string[]) // no record of this type
    ));
    out.push(...both.flat());
    return out;
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => new Date(),
};

export async function runCheck(ctx: Ctx, d: Deps): Promise<{ results: Result[]; handles: { name: string }[] }> {
  const g = GlobalArgsSchema.parse(ctx.globalArgs);
  const results = await pool(g.stores, g.concurrency, (s) => checkStore(g, s, d));
  const handles: { name: string }[] = [];
  for (const r of results) {
    ctx.logger.info("{key}: {status} found {found} missing {missing} extra {extra}", {
      key: r.key,
      status: r.status,
      found: r.found.join(",") || "-",
      missing: r.missing.join(",") || "-",
      extra: r.extra.join(",") || "-",
    });
    handles.push(await ctx.writeResource("result", `result-${r.key}`, ResultSchema.parse(r) as unknown as Record<string, unknown>));
    const name = `daily-${r.key}--${r.runner}`; // "--" never appears in a slug, so names cannot collide
    const raw = await ctx.readResource(name);
    const prev = raw ? DailySchema.safeParse(raw) : null;
    handles.push(await ctx.writeResource("daily", name, rollUp(prev?.success ? prev.data : null, r) as unknown as Record<string, unknown>));
  }
  return { results, handles };
}

export const model = {
  type: "@jayr/woo-checkout-watch",
  version: VERSION,
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description: "One store's latest check (named result-<key>): status, gateway ids found / missing / extra, HTTP status, timing (no URL, no body)",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: "60d",
    },
    daily: {
      description: "One store's rolling daily counts per runner (named daily-<key>--<runner>), for the pass-rate report",
      schema: DailySchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    check: {
      description:
        "Read-only: one anonymous GET to each store's Store API cart; compares the payment methods offered with the expected ones. Never adds to a cart, never pays",
      arguments: z.object({}),
      execute: async (_args: unknown, ctx: Ctx) => {
        const r = await runCheck(ctx, realDeps);
        return { dataHandles: r.handles };
      },
    },
  },
};
