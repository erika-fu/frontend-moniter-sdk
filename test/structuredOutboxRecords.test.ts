import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverOutboxRecord } from "../src/outbox/deliver.js";
import {
    enqueueRecord,
    getDeliveryHealth,
} from "../src/outbox/queue.js";
import {
    clearOutboxForTests,
    listOutboxRecords,
    putOutboxRecord,
    resetOutboxConnectionForTests,
    type OutboxRecord,
} from "../src/outbox/store.js";
import {
    clearReportQueue,
    dispatchReplayBatch,
    flushReportQueueAsync,
    lazyReportBatch,
    resetDeliveryRuntimeForTests,
    resetReportConfig,
    setConfig,
} from "../src/report.js";

function stubBrowser(href = "https://app.example/checkout"): void {
    vi.stubGlobal("window", {
        location: { href },
        navigator: {
            userAgent: "vitest-ua",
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

describe("structured Outbox records", () => {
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

    it("persists ordinary reports as a structured envelope, not a JSON string body", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("network down");
            }),
        );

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

        const [stored] = await listOutboxRecords();
        expect(stored).toBeDefined();
        expect(stored!.encodedBody).toBeUndefined();
        expect(stored!.envelope).toMatchObject({
            protocolVersion: 1,
            id: stored!.id,
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            data: [{ type: "behavior", subType: "click" }],
        });
        expect(typeof stored!.envelope).toBe("object");
    });

    it("persists Replay chunks as a structured envelope, not a JSON string body", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("network down");
            }),
        );

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 1,
        });

        dispatchReplayBatch([
            {
                type: "replay",
                subType: "event",
                replayId: "replay-1",
                sessionId: "session-1",
                replayOffset: 0,
                startTime: 1_700_000_000_000,
                event: { type: 2, timestamp: 1_700_000_000_000 },
            },
        ]);
        await flushReportQueueAsync();

        const [stored] = await listOutboxRecords();
        expect(stored).toBeDefined();
        expect(stored!.kind).toBe("replay-chunk");
        expect(stored!.encodedBody).toBeUndefined();
        expect(stored!.envelope).toMatchObject({
            protocolVersion: 1,
            id: "replay-chunk-replay-1-0",
            replayChunk: {
                replayId: "replay-1",
                sessionId: "session-1",
                index: 0,
            },
            data: [
                {
                    type: "replay",
                    replayId: "replay-1",
                    replayOffset: 0,
                },
            ],
        });
    });

    it("loads, delivers, acknowledges, and removes a legacy encodedBody record", async () => {
        stubBrowser();
        const legacyBody = JSON.stringify({
            protocolVersion: 1,
            id: "legacy-id-1",
            projectName: "storefront",
            appId: "web",
            sessionId: "session-legacy",
            timestamp: 1_700_000_000_100,
            release: "0.9.0",
            userId: "user-1",
            user: { id: "user-1" },
            environment: {
                url: "https://legacy.example/",
                userAgent: "old-sdk",
                language: "en-US",
            },
            data: [{ type: "behavior", subType: "click" }],
        });
        const legacy: OutboxRecord = {
            id: "legacy-id-1",
            encodedBody: legacyBody,
            createdAt: 1_700_000_000_000,
            category: "normal",
        };
        await putOutboxRecord(legacy);

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 1,
        });

        const loaded = await listOutboxRecords();
        expect(loaded).toHaveLength(1);
        expect(loaded[0]?.encodedBody).toBe(legacyBody);
        expect(loaded[0]?.envelope).toBeUndefined();

        let attempts = 0;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            expect(init?.body).toBe(legacyBody);
            attempts += 1;
            if (attempts === 1) {
                throw new Error("transient");
            }
            return new Response(
                JSON.stringify({
                    status: "accepted",
                    acceptedIds: ["legacy-id-1"],
                }),
                {
                    status: 202,
                    headers: { "Content-Type": "application/json" },
                },
            );
        });
        vi.stubGlobal("fetch", fetchMock);

        const first = await deliverOutboxRecord(
            loaded[0]!,
            "/api/v1/reportData",
        );
        expect(first.kind).toBe("retry");
        const pending = await listOutboxRecords();
        expect(pending).toHaveLength(1);
        expect(pending[0]?.encodedBody).toBe(legacyBody);

        const outcome = await deliverOutboxRecord(
            pending[0]!,
            "/api/v1/reportData",
        );
        expect(outcome).toEqual({
            kind: "acknowledged",
            id: "legacy-id-1",
            latencyMs: expect.any(Number),
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("keeps id, timestamp, environment, and payload frozen after enqueue", async () => {
        stubBrowser("https://app.example/checkout");
        const bodies: string[] = [];
        let attempts = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init?: RequestInit) => {
                attempts += 1;
                bodies.push(String(init?.body));
                if (attempts === 1) {
                    throw new Error("offline");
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
            }),
        );

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            release: "1.0.0",
            batchSize: 1,
        });

        lazyReportBatch({ type: "behavior", subType: "click" });
        await flushReportQueueAsync();

        const [stored] = await listOutboxRecords();
        const frozen = stored!.envelope as {
            id: string;
            timestamp: number;
            environment: { url: string };
            projectName: string;
            userId: string;
            data: unknown[];
        };
        expect(frozen).toMatchObject({
            environment: { url: "https://app.example/checkout" },
            projectName: "storefront",
            userId: "user-1",
            data: [{ type: "behavior", subType: "click" }],
        });
        expect(frozen.id).toBe(stored!.id);
        expect(typeof frozen.timestamp).toBe("number");
        const frozenSnapshot = structuredClone(frozen);

        // Mutate runtime context after enqueue; retries must not recollect.
        (window as Window & { location: { href: string } }).location.href =
            "https://app.example/elsewhere";
        setConfig({
            url: "/api/v1/reportData",
            projectName: "mutated-project",
            appId: "web",
            userId: "mutated-user",
            release: "9.9.9",
            batchSize: 1,
        });

        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(bodies).toHaveLength(2);
        const first = JSON.parse(bodies[0]!);
        const second = JSON.parse(bodies[1]!);
        expect(first).toEqual(frozenSnapshot);
        expect(second).toEqual(frozenSnapshot);
        expect(first.id).toBe(frozenSnapshot.id);
        expect(first.timestamp).toBe(frozenSnapshot.timestamp);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("counts capacity and delivery-health bytes for structured and legacy records", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );

        setConfig({
            url: "/api/v1/reportData",
            projectName: "storefront",
            appId: "web",
            userId: "user-1",
            batchSize: 1,
            outbox: {
                normal: { maxRecords: 10, maxBytes: 1024 * 1024 },
            },
        });

        const legacyBody = JSON.stringify({
            id: "legacy-bytes",
            data: ["x".repeat(50)],
        });
        const legacy: OutboxRecord = {
            id: "legacy-bytes",
            encodedBody: legacyBody,
            createdAt: Date.now(),
            category: "normal",
        };
        expect(await enqueueRecord(legacy)).toBe("persisted");

        lazyReportBatch({ type: "behavior", subType: "click" });
        await flushReportQueueAsync();

        const stored = await listOutboxRecords();
        expect(stored).toHaveLength(2);
        const structured = stored.find((item) => item.id !== "legacy-bytes");
        expect(structured?.envelope).toBeDefined();
        expect(structured?.encodedBody).toBeUndefined();

        const legacyBytes = new TextEncoder().encode(legacyBody).byteLength;
        const structuredBytes = new TextEncoder().encode(
            JSON.stringify(structured!.envelope),
        ).byteLength;

        const health = getDeliveryHealth();
        expect(health.pendingRecords).toBe(2);
        expect(health.pendingBytes).toBe(legacyBytes + structuredBytes);
        expect(health.capacity.normal.records).toBe(2);
        expect(health.capacity.normal.bytes).toBe(legacyBytes + structuredBytes);
    });
});
