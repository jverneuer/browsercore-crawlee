# @browsercore/crawlee

[![npm version](https://img.shields.io/npm/v/@browsercore/crawlee)](https://www.npmjs.com/package/@browsercore/crawlee)
[![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-crawlee/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-crawlee/actions/workflows/ci.yml)

`@browsercore/crawlee` is a Crawlee HTTP client (`BrowsersmithHttpClient`) that routes every crawler request through browsersmith's browser-identical TLS + HTTP/2 fingerprint stack (the JA3/JA4 ClientHello, HTTP/2 SETTINGS frame order and header casing a real Chrome or Firefox emits), plus HTTP CONNECT and SOCKS5 proxying, with zero native dependencies. It plugs into any `@crawlee/http-client`-based crawler (`CheerioCrawler`, `HttpCrawler`, `BasicCrawler`, …) via the standard `httpClient` option.

Crawlee keeps everything it is good at (queues, retries, sessions, autoscaling concurrency); this package owns the wire.

## Install

```bash
npm install @browsercore/crawlee
npm install crawlee        # peer: @crawlee/http-client >= 4.0.0-rc.0
```

## Quick usage

```ts
import { CheerioCrawler } from "crawlee";
import { BrowsersmithHttpClient } from "@browsercore/crawlee";

const crawler = new CheerioCrawler({
    httpClient: new BrowsersmithHttpClient(),
    async requestHandler({ $, request }) {
        console.log(request.url, "→", $("title").text());
    },
});

await crawler.run(["https://books.toscrape.com/"]);
```

Without a session fingerprint, each request completes a real TLS handshake with the `chrome-140` fingerprint. Pass Bot Check, whoami.freesample.io-style probes, or your own JA3 collector and the connection looks like Chrome 140 on the wire.

### Proxy rotation

Crawlee's `ProxyConfiguration` works as-is: each session's proxy URL reaches the client and is dialed through browsersmith's own HTTP CONNECT / SOCKS5 tunnel (no `https-proxy-agent`, no native modules).

```ts
import { CheerioCrawler } from "crawlee";
import { BrowsersmithHttpClient } from "@browsercore/crawlee";

const crawler = new CheerioCrawler({
    httpClient: new BrowsersmithHttpClient(),
    proxyUrls: [
        "socks5://user:pass@proxy1.example.com:1080",
        "socks5h://proxy2.example.com:1080", // remote DNS
        "http://user:pass@proxy3.example.com:8080",
    ],
    // Each session keeps its own exit IP AND its own TLS fingerprint for the
    // life of the session: identity and wire look stay coherent.
    maxConcurrency: 10,
    async requestHandler({ $ }) { /* ... */ },
});
```

Accepted proxy schemes: `http` (CONNECT), `socks5` (client-side DNS), `socks5h` (proxy-side DNS). An `https://` proxy scheme throws a typed `ProxyConfigError` naming the scheme. TLS-to-the-proxy is not supported by the underlying stack.

### Profile selection

```ts
import { BrowsersmithHttpClient } from "@browsercore/crawlee";

// Pin one profile for every request (wins over session fingerprints):
new BrowsersmithHttpClient({ profile: "firefox-128" });

// Or follow each session's fingerprint (default "auto"):
//   fingerprint.browser "firefox" → firefox-128
//   fingerprint.browser "safari" → safari-18
//   "chrome" / "edge" / no fingerprint → chrome-140
new BrowsersmithHttpClient({ profile: "auto" });
```

This mirrors `ImpitHttpClient`'s override precedence: an explicit profile wins over the session, and Chromium-based families collapse onto Chrome. Any profile id in the browsersmith registry is accepted (`safari-18`, `edge-128`, …) and is validated at construction with the registry's own typed error.

### Certificate verification (`tls`)

```ts
import { BrowsersmithHttpClient } from "@browsercore/crawlee";

// Trust a private CA (raw DER root certificates, e.g. via @browsercore/tls
// pemToDer): every connection the client dials verifies against it:
new BrowsersmithHttpClient({ tls: { trustAnchors: [derOfPrivateRoot] } });

// Skip certificate validation for targets that present self-signed certs:
new BrowsersmithHttpClient({ tls: { certificateVerification: "none" } });

// Full policy: the verification mode plus its sub-policy:
new BrowsersmithHttpClient({
    tls: { certificateVerification: "custom", certificatePolicy: { trustAnchors: [der] } },
});
```

`tls` is a `TlsPolicy` (`{ certificateVerification?, certificatePolicy?, trustAnchors? }`), the certificate-policy surface the underlying stack documents. It applies to every request the client sends: direct requests, redirect hops, and proxied tunnels alike. Verification is ON by default. With no `certificateVerification`, every TLS connection is verified Chrome-style against the platform's root store (Node's bundled Mozilla root store plus any `NODE_EXTRA_CA_CERTS` additions, supplied by browsersmith's Node platform through `platform.trust.rootStore()`) or against the anchors you supply. `certificateVerification` has three modes, plus absent:

- **absent** (the default): Chrome-style verification against the platform root store or the supplied anchors: hostname matching per Chrome 140, the signature-algorithm sweep, and anchored path validation with every sub-policy pinned at its Chrome value.
- **`"none"`**: skips every certificate check.
- **`"chrome"`**: full Chrome-style validation: hostname matching per Chrome 140, the signature-algorithm sweep, and anchored path validation with every sub-policy pinned at its Chrome value. Anchors come from `tls.trustAnchors` or the platform root store; a non-empty `certificatePolicy` beside `"chrome"` is rejected by the TLS layer.
- **`"custom"`**: the same engine as `"chrome"` with the same defaults, each sub-policy overridable through `certificatePolicy`.

Anchors are raw DER root certificates as `Uint8Array`s, taken from `tls.trustAnchors`, or in `"custom"` mode from `tls.certificatePolicy.trustAnchors` (setting both is a conflict the TLS layer rejects with its typed `TlsOptionsError`), else the platform root store (`platform.trust.rootStore()`, which serves Node's bundled Mozilla root store plus any `NODE_EXTRA_CA_CERTS` additions, so the default verifies real origins with no caller configuration). Both verifying modes accept `tls.trustAnchors`; `"custom"` may instead carry them inside `certificatePolicy`. A verifying mode with no anchor source anywhere (no caller-supplied anchors and a platform without a root store) fails with the stack's typed `FetchConfigError` at client creation, before any I/O.

What this package validates at construction, with a typed `InvalidTlsPolicyError` before any I/O: the keys of the `tls` object (a key outside the policy surface, such as a fingerprint-owning field like `profile`, cipher suites, or ALPN, throws; those stay owned by the browser profile), the `certificateVerification` value, the anchor entries (each must be a non-empty raw-DER `Uint8Array`), and the `"none"`-beside-`trustAnchors` contradiction. Keys inside `certificatePolicy` are not validated by this package: the TLS layer validates the known `CertificatePolicy` fields when the connection is dialed (a known field with a bad value fails the dial with a typed `TlsOptionsError`), while unknown keys inside `certificatePolicy` are ignored silently; pass only documented fields. The stored policy is a frozen copy: mutating the caller's object or buffers afterwards never changes what later connections verify.

`tls` is distinct from `ignoreTlsErrors`: that flag is not supported and raises `IgnoreTlsErrorsUnsupportedError`; certificate policy is steered with the `tls` option (`certificateVerification`: `"none"` | `"chrome"` | `"custom"`).

## The contract

`BrowsersmithHttpClient` extends `@crawlee/http-client`'s `BaseHttpClient`, whose concrete `sendRequest` owns redirect handling (manual-mode loop, 10-hop cap, 301/302-POST→GET and 303 semantics, cross-origin credential stripping) and cookie interchange (session jar → `cookie` header per hop; response `Set-Cookie` → jar). This package implements the single abstract primitive, `fetch`, mapping the `CustomFetchOptions` the base hands in:

| Option | Mapping |
| --- | --- |
| `proxyUrl` | `parseProxyUrl` → browsersmith's tunnel (`http` / `socks5` / `socks5h`; `https` scheme → typed `ProxyConfigError` naming the scheme) |
| `fingerprint.browser` | profile: `firefox` → `firefox-128`, `safari` → `safari-18`, `chrome`/`edge`/missing → `chrome-140`; an explicit `profile` option wins |
| `cookieJar` | not forwarded. Crawlee's async jar and browsersmith's sync jar are incompatible objects, so cookies interchange as HTTP headers (see below) |
| `ignoreTlsErrors` | unsupported: raises typed `IgnoreTlsErrorsUnsupportedError`; certificate policy is set with the `tls` option (`certificateVerification`: `"none"` | `"chrome"` | `"custom"`) |
| `signal` | forwarded; the signal owns the deadline (the wall-clock timer is set past any practical crawl length, mirroring impit's `timeout: null` signal mode) |

**Cookie interop strategy** (mirroring the impit-client division of labor): Crawlee's `BaseHttpClient` applies the session jar to the request's `cookie` header before the request reaches this client, and the header is forwarded verbatim. On the response side, the underlying fetch exposes every wire `Set-Cookie` via `fetchResponse.getSetCookie()`; the wrapper rebuilds WHATWG `Headers` from the pair list (duplicates preserved), so `BaseHttpClient` harvests **all** of them into the session jar. Multi-cookie responses land with full fidelity, no side channel. The client-level jar handed to browsersmith is an `InertCookieJar`: browsersmith's own cookie engine stays out of the cookie path (its default jar would otherwise store response cookies and overwrite the header Crawlee's session applied on subsequent requests).

**Response fidelity**: the wrapper (`ResponseWithUrl`) preserves status, status text, final URL, all headers (every `Set-Cookie` value in wire order), and the fully decompressed body, so redirect resolution and cookie harvesting see exactly what the wire produced.

One browsersmith `FetchClient` per client instance; no additional queuing. Crawlee owns concurrency.

## Public API

| Export | Kind | Purpose |
| --- | --- | --- |
| `BrowsersmithHttpClient` | class | The Crawlee HTTP client (extends `BaseHttpClient`); call `close()` when done to release browsersmith's pooled connections |
| `BrowsersmithHttpClientOptions` | interface | `profile` (`ProfileId \| "auto"`, default `"auto"`), `tls` (certificate-policy surface; see "Certificate verification" above), `timeoutMs` (default: browsersmith's 30 000 ms), `maxRedirects` (default 20; only in play when redirect following is delegated to browsersmith, i.e. a direct `fetch` with `redirect: "follow"`), `ignoreTlsErrors`, `logger`, `platform` (default: browsersmith's Node singleton), `transportFactory` |
| `ProfileSelection` | type alias | `ProfileId \| "auto"` |
| `TlsPolicy` | type alias | Re-exported from `@browsercore/fetch`: the `tls` option's certificate-policy surface (`certificateVerification` / `certificatePolicy` / `trustAnchors`) |
| `InertCookieJar` | class | The stateless jar handed to browsersmith, keeping its cookie engine out of Crawlee's cookie path |
| `resolveProfileId()` | function | Pure fingerprint → profile mapping |
| `resolveTlsPolicyOption()` | function | Pure `tls` option resolution: validation + the frozen copy that reaches the underlying client |
| `toCrawleeResponse()` | function | FetchResponse → `ResponseWithUrl` wrapping |
| `BrowsersmithHttpClientError` | class | Base typed error (`kind` + `details` + `cause`) |
| `IgnoreTlsErrorsUnsupportedError` | class | `ignoreTlsErrors` requested: the flag is unsupported; use the `tls` option to control certificate policy |
| `InvalidTlsPolicyError` | class | Malformed `tls` option: foreign key, invalid `certificateVerification` value, malformed trust anchors, or `"none"` beside anchors |
| `UnsupportedHttpMethodError` | class | Method outside GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS |
| `FetchError`, `FetchProxyError`, `FetchTimeoutError`, `RedirectError`, `ProtocolError`, `ProxyConfigError`, `UnknownProfileError` | classes | Re-exported underlying-stack errors, so you can match without importing browsersmith directly |

## Limitations

- **No `http://` origins on the real dial (tracked in #13).** browsersmith always negotiates TLS (real path: TCP → TLS → ALPN h2/http1.1). Plain-HTTP targets need the `transportFactory` test seam (see the options docs); the seam speaks HTTP/1.1 to whatever transport you inject.
- **`ignoreTlsErrors` is a typed error, not a silent downgrade.** The flag is not supported and is rejected with `IgnoreTlsErrorsUnsupportedError`; certificate policy, including skipping validation, is controlled with the `tls` option (`certificateVerification`: `"none"` | `"chrome"` | `"custom"`, see "Certificate verification"). Use `ImpitHttpClient` if you need MITM support.
- **`https://` proxy scheme unsupported (tracked in #12).** Tunneling through a TLS-encrypted proxy is not modeled by the underlying stack (`http` CONNECT, `socks5`, `socks5h` are); the scheme is rejected with a typed `ProxyConfigError` naming it.
- **Supported methods**: GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS (browsersmith's `FetchMethod` union); anything else throws `UnsupportedHttpMethodError` instead of sending an unvalidated wire method.

## Verification

Three layers prove the two properties this package exists for (*behaves like crawlee's stock HTTP clients* and *the wire fingerprint stays browser-identical*), and both are wired into CI as merge gates.

### Layer 1: conformance suite (`tests/conformance/`, offline, in CI)

Local `node:http` fixture servers drive a real `CheerioCrawler` and direct `sendRequest` calls through `BrowsersmithHttpClient`, with a twin test using crawlee's stock `FetchHttpClient` (undici) against the same fixture for every scenario. A scenario passes when both clients produce the same observable behavior (status, body, redirect chain, cookie-jar contents); that equivalence is the evidence. The matrix mirrors crawlee's own `BaseHttpClient` contract tests (Apache-2.0; scenario origins cited per file):

| Scenario | Stock-client twin |
| --- | --- |
| 301/302/303/307/308 semantics (incl. 303 POST→GET + body drop, non-POST body replay, multi-hop chains) | yes |
| Cross-origin redirect credential stripping; same-origin credentials kept | yes |
| Cookie interop both directions: jar → `cookie` header, multi `Set-Cookie` → jar (getSetCookie path), merge precedence, redirect-hop jar updates | yes |
| Timeout + AbortSignal abort (pre-aborted, mid-request, timeoutMillis) | yes |
| Connection-refused → crawler-classified retryable error + clean final failure | yes |
| HEAD requests | yes |
| Keep-alive reuse across sequential requests | yes |
| gzip/br round-trip | yes, both directions, through the transport seam (see note) |
| `proxyUrl` mapping: `http` CONNECT + `socks5h` through local in-process proxies; bad scheme → typed `ProxyConfigError` | n/a (`FetchHttpClient` documents itself as not supporting proxying) |
| End-to-end `CheerioCrawler` redirect chains + session-cookie carry | yes |

> **gzip note:** the transport seam's HTTP/1.1 branch threads the platform decompression provider, so a compressed response through the seam decompresses like any other response. The offline gzip/br twins above therefore prove response-side decompression for browsersmith on the same fixtures as the stock client, and the live integration suite keeps proving it on the real TLS path.

Run: `npm test` (fully offline and deterministic: the crawler scenarios use in-memory storage and isolated session pools).

### Layer 2: fingerprint parity (offline in CI + a one-request live gate in CI)

- **Offline** (`tests/fingerprint-parity.test.ts`, part of `npm test`): drives the real client dial (`createClient`, chrome-140) against a capturing TCP sink and asserts the captured ClientHello hashes to the exact real-Chrome golden JA4 `t13d1516h2_8daaf6152771_d8a2da3f94cd`, plus the extension set, SNI and ALPN; and drives the real HTTP/2 connection stack over an in-memory transport asserting the Akamai h2 golden `1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p` piece by piece: SETTINGS bytes and order, connection WINDOW_UPDATE 15663105, HEADERS flags `0x25` + priority block, pseudo-header order `m,a,s,p`, no `host` field, `priority: u=0, i`, profile-driven `accept-encoding`.
- **Live** (`tests/fingerprint-parity.live.test.ts`, CI step after the unit suite): one request per run to `https://tls.peet.ws/api/all` (the fingerprint echo oracle) through a real `BrowsersmithHttpClient` dial, asserting the oracle reports exactly the golden JA4 and the golden Akamai h2 string. No prefix matching, no tail drift. One retry on failure (≤2 requests per CI run, polite usage). A mismatch means the wire fingerprint is not browser-identical and blocks the merge.

Run locally: `npm run test:fingerprint-live` (or `FINGERPRINT_LIVE=1` / `BROWSERSMITH_CRAWLEE_LIVE=1`).

### Layer 3: blocking canary (`tests/blocking-canary.live.test.ts`, NOT in CI)

A runnable comparison artifact for manual/scheduled runs: two requests to `tls.peet.ws/api/all`, one through Node's default client (`fetch`/undici, the stack `FetchHttpClient` uses) and one through `BrowsersmithHttpClient`, printing the observed JA4 + Akamai h2 fingerprints side by side. The only hard assertions on exact fingerprint values are on our side (the exact goldens); undici's non-browser fingerprint is *documented, not pinned*: coupling the suite to Node's TLS build would be exactly the kind of flaky claim the canary exists to avoid.

```bash
npm run canary
```

How to read it: the browsersmith column must show the golden browser values (that is the anti-blocking property, live). The undici column shows a stock-runtime JA4 (different cipher/extension set). That contrast is the point: same endpoint, same moment, browser-identical versus runtime-default.

## Troubleshooting

- **Timeouts are testable without waiting.** `@browsercore/fetch` resolves every timer from a canonical `Clock` (`options.clock ?? platform.time ?? systemClock`, defined in [`@browsercore/contracts`](https://github.com/jverneuer/browsercore-contracts)). If you build your own client on the underlying stack (or extend the `transportFactory` seam), inject a manual-advance `Clock` and your `timeoutMillis` / idle-eviction paths fire at exact virtual instants with zero real timers (see fetch's `tests/deterministic-clock.test.ts`). The crawlee-level conformance twins drive timeouts through real timers against local fixtures, so no clock injection is needed to use this package as-is.

## Package dependencies

```
@browsercore/crawlee
├── browsersmith            (the full browser-identical networking stack)
│     └── @browsercore/transport, fetch, http1, http2, tls, proxy, cookies, profiles, …
├── @browsercore/fetch      (FetchClient and the tls certificate-policy surface)
├── @browsercore/transport  (typed Transport for the test seam)
└── @crawlee/http-client    (peer, BaseHttpClient contract)
```

Zero native dependencies: the TLS stack is pure TypeScript over Node's crypto primitives.

Floors track the **platform-v2 stack** (canonical `Clock`, optional `Platform`/engine injection from `@browsercore/contracts`, assembled by [browsersmith](https://github.com/jverneuer/browsersmith)): `browsersmith ^0.1.0`, `@browsercore/fetch ^0.3.0`, `@browsercore/transport ^0.2.14`.

> **Dependency note:** the floor `browsersmith ^0.1.0` declares `@browsercore/cookies ^0.2.4` itself. This repo's `overrides` pins `@browsercore/cookies` to `^0.2.4` for its own install; the override is install-time only and never affects consumers.

## Position in BrowserCore

```
Crawlee (CheerioCrawler / HttpCrawler / BasicCrawler)
      │  httpClient option
 @browsercore/crawlee   ← this package (BaseHttpClient adapter)
      │
 browsersmith (TLS + HTTP/2 + HTTP/1.1 + cookies + proxy tunnels)
      │
 TCP
```


## Contributing

Contributions are welcome: bug reports, reproductions, docs and code alike. Start with [CONTRIBUTING.md](CONTRIBUTING.md); the full guide lives in the [browsersmith repo](https://github.com/jverneuer/browsersmith/blob/main/CONTRIBUTING.md). New contributors can start with the [`good first issue`](https://github.com/jverneuer/browsercore-crawlee/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) label. Security issues: [SECURITY.md](SECURITY.md), never a public issue.

## License

MIT
---

<div align="center">

Hidden unicorn: if you're reading this, today is officially an amazing day. No refunds.

</div>
