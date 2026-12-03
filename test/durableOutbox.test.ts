import "fake-indexeddb/auto";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReportServer } from "../server/index.js";
import {
    clearOutboxForTests,
    listOutboxRecords,
    resetOutboxConnectionForTests,
} from "../src/outbox/store.js";
import {
    clearReportQueue,
    dispatchReport,
    flushReportQueueAsync,
    lazyReportBatch,
    resetDeliveryRuntimeForTests,
    resetReportConfig,
    setConfig,
    subscribeReports,
} from "../src/report.js";

const nativeFetch = globalThis.fetch;

describe("durable outbox delivery", () => {
    beforeEach(async () => {
        resetReportConfig();
        clearReportQueue();
        resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
        await clearOutboxForTests();
        vi.unstubAllGlobals();
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
        await clearOutboxForTests();
    });

    function stubBrowser(): void {
        vi.stubGlobal("window", {
            location: { href: "https://app.example/" },
            navigator: {
                userAgent: "vitest",
                language: "en-US",
                sendBeacon: vi.fn(() => false),
            },
            addEventListener: vi.fn(),
            document: {
                addEventListener: vi.fn(),
                visibilityState: "visible",
            },
        });
        vi.stubGlobal("navigator", (window as Window).navigator);
    }

    it("persists a pending envelope that survives SDK reinitialization", async () => {
        stubBrowser();
        const fetchMock = vi.fn(async () => {
            throw new Error("network down");
        });
        vi.stubGlobal("fetch", fetchMock);

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            release: "1.0.0",
            batchSize: 1,
        });

        expect(lazyReportBatch({ type: "behavior", subType: "click" })).toBe(
            true,
        );
        await flushReportQueueAsync();

        const before = await listOutboxRecords();
        expect(before).toHaveLength(1);
        const original = before[0]!;
        expect(original.id).toMatch(/^id-/);
        expect(original.encodedBody).toBeUndefined();
        expect(original.envelope).toMatchObject({
            protocolVersion: 1,
            id: original.id,
            data: [{ type: "behavior", subType: "click" }],
        });

        resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
        clearReportQueue();
        resetReportConfig();
        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            release: "1.0.0",
            batchSize: 1,
        });

        const after = await listOutboxRecords();
        expect(after).toHaveLength(1);
        expect(after[0]).toEqual(original);
    });

    it("deletes an Outbox record only when acceptedIds names its id", async () => {
        stubBrowser();
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            const envelope = JSON.parse(String(init?.body));
            return new Response(
                JSON.stringify({
                    status: "accepted",
                    acceptedIds: [envelope.id],
                }),
                {
                    status: 202,
                    headers: { "Content-Type": "application/json" },
                },
            );
        });
        vi.stubGlobal("fetch", fetchMock);

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 1,
        });

        lazyReportBatch({ type: "error", message: "boom" });
        await flushReportQueueAsync();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("retains the Outbox record on network failure, retryable response, malformed ack, and legacy success", async () => {
        stubBrowser();

        const cases: Array<{
            name: string;
            fetchImpl: typeof fetch;
        }> = [
            {
                name: "network",
                fetchImpl: async () => {
                    throw new Error("offline");
                },
            },
            {
                name: "retryable_500",
                fetchImpl: async () =>
                    new Response(
                        JSON.stringify({
                            error: "internal_server_error",
                            message: "disk full",
                        }),
                        {
                            status: 500,
                            headers: {
                                "Content-Type": "application/json",
                                "Retry-After": "5",
                            },
                        },
                    ),
            },
            {
                name: "malformed_ack",
                fetchImpl: async () =>
                    new Response("{not-json", {
                        status: 202,
                        headers: { "Content-Type": "application/json" },
                    }),
            },
            {
                name: "invalid_ack_shape",
                fetchImpl: async () =>
                    new Response(
                        JSON.stringify({ status: "accepted", acceptedIds: "nope" }),
                        {
                            status: 202,
                            headers: { "Content-Type": "application/json" },
                        },
                    ),
            },
            {
                name: "legacy_ok",
                fetchImpl: async () =>
                    new Response("ok", {
                        status: 200,
                        headers: { "Content-Type": "text/plain" },
                    }),
            },
        ];

        for (const testCase of cases) {
            resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
            await clearOutboxForTests();
            clearReportQueue();
            vi.stubGlobal("fetch", vi.fn(testCase.fetchImpl));

            setConfig({
                url:
                    testCase.name === "legacy_ok"
                        ? "/reportData"
                        : "/api/v1/reportData",
                projectName: "storefront",
                appId: "web",
                userId: "user-1",
                batchSize: 1,
            });

            lazyReportBatch({ type: "performance", subType: "fcp", value: 120 });
            await flushReportQueueAsync();

            const pending = await listOutboxRecords();
            expect(pending, testCase.name).toHaveLength(1);
            expect(
                (pending[0]!.envelope as { data: unknown[] }).data[0],
            ).toMatchObject({
                type: "performance",
                subType: "fcp",
            });
        }
    });

    it("resends the same stored envelope id after an uncertain result", async () => {
        stubBrowser();
        let attempts = 0;
        const bodies: string[] = [];
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            attempts += 1;
            bodies.push(String(init?.body));
            if (attempts === 1) {
                throw new Error("timeout");
            }
            const envelope = JSON.parse(String(init?.body));
            return new Response(
                JSON.stringify({
                    status: "accepted",
                    acceptedIds: [envelope.id],
                }),
                {
                    status: 202,
                    headers: { "Content-Type": "application/json" },
                },
            );
        });
        vi.stubGlobal("fetch", fetchMock);

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 1,
        });

        lazyReportBatch({ type: "error", message: "once" });
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);

        // The first failure scheduled a backoff; a reconnect skips that wait.
        await flushReportQueueAsync({ ignoreBackoff: true });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(bodies[0]).toBe(bodies[1]);
        expect(JSON.parse(bodies[0]!).id).toBe(JSON.parse(bodies[1]!).id);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("notifies subscribe then onReport even when durable delivery fails", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );

        const order: string[] = [];
        const unsubscribe = subscribeReports(() => {
            order.push("subscribe");
        });

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 5,
        });

        dispatchReport({ type: "behavior", subType: "click" }, () => {
            order.push("onReport");
        });
        unsubscribe();

        expect(order).toEqual(["subscribe", "onReport"]);
        expect(await listOutboxRecords()).toHaveLength(0);
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);
    });

    it("treats timeout after a valid acknowledgement body as retain-then-idempotent-resend", async () => {
        stubBrowser();
        let attempts = 0;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            attempts += 1;
            const envelope = JSON.parse(String(init?.body));
            if (attempts === 1) {
                // Collector accepted, but the client timed out before observing it.
                await Promise.resolve();
                throw new Error("timeout");
            }
            return new Response(
                JSON.stringify({
                    status: "accepted",
                    acceptedIds: [envelope.id],
                }),
                {
                    status: 202,
                    headers: { "Content-Type": "application/json" },
                },
            );
        });
        vi.stubGlobal("fetch", fetchMock);

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 1,
        });

        lazyReportBatch({ type: "error", message: "timeout-race" });
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);

        await flushReportQueueAsync({ ignoreBackoff: true });
        expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).id).toBe(
            JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).id,
        );
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("retains the record when the foreground request times out", async () => {
        stubBrowser();
        const signals: AbortSignal[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(
                (_url: string, init?: RequestInit) =>
                    new Promise<Response>((_resolve, reject) => {
                        const signal = init?.signal as AbortSignal;
                        signals.push(signal);
                        signal.addEventListener("abort", () => {
                            reject(new DOMException("aborted", "AbortError"));
                        });
                    }),
            ),
        );

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 1,
        });

        vi.useFakeTimers();
        try {
            lazyReportBatch({ type: "error", message: "hung" });
            const flushed = flushReportQueueAsync();
            await vi.advanceTimersByTimeAsync(15_000);
            await flushed;
        } finally {
            vi.useRealTimers();
        }

        expect(signals[0]?.aborted).toBe(true);
        expect(await listOutboxRecords()).toHaveLength(1);
    });

    it("ignores duplicate acknowledgement ids that do not match the pending envelope", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                new Response(
                    JSON.stringify({
                        status: "accepted",
                        acceptedIds: ["someone-else"],
                    }),
                    {
                        status: 202,
                        headers: { "Content-Type": "application/json" },
                    },
                ),
            ),
        );

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 1,
        });

        lazyReportBatch({ type: "error", message: "keep-me" });
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);
    });
});

describe("durable outbox service integration", () => {
    const fixtures: Array<{
        server: ReturnType<typeof createReportServer>;
        directory: string;
    }> = [];

    beforeEach(async () => {
        resetReportConfig();
        clearReportQueue();
        resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
        await clearOutboxForTests();
        vi.unstubAllGlobals();
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
        await clearOutboxForTests();
        await Promise.all(
            fixtures.splice(0).map(async ({ server, directory }) => {
                await new Promise<void>((resolve, reject) => {
                    server.close((error) => (error ? reject(error) : resolve()));
                });
                try {
                    rmSync(directory, { recursive: true, force: true });
                } catch {
                    // SQLite may keep the Windows file handle briefly after close.
                }
            }),
        );
    });

    async function startServer(): Promise<string> {
        const directory = mkdtempSync(`${tmpdir()}/durable-outbox-`);
        const server = createReportServer({
            databasePath: `${directory}/monitoring.sqlite`,
            logger: () => undefined,
        });
        fixtures.push({ server, directory });
        await new Promise<void>((resolve) => {
            server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address() as AddressInfo;
        return `http://127.0.0.1:${address.port}`;
    }

    function stubBrowserWindow(): void {
        vi.stubGlobal("window", {
            location: { href: "https://app.example/" },
            navigator: {
                userAgent: "vitest",
                language: "en-US",
                sendBeacon: vi.fn(() => false),
            },
            addEventListener: vi.fn(),
            document: {
                addEventListener: vi.fn(),
                visibilityState: "visible",
            },
        });
        vi.stubGlobal("navigator", (window as Window).navigator);
    }

    it("makes pending error and performance reports queryable after acknowledgement", async () => {
        const baseUrl = await startServer();
        stubBrowserWindow();
        vi.stubGlobal("fetch", nativeFetch);

        setConfig({
            url: `${baseUrl}/api/v1/reportData`,
            projectName: "storefront",
            appId: "web-outbox",
            userId: "user-1",
            release: "1.0.0",
            batchSize: 2,
        });

        lazyReportBatch({
            type: "error",
            subType: "js",
            msg: "outbox failure",
            stack: "Error: outbox failure\n    at checkout (app.js:1:1)",
        });
        lazyReportBatch({
            type: "performance",
            subType: "fetch",
            url: "https://api.example.test/orders",
            method: "GET",
            status: 500,
            duration: 820,
        });
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(0);

        const errors = (await (
            await nativeFetch(`${baseUrl}/api/v1/errors?appId=web-outbox`)
        ).json()) as { items: Array<{ message: string }> };
        expect(errors.items[0]?.message).toBe("outbox failure");

        const performance = (await (
            await nativeFetch(
                `${baseUrl}/api/v1/performance/requests?appId=web-outbox`,
            )
        ).json()) as { items: Array<{ url: string; status: number }> };
        expect(performance.items[0]).toMatchObject({
            url: "https://api.example.test/orders",
            status: 500,
        });
    });

    it("resends the same envelope after timeout-after-acceptance without duplicating events", async () => {
        const baseUrl = await startServer();
        stubBrowserWindow();

        let attempts = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                attempts += 1;
                const response = await nativeFetch(input, init);
                if (attempts === 1) {
                    await response.text();
                    throw new Error("timeout after acceptance");
                }
                return response;
            }),
        );

        setConfig({
            url: `${baseUrl}/api/v1/reportData`,
            projectName: "storefront",
            appId: "web-outbox-dup",
            userId: "user-1",
            batchSize: 1,
        });

        lazyReportBatch({
            type: "error",
            subType: "js",
            msg: "once only",
            stack: "Error: once only",
        });
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);

        await flushReportQueueAsync({ ignoreBackoff: true });
        expect(await listOutboxRecords()).toHaveLength(0);

        const events = (await (
            await nativeFetch(
                `${baseUrl}/api/v1/events?appId=web-outbox-dup&page=1&pageSize=10`,
            )
        ).json()) as { events: { total: number } };
        expect(events.events.total).toBe(1);

        const errors = (await (
            await nativeFetch(`${baseUrl}/api/v1/errors?appId=web-outbox-dup`)
        ).json()) as { items: Array<{ message: string }> };
        expect(errors.items).toHaveLength(1);
        expect(errors.items[0]?.message).toBe("once only");
    });
});
