# @jayr/woo-checkout-watch

Find out when a WooCommerce store stops offering a payment option, before your shoppers tell you.

`check` asks each store's public Store API which payment methods its checkout offers, and compares them with the ones
you expect. It looks from outside, the way a shopper's browser does, with anonymous read-only requests.

This is an independent extension. It is not made or supported by WooCommerce or Automattic.

Only check stores you run or are allowed to monitor.

## What it catches, and what it does not

| Catches | Does not catch |
| --- | --- |
| A gateway plugin switched off, crashed or dropped by an update | Wrong or revoked API keys (the gateway is still listed) |
| A gateway you did not expect switched on (e.g. cash on delivery) | A broken webhook, so orders stay pending |
| WooCommerce switched off or crashed while WordPress still answers | Card declines, fraud rules |
| The Store API itself broken (5xx, not JSON) | A payment form that does not render (JavaScript, CSP) |
| | A store in WooCommerce "Coming soon" or a maintenance mode that still lets the REST API through |

So it tells you that payment options are **offered**, not that payments **go through**. Pair it with a check on real
orders (failed or stuck orders with nothing paid) to cover the rest.

## Requirements

- swamp with extension support, and network access (https and DNS) from the machine that runs the checks.
- No secret and no account: the Store API cart is public. The only dependency is `zod` (pinned).

## Set up

```bash
swamp extension pull @jayr/woo-checkout-watch
swamp behavior create @jayr/woo-checkout-watch my-stores
swamp behavior edit my-stores
```

Fill in the global arguments, for example:

```yaml
globalArguments:
  runner: my-laptop
  stores:
    - key: shop-1
      label: Shop One
      url: https://shop.example.com
      expectedGateways: [stripe]
```

```bash
swamp behavior validate my-stores
```

Start with your best guess for `expectedGateways`, run `check` once, then copy the ids it reports under `found` into
`expectedGateways` (and any that come and go, such as buy-now-pay-later, into `optionalGateways`). The list a store
offers can depend on the country of the machine that asks (Afterpay, Klarna, currency switchers): if you move the checks
to another machine, give it a new `runner` name and take the list again. Ids that do not look like gateway ids (letters,
digits and `_.:-`, up to 60 characters, at most 50 per store) are left out of `found`.

## Use

```bash
swamp behavior run my-stores check
swamp data query 'modelName == "my-stores" && name == "result-shop-1"' --select content
```

To get the 30-day pass rate, add the report to the definition once:

```yaml
reports:
  require:
    - "@jayr/woo-checkout-pass-rate"
```

Then every `check` also runs the report and stores its output, and you read the latest one with:

```bash
swamp report get @jayr/woo-checkout-pass-rate --behavior my-stores
```

To run it on a schedule, put the method in a swamp workflow with a `trigger: schedule:` (cron). Every 15 to 60 minutes
is plenty.

## Methods

| Method | What it does |
| --- | --- |
| `check` | For each store, a GET to `/wp-json/wc/store/v1/cart`, plus one to `/?rest_route=/wc/store/v1/cart` when the first is 404 without a WordPress answer or HTML (plain permalinks). A store that fails (gateway missing, Store API broken, unreachable) is checked once more after `retryDelayMs` (90 s) in the same run, so a store can see up to four requests per run. Writes `result-<store>` and a small `daily-<store>--<runner>` roll-up for the report. The run only fails on a bad configuration: one red store is data, not a crash. A run cancelled while its stores are being checked stops at once (the open request, the DNS lookup or the retry wait) and writes no result, so a cancel never counts against a store. |

Report `@jayr/woo-checkout-pass-rate`: per store, the share of measured checks in the last 30 days in which every
expected payment option was offered. A daily record that is not shaped the way `check` writes it is skipped.

A failing store can make a run take up to about 4 minutes longer, divided by `concurrency`. `ms` in a result is the
time of the last attempt.

## Statuses

| Status | Meaning | Counts in the pass rate as |
| --- | --- | --- |
| `pass` | Every expected gateway offered | available |
| `optional-missing` | Only an optional gateway (e.g. buy now, pay later) is missing | available |
| `extra-gateway` | A gateway you did not list is offered | available |
| `gateway-missing` | An expected gateway is gone | **not available** |
| `api-broken` | 5xx, not JSON, no `payment_methods`, an answer over 1 MB, or WordPress up but the Store API route gone (WooCommerce off or crashed), when the answer did not come from a cache | **not available** |
| `unreachable` | DNS, TLS, timeout or connection error (also while the answer streams in) | **not available** |
| `blocked` | 401, 403, 429, a bot challenge (Cloudflare `cf-mitigated`) or an HTML page: your monitor is blocked, not the store | not measured |
| `cached` | A CDN or page cache answered (`cf-cache-status`, `x-cache`, `x-litespeed-cache` and similar say HIT, STALE or UPDATING). A cached cart keeps its gateway lists; a cached error page (5xx, the Store API route gone, not the cart) keeps its HTTP status and error code but claims no gateway lists | not measured |
| `setup` | No WordPress REST answer at all, the store switched its REST API off, a redirect, or a host name that resolves to a private address | not measured |

When a retry cannot measure (blocked or cached), the failure seen first is kept.

## What it does on your machine

- It talks only to the store URLs you configure, over **https**, with a fixed user agent
  (`swamp-woo-checkout-watch (+https://github.com/jarutosurano/swamp-extensions)`, plus your optional suffix) and the
  header `accept: application/json`. No cookie, no token, no body.
- IP addresses, `localhost`, `.local` and `.internal` names are refused as store URLs, and so is a host name that
  resolves to a private, loopback or link-local address at check time (IPv6 forms that carry an IPv4 address
  included). The check is best effort, not a network boundary: the request resolves the name again. https certificate
  checks then only accept a server holding a valid certificate for the store's name, which defeats the usual
  DNS-rebinding trick; a connection attempt to an internal port 443 can still happen. Restrict outbound traffic if the
  runner must not reach a private network.
- It never follows a redirect, and reads at most 1 MB of an answer.
- It reads no local file, needs no secret and starts no other program.

## Side effects on the store

In WooCommerce core, an anonymous empty-cart read keeps no session and sets no cookie. No item is added and no checkout
request is made, so tracking and abandoned-cart tools that listen to add-to-cart or checkout hooks are not triggered.
Installed plugins can still see the request: with the store's default customer location set to "Geolocate",
WooCommerce may look up and cache the monitor's IP, plugins hooked on REST requests or cart totals still run, and
some security plugins log the request (Wordfence Live Traffic). Try it on a staging copy first if you are unsure.

## What is stored

Per store: the store `key`, its optional `label` and the `runner` name you set, status, the gateway ids found /
missing / extra, the HTTP status, the time taken, the number of attempts, a fixed error code and the time of the
check; plus a small daily roll-up of counts per store and runner, which the report reads. Results never hold the
URL (it stays in your configuration), the answer body, cookies, the Cart-Token and Nonce headers the store sends
back, or raw error text. Keys, labels and runner names are yours: keep them neutral if the results or report could
be seen by others.

## License

MIT. See `LICENSE`.
