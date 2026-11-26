# Security

This extension makes anonymous requests to the WooCommerce stores you configure. It needs no secret.

## Reporting a problem

Please do not open a public issue for a security problem. Use GitHub's private report form:
https://github.com/jarutosurano/swamp-extensions/security/advisories/new

Say which version (it is in the manifest and in `swamp extension` output), what you saw and how to reproduce it. Never
paste a store's private details into a report. You should get a first answer within a week.

## What it is allowed to do

The README section "What it does on your machine" lists everything it sends and where. It only sends GET requests to
the configured stores' Store API cart route, over https, never follows redirects, refuses private addresses, and reads
at most 1 MB per answer. The private-address check is best effort: it runs on the DNS answer just before the request, and https
certificate checks are what stop a DNS-rebinding trick from reading an internal service. It never adds to a cart, never calls checkout and never pays. Anything outside that is a bug
worth reporting.

## Supported versions

Only the latest published version receives fixes. Reports about older versions are still welcome: say which one.
