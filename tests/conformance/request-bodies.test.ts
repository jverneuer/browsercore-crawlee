/**
 * Conformance: request-body draining — BrowsersmithHttpClient vs crawlee's
 * stock FetchHttpClient (undici), on the same fixtures.
 *
 * The crawler context's `sendRequest` never hands the Fetch `Request` a
 * caller's body verbatim: `processHttpRequestOptions` wraps it in
 * `Readable.from(...)` and `createSendRequest` converts that with
 * `Readable.toWeb(...)`, so the Request's body stream carries whatever the
 * readable iterated — STRING chunks for a string body (every BasicCrawler
 * form post), Buffer chunks for a Buffer body. These scenarios pin the wire
 * contract for every chunk shape the context can produce: the bytes the
 * server receives must be byte-for-byte what the stock client sends for the
 * same logical body, and a body stream that errors mid-drain must reject
 * that one request without hanging the client.
 */

import type { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { BasicCrawler, RequestQueue } from "crawlee";
import { CLIENT_KINDS, clientFor, freshCrawlerConfiguration } from "./support.js";
import type { ClientKind } from "./support.js";
import type { TestServer } from "../helpers.js";
import { startTestServer } from "../helpers.js";

/**
 * The fixture body — non-ASCII on purpose: the UTF-8 path must hold.
 * `HttpRequestOptions.body` is declared as Node `Readable`, but the runtime
 * wraps whatever it gets in `Readable.from(...)`, whose inputs include
 * strings and buffers — the declaration is narrower than the runtime.
 */
const STRING_BODY = "csrf=q&note=héllo wörld ✓" as unknown as Readable;
const STRING_BODY_HEX = Buffer.from(STRING_BODY as unknown as string, "utf8").toString("hex");
const BUFFER_BODY = Buffer.from(STRING_BODY as unknown as string, "utf8") as unknown as Readable;

/** What the /record endpoint saw, hex-encoded so binary chunks assert exactly. */
interface RecordedRequest {
    readonly method: string;
    readonly headers: Record<string, string>;
    /** The request body as hex — lossless for every chunk shape. */
    readonly bodyHex: string;
}

/** A server whose /record endpoint captures the exact body bytes + headers. */
async function startRecordingServer(): Promise<{
    readonly server: TestServer;
    readonly recorded: RecordedRequest[];
}> {
    const recorded: RecordedRequest[] = [];
    const server = await startTestServer({}, (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            recorded.push({
                method: req.method ?? "GET",
                headers: (() => {
                    const headers: Record<string, string> = {};
                    for (const [name, value] of Object.entries(req.headers)) {
                        if (value !== undefined) {
                            headers[name] = Array.isArray(value) ? value.join(", ") : value;
                        }
                    }
                    return headers;
                })(),
                bodyHex: Buffer.concat(chunks).toString("hex"),
            });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
        });
    });
    return { server, recorded };
}

/** A POST whose body is a WHATWG stream of the given chunks (the crawler-context shape). */
function postWithStreamBody(url: string, chunks: readonly unknown[]): Request {
    const stream = new ReadableStream({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(chunk);
            }
            controller.close();
        },
    });
    return new Request(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: stream,
        duplex: "half",
    });
}

describe.for(CLIENT_KINDS)("crawler-context bodies (%s)", (kind: ClientKind) => {
    it("delivers a sendRequest string body byte-for-byte, headers intact", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor(kind);
        try {
            const requestManager = await RequestQueue.open(`bodies-string-${kind}`, {
                configuration: freshCrawlerConfiguration(),
            });
            const crawler = new BasicCrawler({
                configuration: freshCrawlerConfiguration(),
                httpClient: handle.client,
                requestManager,
                maxRequestRetries: 0,
                maxConcurrency: 1,
                async requestHandler({ sendRequest }) {
                    const response = await sendRequest({
                        url: `http://127.0.0.1:${server.port}/record`,
                        method: "POST",
                        headers: new Headers({ "content-type": "application/x-www-form-urlencoded" }),
                        body: STRING_BODY,
                    });
                    expect(response.status).toBe(200);
                },
            });
            await crawler.run([`http://127.0.0.1:${server.port}/crawl`]);

            const seen = recorded.at(-1);
            expect(seen?.method).toBe("POST");
            expect(seen?.bodyHex).toBe(STRING_BODY_HEX);
            expect(seen?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("delivers a sendRequest Buffer body byte-for-byte (the known-good shape)", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor(kind);
        try {
            const requestManager = await RequestQueue.open(`bodies-buffer-${kind}`, {
                configuration: freshCrawlerConfiguration(),
            });
            const crawler = new BasicCrawler({
                configuration: freshCrawlerConfiguration(),
                httpClient: handle.client,
                requestManager,
                maxRequestRetries: 0,
                maxConcurrency: 1,
                async requestHandler({ sendRequest }) {
                    const response = await sendRequest({
                        url: `http://127.0.0.1:${server.port}/record`,
                        method: "POST",
                        headers: new Headers({ "content-type": "application/x-www-form-urlencoded" }),
                        body: BUFFER_BODY,
                    });
                    expect(response.status).toBe(200);
                },
            });
            await crawler.run([`http://127.0.0.1:${server.port}/crawl`]);

            const seen = recorded.at(-1);
            expect(seen?.bodyHex).toBe(STRING_BODY_HEX);
        } finally {
            await handle.close();
            await server.close();
        }
    });
});

describe("body drain — chunk shapes through the client", () => {
    it("string chunks arrive as UTF-8 bytes (the crawler-context shape for string bodies)", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [
                    "csrf=q&note=",
                    "héllo wörld ✓",
                ]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(STRING_BODY_HEX);
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("ArrayBuffer chunks arrive verbatim", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        const bytes = new TextEncoder().encode("buffer-chunk-✓");
        try {
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [
                    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
                ]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(Buffer.from(bytes).toString("hex"));
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("Uint8Array view chunks arrive as their exact byte window", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [
                    new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).subarray(2, 6),
                ]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe("03040506");
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("non-Uint8 typed array chunks arrive as their view bytes", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        // An Int16Array VIEW over a wider buffer, with a byte offset: the drain
        // must take exactly the view's bytes in memory. The expectation is
        // computed from the view itself, so the assertion holds on either
        // endianness without weakening to "one of two values".
        try {
            const wider = new Int16Array([0x0001, 0x0102, 0x0304, 0x0005]);
            const window = wider.subarray(1, 3);
            const expectedHex = Buffer.from(window.buffer, window.byteOffset, window.byteLength).toString("hex");
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [window]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(expectedHex);
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("DataView chunks arrive as their byte window", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const buffer = new ArrayBuffer(8);
            const view = new DataView(buffer, 2, 4);
            view.setUint8(0, 0xaa);
            view.setUint8(1, 0xbb);
            view.setUint8(2, 0xcc);
            view.setUint8(3, 0xdd);
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [view]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe("aabbccdd");
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("mixed chunk types concatenate in stream order", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const part = new TextEncoder().encode("&tail=✓");
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [
                    "head=",
                    part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength),
                    new Uint8Array([0x00, 0xff]).subarray(1, 2),
                ]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(
                Buffer.from("head=&tail=✓", "utf8").toString("hex") + "ff",
            );
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("encodes a lone surrogate as U+FFFD, like stock's per-chunk UTF-8 write", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, ["x=\ud800"]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(Buffer.from("x=\uFFFD", "utf8").toString("hex"));
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("encodes a surrogate pair split across two chunks per chunk — two U+FFFD, matching stock", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            // The high and low halves of the U+1F600 pair arrive as separate
            // chunks; each is encoded on its own, so stock's chunked write and
            // this drain both produce two replacement characters.
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, ["\ud83d", "\ude00"]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(Buffer.from("\uFFFD\uFFFD", "utf8").toString("hex"));
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("encodes CJK and astral-plane characters as UTF-8", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, ["日", "本語", "𝕏"]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(Buffer.from("日本語𝕏", "utf8").toString("hex"));
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("an empty string chunk contributes zero bytes", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, ["", "tail"]),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(Buffer.from("tail", "utf8").toString("hex"));
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("an empty body stream sends zero bytes, framed as content-length: 0 — not as an absent body", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                postWithStreamBody(`http://127.0.0.1:${server.port}/record`, []),
            );
            expect(response.status).toBe(200);
            const seen = recorded.at(-1);
            expect(seen?.bodyHex).toBe("");
            // The stream is a BODY — it must be framed as one (content-length
            // 0), exactly the opposite of a null body carrying no
            // content-length header at all.
            expect(seen?.headers["content-length"]).toBe("0");
            expect(seen?.headers["transfer-encoding"]).toBeUndefined();
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("a string body on the Request itself sends the same UTF-8 bytes", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                new Request(`http://127.0.0.1:${server.port}/record`, {
                    method: "POST",
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                    body: STRING_BODY,
                }),
            );
            expect(response.status).toBe(200);
            expect(recorded.at(-1)?.bodyHex).toBe(STRING_BODY_HEX);
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("a POST with no body sends no bytes and carries no content-length header", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                new Request(`http://127.0.0.1:${server.port}/record`, { method: "POST" }),
            );
            expect(response.status).toBe(200);
            const seen = recorded.at(-1);
            expect(seen?.bodyHex).toBe("");
            // A null body is an ABSENT body — no content-length, no
            // transfer-encoding, unlike the empty body stream's
            // content-length: 0 framing.
            expect(seen?.headers["content-length"]).toBeUndefined();
            expect(seen?.headers["transfer-encoding"]).toBeUndefined();
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("a GET carries no body and no content-length header", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const response = await handle.client.sendRequest(
                new Request(`http://127.0.0.1:${server.port}/record`),
            );
            expect(response.status).toBe(200);
            const seen = recorded.at(-1);
            expect(seen?.method).toBe("GET");
            expect(seen?.bodyHex).toBe("");
            expect(seen?.headers["content-length"]).toBeUndefined();
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("a body stream erroring mid-drain rejects that request and leaves the client usable", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        const boom = new Error("body stream exploded mid-drain");
        try {
            const failing = new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode("partial"));
                    controller.error(boom);
                },
            });
            let caught: unknown;
            try {
                await handle.client.sendRequest(
                    new Request(`http://127.0.0.1:${server.port}/record`, {
                        method: "POST",
                        body: failing,
                        duplex: "half",
                    }),
                );
            } catch (error) {
                caught = error;
            }
            expect(caught).toBe(boom);
            // Nothing reached the wire from the failed drain.
            expect(recorded).toHaveLength(0);
            // The client instance itself is fine — the next request succeeds.
            const after = await handle.client.sendRequest(
                new Request(`http://127.0.0.1:${server.port}/record`),
            );
            expect(after.status).toBe(200);
            expect(recorded).toHaveLength(1);
        } finally {
            await handle.close();
            await server.close();
        }
    });
});

describe("body drain — rejects chunks it cannot convert to bytes", () => {
    /**
     * The reviewer's scenario end to end: `sendRequest({ body: someTypedArray })`
     * makes crawlee's `Readable.from(...)` iterate the array ELEMENT-wise, so
     * the Request's body stream carries NUMBER chunks. A number cannot become
     * bytes — the request must reject with a TypeError naming the type before
     * anything reaches the wire (never a silently empty/truncated body), and
     * the client must remain usable.
     */
    it("a number chunk through the crawler context (Uint8Array body) rejects with a TypeError naming 'number'", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        const crawlerErrors: string[] = [];
        try {
            const requestManager = await RequestQueue.open("bodies-number-chunks", {
                configuration: freshCrawlerConfiguration(),
            });
            const crawler = new BasicCrawler({
                configuration: freshCrawlerConfiguration(),
                httpClient: handle.client,
                requestManager,
                maxRequestRetries: 0,
                maxConcurrency: 1,
                async requestHandler({ sendRequest }) {
                    try {
                        await sendRequest({
                            url: `http://127.0.0.1:${server.port}/record`,
                            method: "POST",
                            headers: new Headers({ "content-type": "application/x-www-form-urlencoded" }),
                            body: new Uint8Array([1, 2, 3, 4, 5, 6]) as unknown as Readable,
                        });
                    } catch (error) {
                        const err = error as Error;
                        crawlerErrors.push(`${err?.name ?? "Error"}: ${String(err?.message ?? err)}`);
                    }
                },
            });
            await crawler.run([`http://127.0.0.1:${server.port}/crawl`]);

            expect(crawlerErrors).toHaveLength(1);
            expect(crawlerErrors[0]).toContain("TypeError");
            expect(crawlerErrors[0]).toContain("number");
            // The rejected drain never opened a connection.
            expect(recorded).toHaveLength(0);
            // The same client is still fully usable.
            const after = await handle.client.sendRequest(
                new Request(`http://127.0.0.1:${server.port}/record`),
            );
            expect(after.status).toBe(200);
            expect(recorded).toHaveLength(1);
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("a plain object chunk rejects with a TypeError naming the type, nothing on the wire, client usable", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const error = await handle.client
                .sendRequest(
                    postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [{ chunk: "not bytes" }]),
                )
                .then(() => null, (e: unknown) => e);
            expect(error).toBeInstanceOf(TypeError);
            expect((error as TypeError).message).toContain("Object");
            expect(recorded).toHaveLength(0);
            const after = await handle.client.sendRequest(
                new Request(`http://127.0.0.1:${server.port}/record`),
            );
            expect(after.status).toBe(200);
            expect(recorded).toHaveLength(1);
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("a null chunk rejects with a TypeError naming 'null', nothing on the wire, client usable", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const error = await handle.client
                .sendRequest(
                    postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [null]),
                )
                .then(() => null, (e: unknown) => e);
            expect(error).toBeInstanceOf(TypeError);
            expect((error as TypeError).message).toContain("null");
            expect(recorded).toHaveLength(0);
            const after = await handle.client.sendRequest(
                new Request(`http://127.0.0.1:${server.port}/record`),
            );
            expect(after.status).toBe(200);
            expect(recorded).toHaveLength(1);
        } finally {
            await handle.close();
            await server.close();
        }
    });

    it("an undefined chunk rejects with a TypeError naming 'undefined'", async () => {
        const { server, recorded } = await startRecordingServer();
        const handle = clientFor("browsersmith");
        try {
            const error = await handle.client
                .sendRequest(
                    postWithStreamBody(`http://127.0.0.1:${server.port}/record`, [undefined]),
                )
                .then(() => null, (e: unknown) => e);
            expect(error).toBeInstanceOf(TypeError);
            expect((error as TypeError).message).toContain("undefined");
            expect(recorded).toHaveLength(0);
        } finally {
            await handle.close();
            await server.close();
        }
    });
});
