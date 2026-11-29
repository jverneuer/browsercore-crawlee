/**
 * @browsercore/crawlee — public API surface.
 *
 * A Crawlee HTTP client (`BrowsersmithHttpClient`) that routes every crawler
 * request through browsersmith's browser-identical TLS + HTTP/2 fingerprint
 * stack, with HTTP CONNECT / SOCKS5 proxying and zero native dependencies.
 *
 * The package extends `@crawlee/http-client`'s `BaseHttpClient`: Crawlee
 * owns redirect handling and cookie-jar interchange, this package owns the
 * wire — see README for the exact contract and limitations.
 *
 * @module
 */

export { BrowsersmithHttpClient, InertCookieJar } from "./client.js";
export {
    IgnoreTlsErrorsUnsupportedError,
    InvalidTlsPolicyError,
    UnsupportedHttpMethodError,
    BrowsersmithHttpClientError,
} from "./errors.js";
export { resolveProfileId } from "./profile.js";
export { resolveTlsPolicyOption } from "./client.js";
export { toCrawleeResponse } from "./response.js";
export type { BrowsersmithHttpClientOptions, ProfileSelection } from "./types.js";
// The certificate-policy surface of the `tls` option — re-exported so callers
// can type a policy without importing @browsercore/fetch directly.
export type { TlsPolicy } from "@browsercore/fetch";

// Re-exports for error matching without importing the underlying stacks —
// the same convenience browsersmith's entrypoint provides over @browsercore/*.
export { FetchError, FetchProxyError, FetchTimeoutError, RedirectError, ProtocolError } from "browsersmith";
export { ProxyConfigError } from "browsersmith";
export { UnknownProfileError } from "@browsercore/profiles";
