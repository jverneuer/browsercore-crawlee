/**
 * The `tls` certificate-policy option: construction-time validation with the
 * typed error, and end-to-end policy forwarding through the REAL TLS dial
 * (no transport seam — browsersmith negotiates TLS against local
 * `node:https` servers presenting the committed self-signed fixture
 * certificates in tests/fixtures/tls/).
 *
 * Fixture shape and why it is what it is:
 * - Both pairs carry SAN `DNS:localhost` ONLY, so `https://localhost:…`
 *   matches the hostname while `https://127.0.0.1:…` fails hostname
 *   verification whenever the handshake reaches that check.
 * - Both pairs are self-signed and trusted by nothing outside this suite, so
 *   the platform root store rejects either (`self-signed`) — the default
 *   policy refuses both origins until caller anchors are supplied.
 * - The two pairs use DIFFERENT keys (differing fingerprints) for the SAME
 *   SAN. An anchored policy trusts exactly the supplied anchor, so cert-1
 *   verifies while cert-2 fails — the observable proof that `tls` reached
 *   the dial.
 * - Three servers run: anchoredPort presents cert 1, secondCertPort presents
 *   cert 2, freshAnchoredPort presents cert 1 again on a never-dialed port —
 *   a copy-semantics test must force a FRESH handshake (new origin), since a
 *   pooled same-origin connection never re-verifies.
 */

import { readFileSync } from "node:fs";
import https from "node:https";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    BrowsersmithHttpClient,
    FetchError,
    IgnoreTlsErrorsUnsupportedError,
    InvalidTlsPolicyError,
    resolveTlsPolicyOption,
} from "../src/index.js";
import type { TlsPolicy } from "../src/index.js";

/** A committed self-signed fixture certificate, PEM → raw DER (Uint8Array). */
function fixtureCertDer(fileName: "localhost-cert.pem" | "localhost-2-cert.pem"): Uint8Array {
    const pem = readFileSync(new URL(`./fixtures/tls/${fileName}`, import.meta.url), "utf8");
    const base64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    return new Uint8Array(Buffer.from(base64, "base64"));
}

const startedServers: https.Server[] = [];

/** Presents fixture certificate 1 — the SAN-matching origin the anchors trust. */
let anchoredPort = 0;
/** Presents fixture certificate 2 — same SAN, different key. */
let secondCertPort = 0;
/** Presents fixture certificate 1 again on a never-dialed port (fresh-dial probe). */
let freshAnchoredPort = 0;

beforeAll(async () => {
    anchoredPort = await startTlsServer("localhost");
    secondCertPort = await startTlsServer("localhost-2");
    freshAnchoredPort = await startTlsServer("localhost");
});

afterAll(async () => {
    for (const server of startedServers.splice(0)) {
        server.closeIdleConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

/** A local TLS server presenting one of the self-signed fixture pairs. */
async function startTlsServer(pair: "localhost" | "localhost-2"): Promise<number> {
    const server = https.createServer(
        {
            cert: readFileSync(new URL(`./fixtures/tls/${pair}-cert.pem`, import.meta.url)),
            key: readFileSync(new URL(`./fixtures/tls/${pair}-key.pem`, import.meta.url)),
        },
        (_req, res) => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("tls-ok");
        },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    startedServers.push(server);
    const address = server.address();
    return address !== null && typeof address !== "string" ? address.port : 0;
}

/** The typed TLS-certificate failure the failing scenarios must produce. */
function expectTypedCertificateFailure(caught: unknown): void {
    expect(caught).toBeInstanceOf(FetchError);
    const cause = (caught as FetchError).cause as
        | { name?: string; phase?: string; reason?: string }
        | undefined;
    expect(cause?.name).toBe("TlsCertificateError");
    expect(cause?.phase).toBe("certificate");
}

describe("tls option — construction-time validation", () => {
    it("rejects a certificateVerification value outside none|chrome|custom", () => {
        expect(() =>
            new BrowsersmithHttpClient({ tls: { certificateVerification: "skip" as never } }),
        ).toThrow(InvalidTlsPolicyError);
        try {
            new BrowsersmithHttpClient({ tls: { certificateVerification: "skip" as never } });
        } catch (error) {
            expect((error as InvalidTlsPolicyError).message).toContain("certificateVerification");
            expect((error as InvalidTlsPolicyError).details["certificateVerification"]).toBe("skip");
        }
    });

    it("rejects a foreign key inside tls — fingerprint fields stay profile-owned", () => {
        const foreign = { certificateVerification: "none", profile: "chrome-140" } as unknown as TlsPolicy;
        expect(() => new BrowsersmithHttpClient({ tls: foreign })).toThrow(InvalidTlsPolicyError);
        try {
            new BrowsersmithHttpClient({ tls: foreign });
        } catch (error) {
            expect((error as InvalidTlsPolicyError).message).toContain("tls.profile");
            expect((error as InvalidTlsPolicyError).details["key"]).toBe("profile");
        }
    });

    it("rejects a trust anchor that is not a Uint8Array of DER bytes", () => {
        const notBytes = { trustAnchors: ["-----BEGIN CERTIFICATE-----"] } as unknown as TlsPolicy;
        expect(() => new BrowsersmithHttpClient({ tls: notBytes })).toThrow(InvalidTlsPolicyError);
        try {
            new BrowsersmithHttpClient({ tls: notBytes });
        } catch (error) {
            expect((error as InvalidTlsPolicyError).details["index"]).toBe(0);
            expect((error as InvalidTlsPolicyError).message).toContain("tls.trustAnchors[0]");
        }
    });

    it("rejects an empty DER anchor entry", () => {
        const empty = { trustAnchors: [new Uint8Array(0)] } as unknown as TlsPolicy;
        expect(() => new BrowsersmithHttpClient({ tls: empty })).toThrow(InvalidTlsPolicyError);
    });

    it("rejects certificateVerification \"none\" carrying trust anchors", () => {
        const contradiction: TlsPolicy = {
            certificateVerification: "none",
            trustAnchors: [fixtureCertDer("localhost-cert.pem")],
        };
        expect(() => new BrowsersmithHttpClient({ tls: contradiction })).toThrow(InvalidTlsPolicyError);
    });

    it("validates anchors inside certificatePolicy the same way", () => {
        const policyAnchors = {
            certificatePolicy: { trustAnchors: [0xde, 0xad] as unknown as Uint8Array[] },
        } as unknown as TlsPolicy;
        expect(() => new BrowsersmithHttpClient({ tls: policyAnchors })).toThrow(InvalidTlsPolicyError);
        try {
            new BrowsersmithHttpClient({ tls: policyAnchors });
        } catch (error) {
            expect((error as InvalidTlsPolicyError).message).toContain("tls.certificatePolicy.trustAnchors[0]");
        }
    });

    it("accepts a valid policy, and null behaves like absent", async () => {
        const client = new BrowsersmithHttpClient({ tls: { certificateVerification: "chrome" } });
        await expect(client.close()).resolves.toBeUndefined();
        const nullPolicy = new BrowsersmithHttpClient({ tls: null as unknown as TlsPolicy });
        await nullPolicy.close();
    });

    it("an empty certificatePolicy anchor store behaves like an absent one", async () => {
        const emptyStore = {
            certificatePolicy: { trustAnchors: [] as Uint8Array[] },
        } as unknown as TlsPolicy;
        const client = new BrowsersmithHttpClient({ tls: emptyStore });
        await expect(client.close()).resolves.toBeUndefined();
    });

    it("ignoreTlsErrors stays a typed error even beside a valid tls policy", () => {
        expect(() =>
            new BrowsersmithHttpClient({
                ignoreTlsErrors: true,
                tls: { certificateVerification: "none" },
            }),
        ).toThrow(IgnoreTlsErrorsUnsupportedError);
    });
});

describe("tls option — resolution semantics (resolveTlsPolicyOption)", () => {
    it("returns a frozen copy — not the caller's object, anchor buffers copied, later mutations invisible", () => {
        const der = fixtureCertDer("localhost-cert.pem");
        const policy: TlsPolicy = { certificateVerification: "chrome", trustAnchors: [der] };
        const resolved = resolveTlsPolicyOption(policy);
        // A different object, frozen at the top level, with a frozen anchor
        // array of freshly copied buffers — not the caller's references.
        expect(resolved).not.toBe(policy);
        expect(Object.isFrozen(resolved)).toBe(true);
        const anchors = resolved?.trustAnchors;
        expect(anchors).not.toBe(policy.trustAnchors);
        expect(Object.isFrozen(anchors)).toBe(true);
        const resolvedAnchor = anchors?.[0];
        expect(resolvedAnchor).not.toBe(der);
        // Byte-equal at resolution time…
        expect(Buffer.from(resolvedAnchor ?? []).equals(der)).toBe(true);
        // …and untouched by later mutation of everything the caller owns.
        der.fill(0);
        expect(Buffer.from(resolvedAnchor ?? []).equals(fixtureCertDer("localhost-cert.pem"))).toBe(true);
        expect(resolved?.certificateVerification).toBe("chrome");
    });

    it("absent or null policies resolve to undefined", () => {
        expect(resolveTlsPolicyOption(undefined)).toBeUndefined();
        expect(resolveTlsPolicyOption(null)).toBeUndefined();
    });
});

describe("tls option — policy forwarded through the real TLS dial", () => {
    it("default policy: rejects an untrusted self-signed certificate with the typed certificate error", async () => {
        const client = new BrowsersmithHttpClient();
        try {
            // The default verifies Chrome-style against the platform root
            // store; the fixture is self-signed and trusted by nothing, so
            // even the SAN-matching localhost origin is rejected.
            let caught: unknown;
            try {
                await client.sendRequest(new Request(`https://localhost:${anchoredPort}/x`));
            } catch (error) {
                caught = error;
            }
            expectTypedCertificateFailure(caught);
            expect((caught as FetchError).cause as { reason?: string }).toMatchObject({
                reason: "self-signed",
            });
        } finally {
            await client.close();
        }
    });

    it("default policy: supplied anchors verify the SAN-matching origin, and a hostname mismatch still fails", async () => {
        const client = new BrowsersmithHttpClient({
            tls: { trustAnchors: [fixtureCertDer("localhost-cert.pem")] },
        });
        try {
            // Certificate 1 IS the supplied anchor, so the default verifies
            // it and serves the response.
            const anchored = await client.sendRequest(new Request(`https://localhost:${anchoredPort}/x`));
            expect(anchored.status).toBe(200);
            expect(await anchored.text()).toBe("tls-ok");
            // Same trusted certificate, wrong name — the SAN is DNS:localhost
            // only, so verification reaches the hostname check and rejects.
            let caught: unknown;
            try {
                await client.sendRequest(new Request(`https://127.0.0.1:${anchoredPort}/x`));
            } catch (error) {
                caught = error;
            }
            expectTypedCertificateFailure(caught);
            expect((caught as FetchError).cause as { reason?: string }).toMatchObject({
                reason: "hostname-mismatch",
            });
        } finally {
            await client.close();
        }
    });

    it("certificateVerification \"none\" connects to the untrusted origin, then to a good host on the same client", async () => {
        const client = new BrowsersmithHttpClient({ tls: { certificateVerification: "none" } });
        try {
            const skipped = await client.sendRequest(new Request(`https://127.0.0.1:${anchoredPort}/x`));
            expect(skipped.status).toBe(200);
            expect(await skipped.text()).toBe("tls-ok");
            // The same client still serves a good host afterwards.
            const after = await client.sendRequest(new Request(`https://localhost:${secondCertPort}/y`));
            expect(after.status).toBe(200);
            expect(await after.text()).toBe("tls-ok");
        } finally {
            await client.close();
        }
    });

    it("trustAnchors are forwarded: the anchored client verifies certificate 1 and rejects the same-SAN certificate from another key", async () => {
        const client = new BrowsersmithHttpClient({ tls: { trustAnchors: [fixtureCertDer("localhost-cert.pem")] } });
        try {
            // Certificate 1 verifies against the supplied anchor.
            const anchored = await client.sendRequest(new Request(`https://localhost:${anchoredPort}/x`));
            expect(anchored.status).toBe(200);
            expect(await anchored.text()).toBe("tls-ok");
            // Certificate 2: same SAN, different key. It is self-signed like
            // certificate 1 and is not the supplied anchor, so it is rejected
            // too — the distinguishing proof of forwarding is certificate 1's
            // success above: without `tls.trustAnchors`, the default rejects
            // even certificate 1 as self-signed against the platform roots.
            let caught: unknown;
            try {
                await client.sendRequest(new Request(`https://localhost:${secondCertPort}/x`));
            } catch (error) {
                caught = error;
            }
            expectTypedCertificateFailure(caught);
        } finally {
            await client.close();
        }
    });

    it("the stored policy is a copy: mutating the caller's array and buffer, then dialing a fresh origin, changes nothing", async () => {
        const der = fixtureCertDer("localhost-cert.pem");
        const anchors: Uint8Array[] = [der];
        const client = new BrowsersmithHttpClient({ tls: { trustAnchors: anchors } });
        try {
            const warmUp = await client.sendRequest(new Request(`https://localhost:${anchoredPort}/x`));
            expect(warmUp.status).toBe(200);
            // Corrupt BOTH objects the caller handed over: the buffer contents
            // and the array slot.
            der.fill(0);
            anchors[0] = new Uint8Array(4);
            // A never-dialed origin forces a fresh TLS handshake — a pooled
            // same-origin connection would re-verify nothing.
            const afterMutation = await client.sendRequest(
                new Request(`https://localhost:${freshAnchoredPort}/x`),
            );
            expect(afterMutation.status).toBe(200);
            expect(await afterMutation.text()).toBe("tls-ok");
        } finally {
            await client.close();
        }
    });

    it("certificateVerification \"custom\" with certificatePolicy anchors verifies certificate 1 and rejects certificate 2", async () => {
        const client = new BrowsersmithHttpClient({
            tls: {
                certificateVerification: "custom",
                certificatePolicy: { trustAnchors: [fixtureCertDer("localhost-cert.pem")] },
            },
        });
        try {
            const anchored = await client.sendRequest(new Request(`https://localhost:${anchoredPort}/x`));
            expect(anchored.status).toBe(200);
            expect(await anchored.text()).toBe("tls-ok");
            let caught: unknown;
            try {
                await client.sendRequest(new Request(`https://localhost:${secondCertPort}/x`));
            } catch (error) {
                caught = error;
            }
            expectTypedCertificateFailure(caught);
        } finally {
            await client.close();
        }
    });

    it("certificateVerification \"chrome\" rejects the unanchored self-signed certificate and succeeds with anchors", async () => {
        const client = new BrowsersmithHttpClient({
            tls: { certificateVerification: "chrome", trustAnchors: [fixtureCertDer("localhost-cert.pem")] },
        });
        try {
            // Certificate 2 is self-signed from another key — not Chrome-pinned
            // roots, not the supplied anchor: full Chrome-style validation rejects it.
            let caught: unknown;
            try {
                await client.sendRequest(new Request(`https://localhost:${secondCertPort}/x`));
            } catch (error) {
                caught = error;
            }
            expectTypedCertificateFailure(caught);
            // Certificate 1 IS the supplied anchor: the same client verifies it.
            const anchored = await client.sendRequest(new Request(`https://localhost:${anchoredPort}/x`));
            expect(anchored.status).toBe(200);
            expect(await anchored.text()).toBe("tls-ok");
        } finally {
            await client.close();
        }
    });
});
