import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    deliverOutboxRecord,
    handoffPendingForLifecycle,
} from "../src/outbox/deliver.js";
import {
    enqueueRecord,
    getDeliveryHealth,
    saveRecord,
} from "../src/outbox/queue.js";
import {
    clearOutboxForTests,
    encodeOutboxBody,
    listOutboxRecords,
    resetOutboxConnectionForTests,
    type OutboxRecord,
} from "../src/outbox/store.js";
import {
    clearReportQueue,
    dispatchReplayBatch,
    flushReportQueueAsync,
    resetDeliveryRuntimeForTests,
    resetReportConfig,
    sealReplayChunks,
    setConfig,
} from "../src/report.js";

const URL = "/api/v1/reportData";
const START = 1_700_000_000_000;

async function settle(rounds = 25): Promise<void> {
    for (let index = 0; index < rounds; index += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

interface BrowserHarness {
    document: { visibilityState: string };
    sendBeacon: ReturnType<typeof vi.fn>;
    fireWindow(type: string): void;
    fireDocument(type: string): void;
}

function stubBrowser(href = "https://app.example/checkout"): BrowserHarness {
    const windowHandlers = new Map<string, Array<() => void>>();
    const documentHandlers = new Map<string, Array<() => void>>();
    const add =
        (registry: Map<string, Array<() => void>>) =>
        (type: string, handler: () => void) => {
            registry.set(type, [...(registry.get(type) ?? []), handler]);
        };
    const sendBeacon = vi.fn((_url: string, _data: string) => true);
    const documentStub = {
        visibilityState: "visible",
        addEventListener: add(documentHandlers),
    };
    const navigatorStub = {
        userAgent: "vitest-ua",
        language: "en-US",
        sendBeacon,
    };
    vi.stubGlobal("window", {
        location: { href },
        navigator: navigatorStub,
        addEventListener: add(windowHandlers),
        document: documentStub,
    });
    vi.stubGlobal("navigator", navigatorStub);
    return {
        document: documentStub,
        sendBeacon,
        fireWindow: (type) => windowHandlers.get(type)?.forEach((fn) => fn()),
        fireDocument: (type) =>
            documentHandlers.get(type)?.forEach((fn) => fn()),
    };
}

function configure(extra: Record<string, unknown> = {}): void {
    setConfig({
        url: URL,
        projectName: "storefront",
        appId: "web",
        userId: "user-1",
        release: "1.0.0",
        batchSize: 1,
        ...extra,
    });
}

function replayItem(
    offset: number,
    event: Record<string, unknown> = { type: 3 },
    replayId = "replay-1",
) {
    return {
        type: "replay" as const,
        subType: "event" as const,
        replayId,
        sessionId: "session-1",
        replayOffset: offset,
        startTime: START + offset,
        event: { ...event, timestamp: START + offset },
    };
}

describe("replay structured delivery", () => {
    beforeEach(async () => {
        resetReportConfig();
        clearReportQueue();
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        await clearOutboxForTests();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    afterEach(async () => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        await clearOutboxForTests();
    });

    it("persists a Replay chunk as a structured envelope and JSON-encodes it only at transport", async () => {
        stubBrowser();
        let observed: { record: OutboxRecord; body: string } | undefined;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            const body = String(init?.body);
            const [record] = await listOutboxRecords();
            observed = { record: record!, body };
            const envelope = JSON.parse(body);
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
        configure();

        dispatchReplayBatch([
            replayItem(0, { type: 2 }),
            replayItem(25),
        ]);
        await flushReportQueueAsync();

        expect(observed).toBeDefined();
        expect(observed!.record.encodedBody).toBeUndefined();
        expect(observed!.record.kind).toBe("replay-chunk");
        expect(observed!.record.category).toBe("replay");
        expect(observed!.record.envelope).toMatchObject({
            protocolVersion: 1,
            id: "replay-chunk-replay-1-0",
            replayChunk: {
                replayId: "replay-1",
                sessionId: "session-1",
                index: 0,
            },
            data: [
                { replayId: "replay-1", replayOffset: 0, event: { type: 2 } },
                { replayId: "replay-1", replayOffset: 25 },
            ],
        });
        expect(observed!.body).toBe(JSON.stringify(observed!.record.envelope));
        expect(initKeepaliveUndefined(fetchMock)).toBe(true);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("retries the same frozen replay id, chunk index, chunk id, and content without recollection", async () => {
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
        configure();

        dispatchReplayBatch([
            replayItem(0, { type: 2 }),
            replayItem(1500, { type: 3, data: { source: 1 } }),
        ]);
        await flushReportQueueAsync();

        const [stored] = await listOutboxRecords();
        const frozen = structuredClone(stored!.envelope);
        expect(stored!.id).toBe("replay-chunk-replay-1-0");
        expect(stored!.encodedBody).toBeUndefined();

        (window as Window & { location: { href: string } }).location.href =
            "https://app.example/elsewhere";
        setConfig({
            url: URL,
            projectName: "mutated-project",
            appId: "web",
            userId: "mutated-user",
            release: "9.9.9",
            batchSize: 1,
        });

        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(bodies).toHaveLength(2);
        expect(JSON.parse(bodies[0]!)).toEqual(frozen);
        expect(JSON.parse(bodies[1]!)).toEqual(frozen);
        expect(JSON.parse(bodies[0]!).id).toBe("replay-chunk-replay-1-0");
        expect(JSON.parse(bodies[0]!).replayChunk).toEqual({
            replayId: "replay-1",
            sessionId: "session-1",
            index: 0,
        });
        expect(
            JSON.parse(bodies[0]!).data.map(
                (entry: { replayOffset: number }) => entry.replayOffset,
            ),
        ).toEqual([0, 1500]);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("deletes only the acknowledged Replay chunk record", async () => {
        stubBrowser();
        let acknowledgeReplay1 = false;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            const envelope = JSON.parse(String(init?.body));
            const acceptedIds =
                envelope.id === "replay-chunk-replay-1-0" && !acknowledgeReplay1
                    ? ["someone-else"]
                    : [envelope.id];
            return new Response(
                JSON.stringify({
                    status: "accepted",
                    acceptedIds,
                }),
                {
                    status: 202,
                    headers: { "Content-Type": "application/json" },
                },
            );
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        dispatchReplayBatch([replayItem(0, { type: 2 })]);
        dispatchReplayBatch([replayItem(0, { type: 2 }, "replay-2")]);
        await flushReportQueueAsync();

        // Only replay-2 was named in acceptedIds; replay-1 must remain.
        expect((await listOutboxRecords()).map((entry) => entry.id)).toEqual([
            "replay-chunk-replay-1-0",
        ]);

        acknowledgeReplay1 = true;
        await flushReportQueueAsync({ ignoreBackoff: true });
        expect(await listOutboxRecords()).toHaveLength(0);
        expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    });

    it("splits oversized Replay data into independently ordered chunk records", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();

        const filler = "x".repeat(200 * 1024);
        dispatchReplayBatch([
            replayItem(0, { type: 2, data: filler }),
            replayItem(1, { type: 3, data: filler }),
            replayItem(2, { type: 3, data: filler }),
        ]);
        await flushReportQueueAsync();

        const sized = (await listOutboxRecords())
            .map((entry) => {
                const body = entry.envelope as { replayChunk: { index: number } };
                return [entry.id, body.replayChunk.index] as const;
            })
            .sort((left, right) => left[1] - right[1]);
        expect(sized).toEqual([
            ["replay-chunk-replay-1-0", 0],
            ["replay-chunk-replay-1-1", 1],
        ]);
    });

    it("seals unsealed Replay events after the timed flush window", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

        dispatchReplayBatch(
            [replayItem(0, { type: 2 }, "replay-timed")],
            undefined,
            { seal: false },
        );
        expect(await listOutboxRecords()).toHaveLength(0);

        vi.advanceTimersByTime(1000);
        vi.useRealTimers();
        await flushReportQueueAsync();

        expect((await listOutboxRecords()).map((entry) => entry.id)).toEqual([
            "replay-chunk-replay-timed-0",
        ]);
    });

    it("page-hide seals open Replay chunks but never uses Beacon or keepalive", async () => {
        const browser = stubBrowser();
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
            throw new Error("offline");
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        dispatchReplayBatch(
            [replayItem(0, { type: 2 }, "replay-hide")],
            undefined,
            { seal: false },
        );
        expect(await listOutboxRecords()).toHaveLength(0);

        browser.document.visibilityState = "hidden";
        browser.fireDocument("visibilitychange");
        browser.fireWindow("pagehide");
        await settle();

        expect((await listOutboxRecords()).map((entry) => entry.id)).toEqual([
            "replay-chunk-replay-hide-0",
        ]);
        expect(browser.sendBeacon).not.toHaveBeenCalled();
        expect(
            fetchMock.mock.calls.every(([, init]) => {
                try {
                    return JSON.parse(String(init?.body)).replayChunk === undefined;
                } catch {
                    return true;
                }
            }),
        ).toBe(true);

        const result = handoffPendingForLifecycle(URL, {
            fetchImpl: fetchMock as unknown as typeof fetch,
            sendBeacon: browser.sendBeacon,
        });
        expect(result.handedOff).toEqual([]);
        expect(browser.sendBeacon).not.toHaveBeenCalled();
    });

    it("consumes a chunk index when sealing fails so later chunks leave an incomplete gap", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();

        // A non-cloneable payload makes freezeEnvelope throw; the index is still consumed.
        dispatchReplayBatch([
            {
                ...replayItem(0, { type: 2 }),
                event: {
                    type: 2,
                    timestamp: START,
                    bad: () => "not structured-cloneable",
                },
            },
        ]);
        await settle();
        expect(await listOutboxRecords()).toHaveLength(0);

        dispatchReplayBatch([replayItem(10)]);
        await flushReportQueueAsync();

        const [stored] = await listOutboxRecords();
        expect(stored?.id).toBe("replay-chunk-replay-1-1");
        expect(stored?.envelope).toMatchObject({
            replayChunk: { replayId: "replay-1", index: 1 },
        });
    });

    it("permanently rejects a Replay record whose frozen envelope cannot be JSON-encoded at transport", async () => {
        stubBrowser();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const record: OutboxRecord = {
            id: "replay-chunk-replay-bad-0",
            envelope: {
                protocolVersion: 1,
                id: "replay-chunk-replay-bad-0",
                replayChunk: { replayId: "replay-bad", index: 0 },
                data: [replayItem(0, { type: 2 })],
            },
            createdAt: Date.now(),
            kind: "replay-chunk",
            category: "replay",
        };
        expect(await enqueueRecord(record)).toBe("persisted");

        const unencodable: OutboxRecord = {
            ...record,
            envelope: {
                protocolVersion: 1,
                id: "replay-chunk-replay-bad-0",
                replayChunk: { replayId: "replay-bad", index: 0 },
                data: [{ type: "replay", value: 1n }],
            },
        };
        expect(() => encodeOutboxBody(unencodable)).toThrow();
        await saveRecord(unencodable);

        const outcome = await deliverOutboxRecord(unencodable, URL);
        expect(outcome).toEqual({
            kind: "rejected",
            id: "replay-chunk-replay-bad-0",
            status: 0,
            reason: expect.stringMatching(/bigint|serialize|Do not know/i),
        });
        expect(fetchMock).not.toHaveBeenCalled();

        const [stored] = await listOutboxRecords();
        expect(stored?.status).toBe("rejected");
        expect(stored?.kind).toBe("replay-chunk");
        expect(getDeliveryHealth().permanentRejections).toBeGreaterThanOrEqual(
            1,
        );
    });

    it("keeps ordering across coalesced unsealed events sealed by sealReplayChunks", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();

        dispatchReplayBatch([replayItem(0, { type: 2 })]);
        dispatchReplayBatch([replayItem(10)], undefined, { seal: false });
        dispatchReplayBatch([replayItem(20)], undefined, { seal: false });
        sealReplayChunks({ replayId: "replay-1" });
        await flushReportQueueAsync();

        const summary = (await listOutboxRecords())
            .map((entry) => {
                const body = entry.envelope as {
                    id: string;
                    data: unknown[];
                    replayChunk: { index: number };
                };
                return [body.id, body.replayChunk.index, body.data.length] as const;
            })
            .sort((left, right) => left[1] - right[1]);
        expect(summary).toEqual([
            ["replay-chunk-replay-1-0", 0, 1],
            ["replay-chunk-replay-1-1", 1, 2],
        ]);
    });
});

function initKeepaliveUndefined(
    fetchMock: ReturnType<typeof vi.fn>,
): boolean {
    return fetchMock.mock.calls.every(
        ([, init]) => (init as RequestInit | undefined)?.keepalive === undefined,
    );
}
