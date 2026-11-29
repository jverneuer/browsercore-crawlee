/**
 * The `tls` certificate-policy option: construction-time validation with the
 * typed error, and end-to-end policy forwarding through the REAL TLS dial
 * (no transport seam — browsersmith negotiates TLS against a local
 * `node:https` server presenting the committed self-signed fixture
 * certificate in tests/fixtures/tls/, SAN `DNS:localhost` only).
 *
 * The SAN-only-localhost fixture is deliberate: with the SAN-matching
 * hostname every mode connects, while `https://127.0.0.1:…` against the same
 * certificate produces the deterministic typed certificate failure
 * (hostname mismatch) under the default policy — the request-attributed
 * observable the scenarios below assert.
 */

import { readFileSync } from "node:fs";
import https from "node:https";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    BrowsersmithHttpClient,
    FetchError,
    IgnoreTlsErrorsUnsupportedError,
    InvalidTlsPolicyError,
} from "../src/index.js";
import type { TlsPolicy } from "../src/index.js";

/** The committed self-signed fixture certificate, PEM → raw DER (Uint8Array). */
function fixtureCertDer(): Uint8Array {
    const pem = readFileSync(new URL("./fixtures/tls/localhost-cert.pem", import.meta.url), "utf8");
    const base64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    return new Uint8Array(Buffer.from(base64, "base64"));
}

const startedServers: https.Server[] = [];

/** https://localhost:… — the SAN-matching origin. */
let goodPort = 0;
/** A second SAN-matching origin (the reuse-after-failure probe dials it). */
let secondGoodPort = 0;

beforeAll(async () => {
    goodPort = await startTlsServer();
    secondGoodPort = await startTlsServer();
});

afterAll(async () => {
    for (const server of startedServers.splice(0)) {
        server.closeIdleConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

/** A local TLS server presenting the self-signed fixture certificate. */
async function startTlsServer(): Promise<number> {
    const server = https.createServer(
        {
            cert: readFileSync(new URL("./fixtures/tls/localhost-cert.pem", import.meta.url)),
            key: readFileSync(new URL("./fixtures/tls/localhost-key.pem", import.meta.url)),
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
            trustAnchors: [fixtureCertDer()],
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

describe("tls option — policy forwarded through the real TLS dial", () => {
    it("default policy: a hostname mismatch fails with the typed certificate error, attributed to that request", async () => {
        const client = new BrowsersmithHttpClient();
        try {
            // The fixture certificate's SAN is DNS:localhost only — under the
            // default policy, the 127.0.0.1 URL fails certificate validation.
            let caught: unknown;
            try {
                await client.sendRequest(new Request(`https://127.0.0.1:${goodPort}/x`));
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(FetchError);
            const cause = (caught as FetchError).cause as
                | { name?: string; phase?: string; reason?: string }
                | undefined;
            expect(cause?.name).toBe("TlsCertificateError");
            expect(cause?.phase).toBe("certificate");
            expect(cause?.reason).toBe("hostname-mismatch");
            // Attribution: the SAME client immediately succeeds on the
            // SAN-matching origin — the failure belonged to that one request,
            // not to the client or its pooled stack.
            const after = await client.sendRequest(new Request(`https://localhost:${goodPort}/x`));
            expect(after.status).toBe(200);
            expect(await after.text()).toBe("tls-ok");
        } finally {
            await client.close();
        }
    });

    it("certificateVerification \"none\" connects to the untrusted origin, then to a good host on the same client", async () => {
        const client = new BrowsersmithHttpClient({ tls: { certificateVerification: "none" } });
        try {
            const skipped = await client.sendRequest(new Request(`https://127.0.0.1:${goodPort}/x`));
            expect(skipped.status).toBe(200);
            expect(await skipped.text()).toBe("tls-ok");
            // The same client still serves a good host afterwards.
            const after = await client.sendRequest(new Request(`https://localhost:${secondGoodPort}/y`));
            expect(after.status).toBe(200);
            expect(await after.text()).toBe("tls-ok");
        } finally {
            await client.close();
        }
    });

    it("trustAnchors reach the dial — the self-signed certificate verifies — and the policy is a copy", async () => {
        const der = fixtureCertDer();
        const client = new BrowsersmithHttpClient({ tls: { trustAnchors: [der] } });
        try {
            const anchored = await client.sendRequest(new Request(`https://localhost:${goodPort}/x`));
            expect(anchored.status).toBe(200);
            expect(await anchored.text()).toBe("tls-ok");
            // Copy semantics: zeroing the caller's buffer after construction
            // must not change what later connections verify.
            der.fill(0);
            const afterMutation = await client.sendRequest(new Request(`https://localhost:${goodPort}/x`));
            expect(afterMutation.status).toBe(200);
            expect(await afterMutation.text()).toBe("tls-ok");
        } finally {
            await client.close();
        }
    });
});
