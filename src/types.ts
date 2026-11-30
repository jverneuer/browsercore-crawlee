/**
 * Domain types for @browsercore/crawlee.
 *
 * The option surface mirrors @crawlee/impit-client's constructor shape —
 * `browser`-style profile pinning, a wall-clock timeout for signal-less use,
 * and a redirect limit for callers that delegate redirect following to the
 * underlying stack — adapted to browsersmith's vocabulary.
 */

import type { CrawleeLogger } from "@crawlee/types";
import type { TlsPolicy } from "@browsercore/fetch";
import type { ProfileId } from "@browsercore/profiles";
import type { Platform } from "browsersmith";
import type { Transport } from "@browsercore/transport";

/**
 * Profile selection for {@link BrowsersmithHttpClientOptions.profile}.
 *
 * - A concrete profile id (e.g. `"chrome-140"`, `"firefox-128"`) pins every
 *   request to that TLS + HTTP/2 fingerprint, overriding any per-session
 *   browser hint — mirroring how ImpitHttpClient's `browser` option overrides
 *   session fingerprints.
 * - `"auto"` (the default) derives the profile per request from the session
 *   fingerprint's browser family (`fingerprint.browser`), falling back to
 *   `chrome-140` when the session carries no fingerprint. Chromium-based
 *   families the stack does not model (`edge`, `safari`) map onto the Chrome
 *   profile like impit maps them onto Chrome.
 */
export type ProfileSelection = ProfileId | "auto";

/** Options for {@link BrowsersmithHttpClient}. */
export interface BrowsersmithHttpClientOptions {
    /**
     * Browser profile to impersonate — either a concrete profile id from the
     * browsersmith registry (`"chrome-140"`, `"firefox-128"`, …) or `"auto"`
     * to derive it per request from the session fingerprint. Default `"auto"`
     * (fingerprint-driven, chrome-140 fallback).
     *
     * An unknown profile id throws `UnknownProfileError` at construction.
     */
    readonly profile?: ProfileSelection;
    /**
     * Request timeout in milliseconds, used only when a request carries no
     * `AbortSignal` (crawlee always supplies one derived from the navigation
     * window; the signal then owns the deadline, mirroring impit's
     * `timeout: null` signal-mode). Default: browsersmith's 30 000 ms.
     */
    readonly timeoutMs?: number;
    /**
     * Redirect limit handed to browsersmith. Crawlee's `BaseHttpClient`
     * performs redirect handling itself (manual mode, capped at 10 hops), so
     * the limit only takes effect when redirect following is delegated to
     * browsersmith — i.e. when a caller invokes `fetch` directly with
     * `redirect: "follow"`. Default 20.
     */
    readonly maxRedirects?: number;
    /**
     * Fail fast at construction. `ignoreTlsErrors` is unsupported: this
     * package raises {@link IgnoreTlsErrorsUnsupportedError}. Certificate
     * policy — including skipping verification — is controlled with the `tls`
     * option, so the flag is rejected here too: a client configured for MITM
     * proxies fails before its first crawl instead of on every request.
     */
    readonly ignoreTlsErrors?: boolean;
    /**
     * Certificate-verification policy applied to every TLS connection the
     * client dials — the {@link TlsPolicy} surface `@browsercore/fetch`
     * documents for callers, threaded verbatim to the underlying client and
     * in effect on every request it sends (direct requests, redirect hops,
     * proxied tunnels alike).
     *
     * - `certificateVerification`: `"none"` (skip every certificate check),
     *   `"chrome"` (full Chrome-style validation — hostname matching per
     *   Chrome 140, the signature-algorithm sweep, anchored path validation
     *   with every sub-policy pinned at its Chrome value; the TLS layer
     *   rejects a non-empty `certificatePolicy` in this mode), `"custom"`
     *   (the same engine as `"chrome"` with each sub-policy overridable
     *   through `certificatePolicy`), or ABSENT (the default behaviour:
     *   identical to `"chrome"`, verified against the anchors resolved
     *   below). Anchors come from either `certificatePolicy.trustAnchors`
     *   or `trustAnchors` (setting both is a conflict the TLS layer
     *   rejects with its typed `TlsOptionsError`), else the platform root
     *   store (`platform.trust.rootStore()` — browsersmith's Node
     *   platform ships the runtime's own system roots, so the default
     *   verifies real origins out of the box); a verifying mode with no
     *   anchor source anywhere fails with the stack's typed
     *   `FetchConfigError` at client creation, before any I/O.
     * - `certificatePolicy`: the sub-policy of the `"custom"` mode (its
     *   `trustAnchors` are the anchor store that mode validates against).
     * - `trustAnchors`: raw DER-encoded root certificates as `Uint8Array`s
     *   (used by the absent default and accepted by both verifying modes).
     *
     * What THIS package validates at construction (typed
     * `InvalidTlsPolicyError`, before any I/O): the keys of the `tls` object
     * (a key outside the policy surface — in particular a fingerprint-owning
     * field like `profile` or cipher suites, which stay owned by the browser
     * profile), the `certificateVerification` value, the anchor entries
     * (each must be a non-empty raw-DER `Uint8Array`), and the
     * `"none"`-beside-`trustAnchors` contradiction. Keys INSIDE
     * `certificatePolicy` are NOT validated by this package: the TLS layer
     * validates the KNOWN `CertificatePolicy` fields when the connection is
     * dialed (a known field with a bad value fails the dial with a typed
     * `TlsOptionsError`), while unknown keys inside `certificatePolicy` are
     * ignored silently — pass only documented fields. The stored policy is a
     * frozen copy — mutating the caller's object or buffers afterwards never
     * changes what later connections verify.
     *
     * This is distinct from {@link BrowsersmithHttpClientOptions.ignoreTlsErrors}:
     * that flag asks for MITM-transparent verification skipping and is a
     * typed error; `tls` is the supported way to steer certificate policy.
     *
     * @example
     * ```ts
     * // Trust a private CA for a corporate origin:
     * new BrowsersmithHttpClient({ tls: { trustAnchors: [derOfPrivateRoot] } });
     * // Disable verification for a specific scraping target:
     * new BrowsersmithHttpClient({ tls: { certificateVerification: "none" } });
     * ```
     */
    readonly tls?: TlsPolicy;
    /**
     * Crawlee logger, passed to `BaseHttpClient` for cookie-application
     * warnings and available to subclasses.
     */
    readonly logger?: CrawleeLogger;
    /**
     * Advanced: platform composition root for the underlying browsersmith
     * client. Defaults to browsersmith's Node.js singleton. Non-Node runtimes
     * (Bun, Deno) supply their own adapters here.
     */
    readonly platform?: Platform;
    /**
     * Advanced test seam forwarded to browsersmith's `createClient`:
     * when set, transports for an origin are obtained from this factory
     * instead of a real TCP + TLS dial, and the HTTP/1.1 layer speaks to the
     * returned `Transport` directly. This is also the only path that can
     * reach plain-`http://` origins — browsersmith's real dial always
     * negotiates TLS, so `http://` targets require an injected transport.
     *
     * Note the proxy interaction: when a request is proxied, the factory is
     * dialed with the PROXY's host/port (it stands in for the tunnel), not
     * the origin's.
     */
    readonly transportFactory?: (host: string, port: number) => Promise<Transport> | Transport;
}
