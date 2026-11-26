# @jayr/woo-checkout-watch

Find out when a WooCommerce store stops offering a payment option, before your shoppers tell you.

`check` asks each store's public Store API which payment methods its checkout offers, and compares them with the ones
you expect. It looks from outside, the way a shopper's browser does, with one anonymous request per store.

This is an independent extension. It is not made or supported by WooCommerce or Automattic.

## What it catches, and what it does not

| Catches | Does not catch |
| --- | --- |
| A gateway plugin switched off, crashed or dropped by an update | Wrong or revoked API keys (the gateway is still listed) |
| A gateway you did not expect switched on (e.g. cash on delivery) | A broken webhook, so orders stay pending |
| The Store API itself broken (5xx, not JSON) | Card declines, fraud rules |
| | A payment form that does not render (JavaScript, CSP) |

So it tells you that payment options are **offered**, not that payments **go through**. Pair it with a check on real
orders (failed or stuck orders with nothing paid) to cover the rest.

## Methods

| Method | What it does |
| --- | --- |
| `check` | One GET per store to `/wp-json/wc/store/v1/cart` (or `/?rest_route=/wc/store/v1/cart` on plain permalinks). A store that fails (gateway missing, Store API broken, unreachable) is checked once more after `retryDelayMs` (90 s) in the same run. Writes a `result` resource per store and a small `daily-<store>--<runner>` roll-up for the report. The run itself only fails on a bad configuration: one red store is data, not a crash. |

Report `@jayr/woo-checkout-pass-rate` gives per store the share of measured checks in the last 30 days in which every
expected payment option was offered. It is not run by default (see "Use").

## Statuses

| Status | Meaning | Counts in the pass rate as |
| --- | --- | --- |
| `pass` | Every expected gateway offered | available |
| `optional-missing` | Only an optional gateway (e.g. buy now, pay later) is missing | available |
| `extra-gateway` | A gateway you did not list is offered | available |
| `gateway-missing` | An expected gateway is gone | **not available** |
| `api-broken` | 5xx, not JSON, no `payment_methods`, an answer over 1 MB, or WordPress up but the Store API route gone (WooCommerce off or crashed) | **not available** |
| `unreachable` | DNS, TLS, timeout or connection error | **not available** |
| `blocked` | 401, 403, 429 or a bot-challenge page: your monitor is blocked, not the store | not measured |
| `cached` | A cache answered (`cf-cache-status`, `x-cache`, `x-proxy-cache` or a host's own cache header says HIT) | not measured |
| `setup` | No WordPress REST answer at all, the store switched its REST API off, a redirect, or a host name that resolves to a private address | not measured |

## Set up

```bash
swamp extension pull @jayr/woo-checkout-watch
```

```yaml
type: '@jayr/woo-checkout-watch'
name: my-stores
globalArguments:
  runner: office-mac
  stores:
    - key: shop-1
      label: Shop One
      url: https://shop.example.com
      expectedGateways: [stripe, ppcp-gateway]
      optionalGateways: [afterpay]
```

Take `expectedGateways` from a first run: the list a store offers can depend on the country of the machine that asks
(Afterpay, Klarna, currency switchers). If you move the checks to another machine, set a new `runner` name and take the
list again. Gateway ids that do not look like ids (letters, digits and `_.:-`, up to 60 characters) are left out of
`found`.

## Use

```bash
swamp behavior run my-stores check                                         # check every store
swamp data get my-stores result-shop-1 --json                              # one store's latest result
swamp behavior run my-stores check --report @jayr/woo-checkout-pass-rate   # check, then the 30-day pass rate
```

Run `check` as often as you like from a schedule. A failing store (gateway missing, Store API broken, unreachable) is
checked once more after `retryDelayMs` in the same run, so one run can take up to about 4 minutes per failing store
divided by `concurrency`. `ms` in a result is the time of the last attempt.

## What it does on your machine

- It talks only to the store URLs you configure, over **https**, with a fixed user agent
  (`swamp-woo-checkout-watch (+https://github.com/jarutosurano/swamp-extensions)`, plus your optional suffix) and the
  headers `accept: application/json` and `cache-control: no-cache`. No cookie, no token, no body.
- IP addresses, `localhost`, `.local` and `.internal` names are refused as store URLs, and so is a host name that
  resolves to a private, loopback or link-local address at check time (IPv6 forms that carry an IPv4 address included).
  https certificate checks stop a DNS-rebinding trick from reading an internal service.
- It never follows a redirect, and reads at most 1 MB of an answer.
- It reads no local file, needs no secret and starts no other program.

## Side effects on the store

In WooCommerce core, an anonymous empty-cart read keeps no session and sets no cookie. It runs no add-to-cart hooks, so
ad-tracking plugins (Meta, PixelYourSite) and abandoned-cart tools see nothing. Two things can still happen: with the
store's default customer location set to "Geolocate", WooCommerce may look up and cache the monitor's IP, and plugins
hooked on cart totals still run. Some security plugins log the request (Wordfence Live Traffic). Try it on a staging
copy first if you are unsure.

## What is stored

Per store: status, the gateway ids found / missing / extra, the HTTP status, the time taken, the number of attempts, a
fixed error code and the time of the check. Never the URL, the answer body, cookies, or the Cart-Token and Nonce
headers the store sends back, and never raw error text.

## Licence

MIT. See `LICENSE`.
