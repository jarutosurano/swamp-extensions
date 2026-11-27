// Payment options a WooCommerce store offers, read from outside the way a shopper's browser sees them.
//
// `check` normally sends ONE anonymous GET per store (at most four: a plain-permalink fallback and one retry) to
// WooCommerce's public Store API (/wp-json/wc/store/v1/cart) and compares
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
// private, loopback or link-local address at check time is refused (best effort, not a network boundary: the request
// resolves the name again; https certificate checks then only accept a server holding a valid certificate for the
// store's name, which defeats the usual DNS-rebinding trick); redirects are never followed; each answer is read up to 1 MB; nothing is sent but a fixed
// user agent and two plain headers. Stored data is an allowlist: status, gateway ids, HTTP status, timing and a fixed
// error code. Never the URL, the body, cookies or the Cart-Token / Nonce headers the store sends back, and never raw
// error text (fetch errors carry the URL).
import { z } from "npm:zod@4.6.7";

/** Version of this extension (also in the manifest). */
export const VERSION = "2026.11.27.2";
/** The fixed user agent every request carries, so store owners can recognise and allow it. */
export const USER_AGENT =
  "swamp-woo-checkout-watch (+https://github.com/jarutosurano/swamp-extensions)";
/** Most bytes read from one answer. */
export const MAX_BODY_BYTES = 1_000_000;
/** Most stores one definition may list. */
export const MAX_STORES = 200;
/** Days kept in each store's daily roll-up. */
export const DAILY_KEEP = 35;

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A WooCommerce payment gateway id as the Store API lists it, e.g. stripe, ppcp-gateway, woocommerce_payments. */
export const GATEWAY = /^[A-Za-z0-9_.:-]{1,60}$/;

const StoreUrl = z.string().refine(
  (v) => {
    try {
      const u = new URL(v);
      const host = u.hostname.replace(/\.+$/, "");
      return u.protocol === "https:" && !u.username && !u.password && !u.port &&
        !v.includes("?") && !v.includes("#") &&
        !isIpLiteral(host) && host.includes(".") &&
        !/(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i.test(host);
    } catch {
      return false;
    }
  },
  "an https URL with a public host name: no IP address, port, login, query or #fragment",
);

const StoreSchema = z.object({
  key: z.string().regex(SLUG, "a short slug such as shop-1").max(40).describe(
    "Your name for the store; data is stored under it",
  ),
  label: z.string().min(1).max(60).optional().describe(
    "Display name for the report (optional)",
  ),
  url: StoreUrl.describe(
    "The store's home URL, e.g. https://shop.example.com (a sub-folder install is fine)",
  ),
  expectedGateways: z.array(
    z.string().regex(GATEWAY, "a gateway id such as stripe"),
  ).min(1).max(30).describe(
    "Gateway ids that must be offered. Take them from a first run: Afterpay, Klarna and some currencies can depend on the visitor's country",
  ),
  optionalGateways: z.array(
    z.string().regex(GATEWAY, "a gateway id such as afterpay"),
  ).max(30).default([]).describe(
    "Gateway ids that may come and go (e.g. buy-now-pay-later): missing is a warning, not a failure",
  ),
});
/** One store to watch, as configured. */
export type Store = z.infer<typeof StoreSchema>;

/** The definition's global arguments: the stores to watch and how to check them. */
export const GlobalArgsSchema = z.object({
  stores: z.array(StoreSchema).min(1).max(MAX_STORES),
  runner: z.string().regex(SLUG).max(40).default("default").describe(
    "Name of the machine that runs the checks. The gateway list can depend on its country, so results are kept per runner",
  ),
  userAgentSuffix: z.string().regex(
    /^[A-Za-z0-9 ._/+-]{0,40}$/,
    "letters, digits, space and ._/+- only",
  ).default(""),
  timeoutMs: z.number().int().min(1000).max(60_000).default(20_000),
  concurrency: z.number().int().min(1).max(16).default(4),
  retryDelayMs: z.number().int().min(0).max(600_000).default(90_000).describe(
    "A store that does not pass is checked once more after this wait, in the same run (0 = no retry)",
  ),
}).superRefine((g, ctx) => {
  const seen = new Set<string>();
  g.stores.forEach((s, i) => {
    if (seen.has(s.key)) {
      ctx.addIssue({
        code: "custom",
        path: ["stores", i, "key"],
        message: "duplicate key",
      });
    }
    seen.add(s.key);
  });
});
/** Parsed global arguments. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Every status a check can give a store. */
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
/** One store status. */
export type Status = typeof STATUSES[number];

/** How each status counts in the pass rate. */
export function measure(
  s: Status,
): "available" | "not-available" | "not-measured" {
  if (s === "pass" || s === "extra-gateway" || s === "optional-missing") {
    return "available";
  }
  if (s === "gateway-missing" || s === "api-broken" || s === "unreachable") {
    return "not-available";
  }
  return "not-measured";
}

/** The fixed error codes a result can carry (raw error text is never kept). */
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
/** One fixed error code. */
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
/** One store's stored result: an allowlist of fields, never the URL or the answer. */
export type Result = z.infer<typeof ResultSchema>;

const DaySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  runs: z.number().int(),
  available: z.number().int(),
  notAvailable: z.number().int(),
  notMeasured: z.number().int(),
});
const DailySchema = z.object({
  key: z.string(),
  label: z.string().nullable(),
  runner: z.string(),
  days: z.array(DaySchema),
});
/** One store's rolling daily counts for one runner. */
export type Daily = z.infer<typeof DailySchema>;

// ---------- address checks ----------

/** True when a host is written as an IP address (IPv4 or bracketed IPv6) instead of a name. */
export function isIpLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":");
}

/** Private, loopback, link-local, carrier-grade NAT, unique-local, unspecified, multicast or reserved. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 224 ||
      (a === 192 && b === 0 && Number(v4[3]) === 0);
  }
  const b = ipv6Bytes(ip);
  if (!b) return true; // not an address we can read: refuse
  const emb = (o: number) => `${b[o]}.${b[o + 1]}.${b[o + 2]}.${b[o + 3]}`;
  const zero = (from: number, to: number) =>
    b.slice(from, to).every((x) => x === 0);
  if (zero(0, 16) || (zero(0, 15) && b[15] === 1)) return true; // :: and ::1
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) {
    return isPrivateAddress(emb(12)); // ::ffff:a.b.c.d
  }
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) {
    return isPrivateAddress(emb(12)); // ::ffff:0:a.b.c.d
  }
  if (zero(0, 12)) return isPrivateAddress(emb(12)); // ::a.b.c.d (IPv4-compatible)
  if (
    b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b &&
    zero(4, 12)
  ) return isPrivateAddress(emb(12)); // NAT64
  if (
    b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b &&
    b[4] === 0 && b[5] === 1
  ) return true; // local NAT64
  if (b[0] === 0x01 && b[1] === 0x00 && zero(2, 8)) return true; // 100::/64 discard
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
    x = x.slice(0, -tail[0].length) +
      `${((q[0] << 8) | q[1]).toString(16)}:${
        ((q[2] << 8) | q[3]).toString(16)
      }`;
  }
  const parts = x.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const rest = parts.length === 2 ? (parts[1] ? parts[1].split(":") : []) : [];
  if (parts.length === 1 && head.length !== 8) return null;
  const fill = 8 - head.length - rest.length;
  if (fill < 0 || (parts.length === 2 && fill < 1)) return null;
  const groups = [
    ...head,
    ...Array(parts.length === 2 ? fill : 0).fill("0"),
    ...rest,
  ];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) {
    return null;
  }
  return groups.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 0xff]);
}

// ---------- one store ----------

/** The outside world (network, DNS, clock), injectable for tests. */
export type Deps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  resolve: (
    host: string,
    timeoutMs: number,
    cancel?: AbortSignal,
  ) => Promise<string[]>;
  /** Rejects with the signal's reason as soon as `cancel` aborts. */
  sleep: (ms: number, cancel?: AbortSignal) => Promise<void>;
  now: () => Date;
};

const sortU = (a: string[]) => [...new Set(a)].sort();

/** Fetch errors carry the URL: only a fixed code is kept. */
export function errorCode(e: unknown): ErrorCode {
  const name = (e as { name?: string })?.name ?? "";
  const msg = String((e as { message?: string })?.message ?? "").toLowerCase();
  if (
    name === "TimeoutError" || name === "AbortError" ||
    msg.includes("timed out")
  ) return "timeout";
  if (
    msg.includes("certificate") || msg.includes("tls") || msg.includes("ssl")
  ) return "tls";
  if (
    msg.includes("dns") || msg.includes("lookup") ||
    msg.includes("name or service")
  ) return "dns";
  if (
    msg.includes("connect") || msg.includes("reset") ||
    msg.includes("refused") || msg.includes("broken pipe")
  ) return "connection";
  return "other";
}

/** Reads at most `max` bytes; past that it stops and returns null. */
export async function readCapped(
  res: Response,
  max = MAX_BODY_BYTES,
): Promise<string | null> {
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

type Probe = {
  status: Status;
  found: string[];
  httpStatus: number | null;
  error: ErrorCode | null;
};

/** Headers by which common CDNs and WordPress page caches say an answer came from their cache. */
export const CACHE_HEADERS = [
  "cf-cache-status",
  "x-cache",
  "x-cache-status",
  "x-proxy-cache",
  "x-fastcgi-cache",
  "x-litespeed-cache",
  "x-qc-cache",
  "x-sucuri-cache",
  "x-hcdn-cache-status",
  "x-kinsta-cache",
];
/** Most gateway ids kept from one answer (a store offers a handful; more is junk). */
export const MAX_GATEWAYS = 50;

/** Reads a small JSON error body and returns its WordPress `code`, or "". Never throws. */
async function wpCode(r: Response): Promise<string> {
  try {
    const body = (await readCapped(r, 20_000)) ?? "";
    return String((JSON.parse(body) as { code?: unknown })?.code ?? "");
  } catch {
    return "";
  }
}

/**
 * One look at one store. Never throws, except when the run is cancelled: every other failure becomes a status and a
 * fixed error code.
 */
async function probeOnce(
  g: GlobalArgs,
  s: Store,
  d: Deps,
  cancel?: AbortSignal,
): Promise<Probe> {
  const base = new URL(s.url);
  let addrs: string[];
  try {
    addrs = await d.resolve(base.hostname, g.timeoutMs, cancel);
  } catch {
    cancel?.throwIfAborted();
    return { status: "unreachable", found: [], httpStatus: null, error: "dns" };
  }
  if (!addrs.length) {
    return { status: "unreachable", found: [], httpStatus: null, error: "dns" };
  }
  if (addrs.some(isPrivateAddress)) {
    return {
      status: "setup",
      found: [],
      httpStatus: null,
      error: "private-address",
    };
  }
  const root = (base.origin + base.pathname).replace(/\/+$/, "");
  const urls = [
    `${root}/wp-json/wc/store/v1/cart`,
    `${root}/?rest_route=/wc/store/v1/cart`,
  ];
  const ua = g.userAgentSuffix
    ? `${USER_AGENT} ${g.userAgentSuffix}`
    : USER_AGENT;
  try {
    let res: Response | null = null;
    let restCode = "";
    for (let i = 0; i < urls.length; i++) {
      res = await d.fetch(urls[i], {
        method: "GET",
        redirect: "manual",
        signal: cancel
          ? AbortSignal.any([cancel, AbortSignal.timeout(g.timeoutMs)])
          : AbortSignal.timeout(g.timeoutMs),
        headers: { "user-agent": ua, accept: "application/json" },
      });
      if (i === 0 && res.status === 404) {
        restCode = await wpCode(res);
        if (restCode) break; // the REST server answered: no need to try ?rest_route= (a WAF may block that)
        continue; // plain permalinks: /wp-json/ is 404 but ?rest_route= works
      }
      if (
        i === 0 && res.status === 200 &&
        /text\/html/i.test(res.headers.get("content-type") ?? "")
      ) {
        await res.body?.cancel();
        continue; // a plugin serving HTML at /wp-json/: try ?rest_route=
      }
      break;
    }
    const r = res!;
    const http = r.status;
    // an answer a CDN or page cache served is old: it proves nothing either way, an error page included
    const cached = CACHE_HEADERS.some((h) =>
      /\b(hit|stale|updating)\b/i.test(r.headers.get(h) ?? "")
    );
    const broken = cached ? "cached" as const : "api-broken" as const;
    if (r.headers.has("cf-mitigated")) {
      await r.body?.cancel();
      return { status: "blocked", found: [], httpStatus: http, error: null }; // a Cloudflare challenge, whatever the status
    }
    if (http >= 300 && http < 400) {
      const loc = r.headers.get("location") ?? "";
      await r.body?.cancel();
      let same = false;
      try {
        same = new URL(loc, base).host === base.host;
      } catch { /* unreadable Location */ }
      return {
        status: "setup",
        found: [],
        httpStatus: http,
        error: same ? "redirect-same-origin" : "redirect-other-host",
      };
    }
    if (http === 404 || http === 401) {
      // rest_no_route = WordPress is up but the Store API is gone (WooCommerce off or crashed): the store cannot sell.
      // rest_not_logged_in on 401 = the store switched its REST API off.
      const code = restCode || (await wpCode(r));
      if (http === 404 && code === "rest_no_route") {
        return {
          status: broken,
          found: [],
          httpStatus: http,
          error: "store-api-not-found",
        };
      }
      if (
        http === 401 &&
        /^rest_(not_logged_in|forbidden|cannot_access)/.test(code)
      ) {
        return {
          status: "setup",
          found: [],
          httpStatus: http,
          error: "rest-disabled",
        };
      }
      if (http === 404) {
        return {
          status: "setup",
          found: [],
          httpStatus: http,
          error: "store-api-not-found",
        };
      }
      return { status: "blocked", found: [], httpStatus: http, error: null };
    }
    if (http === 403 || http === 429) {
      await r.body?.cancel();
      return { status: "blocked", found: [], httpStatus: http, error: null };
    }
    if (http >= 500) {
      await r.body?.cancel();
      return { status: broken, found: [], httpStatus: http, error: null };
    }
    const type = r.headers.get("content-type") ?? "";
    const text = await readCapped(r);
    if (text === null) {
      return {
        status: broken,
        found: [],
        httpStatus: http,
        error: "too-large",
      };
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      // PHP notices printed before the JSON (display_errors on) are noise, not an outage of the answer itself
      // the cart is always an object whose first key is quoted, so take from the first '{"' to the last '}'
      // (a notice may contain a brace, and a shutdown notice may follow the JSON)
      const at = /json/i.test(type) ? text.indexOf('{"') : -1;
      const end = text.lastIndexOf("}");
      try {
        if (at < 0 || end <= at) throw new Error("no JSON");
        json = JSON.parse(text.slice(at, end + 1));
      } catch {
        // an HTML page with a 200 (a bot challenge) means the monitor is blocked, not the store
        if (/text\/html/i.test(type)) {
          return {
            status: "blocked",
            found: [],
            httpStatus: http,
            error: null,
          };
        }
        return {
          status: broken,
          found: [],
          httpStatus: http,
          error: "not-json",
        };
      }
    }
    const pm = (json as { payment_methods?: unknown })?.payment_methods;
    if (!Array.isArray(pm)) {
      return {
        status: broken,
        found: [],
        httpStatus: http,
        error: "no-payment-methods",
      };
    }
    const found = sortU(
      pm.filter((x): x is string => typeof x === "string" && GATEWAY.test(x)),
    ).slice(0, MAX_GATEWAYS);
    return {
      status: cached ? "cached" : "pass",
      found,
      httpStatus: http,
      error: null,
    };
  } catch (e) {
    cancel?.throwIfAborted(); // a cancelled run is not a store failure
    // a timeout or a reset while connecting or while the body streams in
    return {
      status: "unreachable",
      found: [],
      httpStatus: null,
      error: errorCode(e),
    };
  }
}

/**
 * Status precedence: broken > cached (an old answer proves nothing either way; a cached cart keeps its lists, a cached
 * error page has none) > missing > warnings > pass.
 */
export function grade(
  s: Store,
  p: Probe,
): Pick<Result, "status" | "missing" | "missingOptional" | "extra"> {
  const exp = sortU(s.expectedGateways);
  const opt = sortU(s.optionalGateways);
  const cachedError = p.status === "cached" &&
    (p.error !== null || (p.httpStatus ?? 0) >= 300);
  if ((p.status !== "pass" && p.status !== "cached") || cachedError) {
    return { status: p.status, missing: [], missingOptional: [], extra: [] };
  }
  const missing = exp.filter((x) => !p.found.includes(x));
  const missingOptional = opt.filter((x) => !p.found.includes(x));
  const extra = p.found.filter((x) => !exp.includes(x) && !opt.includes(x));
  const status: Status = p.status === "cached"
    ? "cached"
    : missing.length
    ? "gateway-missing"
    : missingOptional.length
    ? "optional-missing"
    : extra.length
    ? "extra-gateway"
    : "pass";
  return { status, missing, missingOptional, extra };
}

/** Checks one store, with one retry for a real failure, and returns its result. */
export async function checkStore(
  g: GlobalArgs,
  s: Store,
  d: Deps,
  cancel?: AbortSignal,
): Promise<Result> {
  let attempts = 0;
  let started = d.now().getTime();
  let p = await probeOnce(g, s, d, cancel);
  let graded = grade(s, p);
  attempts = 1;
  // only real failures are retried; a retry that cannot measure (blocked, cached) keeps the failure it saw first
  if (measure(graded.status) === "not-available" && g.retryDelayMs > 0) {
    cancel?.throwIfAborted();
    await d.sleep(g.retryDelayMs, cancel);
    attempts = 2;
    started = d.now().getTime();
    const p2 = await probeOnce(g, s, d, cancel);
    const g2 = grade(s, p2);
    if (measure(g2.status) !== "not-measured") {
      p = p2;
      graded = g2;
    }
  }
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

/** Runs `fn` over `items` with at most `n` at a time, keeping the input order; starts nothing new once `cancel` aborts. */
export async function pool<T, R>(
  items: T[],
  n: number,
  fn: (t: T) => Promise<R>,
  cancel?: AbortSignal,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(n, items.length) },
    async () => {
      while (next < items.length && !cancel?.aborted) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

/** Adds one result to its store's rolling daily counts (UTC days, newest last, at most DAILY_KEEP days). */
export function rollUp(prev: Daily | null, r: Result): Daily {
  const date = r.checkedAt.slice(0, 10);
  const days = (prev?.days ?? []).filter((x) => x.date !== date);
  const today = prev?.days.find((x) => x.date === date) ??
    { date, runs: 0, available: 0, notAvailable: 0, notMeasured: 0 };
  const m = measure(r.status);
  const t = {
    ...today,
    runs: today.runs + 1,
    available: today.available + (m === "available" ? 1 : 0),
    notAvailable: today.notAvailable + (m === "not-available" ? 1 : 0),
    notMeasured: today.notMeasured + (m === "not-measured" ? 1 : 0),
  };
  return {
    key: r.key,
    label: r.label,
    runner: r.runner,
    days: [...days, t].sort((a, b) => a.date.localeCompare(b.date)).slice(
      -DAILY_KEEP,
    ),
  };
}

// ---------- swamp wiring ----------

type Ctx = {
  globalArgs: GlobalArgs;
  /** Aborts when the run is cancelled. */
  signal?: AbortSignal;
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

/**
 * A and AAAA answers together. One type failing while the other answers is fine (broken IPv6 DNS is common); "no
 * record" is empty; only when nothing answers and a real failure happened does it throw (a DNS failure).
 */
export async function resolveBoth(
  lookup: (t: "A" | "AAAA") => Promise<string[]>,
  isNoRecord: (e: unknown) => boolean,
): Promise<string[]> {
  const settled = await Promise.allSettled(
    (["A", "AAAA"] as const).map((t) => lookup(t)),
  );
  const out: string[] = [];
  let failure: unknown = null;
  for (const r of settled) {
    if (r.status === "fulfilled") out.push(...r.value);
    else if (!isNoRecord(r.reason)) failure = r.reason;
  }
  if (!out.length && failure) throw failure;
  return out;
}

/** The real network, DNS and clock. */
export const realDeps: Deps = {
  fetch: (url, init) => fetch(url, init),
  resolve: (host, timeoutMs, cancel) =>
    resolveBoth(
      (t) =>
        Deno.resolveDns(host, t, {
          signal: cancel
            ? AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs),
        }),
      (e) => e instanceof Deno.errors.NotFound,
    ),
  sleep: (ms, cancel) =>
    new Promise((resolve, reject) => {
      if (cancel?.aborted) return reject(cancel.reason);
      const timer = setTimeout(() => {
        cancel?.removeEventListener("abort", stop);
        resolve();
      }, ms);
      const stop = () => {
        clearTimeout(timer);
        reject(cancel!.reason);
      };
      cancel?.addEventListener("abort", stop, { once: true });
    }),
  now: () => new Date(),
};

/**
 * Checks every store and writes each result and daily roll-up. A cancelled run stops at once and writes nothing: a
 * cancel is not a store failure, so it never becomes an "unreachable" result.
 */
export async function runCheck(
  ctx: Ctx,
  d: Deps,
): Promise<{ results: Result[]; handles: { name: string }[] }> {
  const g = GlobalArgsSchema.parse(ctx.globalArgs);
  const cancel = ctx.signal;
  const results = await pool(
    g.stores,
    g.concurrency,
    async (s): Promise<Result> => {
      try {
        return await checkStore(g, s, d, cancel);
      } catch (e) {
        cancel?.throwIfAborted();
        return {
          key: s.key,
          label: s.label ?? null,
          runner: g.runner,
          status: "unreachable",
          found: [],
          missing: [],
          missingOptional: [],
          extra: [],
          httpStatus: null,
          ms: 0,
          attempts: 1,
          error: errorCode(e),
          checkedAt: d.now().toISOString(),
        };
      }
    },
    cancel,
  );
  cancel?.throwIfAborted();
  const handles: { name: string }[] = [];
  for (const r of results) {
    ctx.logger.info(
      "{key}: {status} found {found} missing {missing} extra {extra}",
      {
        key: r.key,
        status: r.status,
        found: (r.found.slice(0, 10).join(",") +
          (r.found.length > 10 ? ",…" : "")) || "-",
        missing: r.missing.join(",") || "-",
        extra: r.extra.join(",") || "-",
      },
    );
    handles.push(
      await ctx.writeResource(
        "result",
        `result-${r.key}`,
        ResultSchema.parse(r) as unknown as Record<string, unknown>,
      ),
    );
    const name = `daily-${r.key}--${r.runner}`; // "--" never appears in a slug, so names cannot collide
    const raw = await ctx.readResource(name);
    const prev = raw ? DailySchema.safeParse(raw) : null;
    handles.push(
      await ctx.writeResource(
        "daily",
        name,
        rollUp(prev?.success ? prev.data : null, r) as unknown as Record<
          string,
          unknown
        >,
      ),
    );
  }
  return { results, handles };
}

/** The swamp model: type @jayr/woo-checkout-watch with the read-only `check` method. */
export const model = {
  type: "@jayr/woo-checkout-watch",
  // A string literal on purpose: the registry catalog only lists a model whose version is written out here. A test
  // keeps it equal to VERSION and the manifest.
  version: "2026.11.27.2",
  upgrades: [
    {
      toVersion: "2026.11.27.1",
      description:
        "No schema change: wording of the README, SECURITY.md and descriptions only",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.27.2",
      description:
        "No schema change: a cancelled run stops at once and writes nothing; a cached error page is not measured; the report skips malformed records",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        "One store's latest check (named result-<key>): status, gateway ids found / missing / extra, HTTP status, timing (no URL, no body)",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: "60d",
    },
    daily: {
      description:
        "One store's rolling daily counts per runner (named daily-<key>--<runner>), for the pass-rate report",
      schema: DailySchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    check: {
      description:
        "Read-only: normally one anonymous GET to each store's Store API cart (at most four with the permalink fallback and one retry); compares the payment methods offered with the expected ones. Never adds to a cart, never pays",
      arguments: z.object({}),
      execute: async (_args: unknown, ctx: Ctx) => {
        const r = await runCheck(ctx, realDeps);
        return { dataHandles: r.handles };
      },
    },
  },
};
