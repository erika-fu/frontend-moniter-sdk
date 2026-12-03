import "fake-indexeddb/auto";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReportServer } from "../server/index.js";
import { handoffPendingForLifecycle } from "../src/outbox/deliver.js";
import {
    clearOutboxForTests,
    encodeOutboxBody,
    listOutboxRecords,
    resetOutboxConnectionForTests,
} from "../src/outbox/store.js";
import {
    clearReportQueue,
    dispatchReplayBatch,
    flushReportQueueAsync,
    getDeliveryHealth,
    lazyReportBatch,
    resetDeliveryRuntimeForTests,
    resetReportConfig,
    sealReplayChunks,
    setConfig,
    startOutboxDelivery,
    subscribeReports,
} from "../src/report.js";

const nativeFetch = globalThis.fetch;
const URL_PATH = "/api/v1/reportData";
const START = 1_700_000_000_000;

interface ReplayItem {
    type: "replay";
    subType: "event";
    replayId: string;
    sessionId: string;
    replayOffset: number;
    startTime: number;
    event: Record<string, unknown>;
}

function replayItem(
    offset: number,
    event: Record<string, unknown> = { type: 3 },
    replayId = "replay-1",
): ReplayItem {
    return {
        type: "replay",
        subType: "event",
        replayId,
        sessionId: "session-1",
        replayOffset: offset,
        startTime: START + offset,
        event: { ...event, timestamp: START + offset },
    };
}

function ack(init?: RequestInit): Response {
    const envelope = JSON.parse(String(init?.body));
    return new Response(
        JSON.stringify({ status: "accepted", acceptedIds: [envelope.id] }),
        { status: 202, headers: { "Content-Type": "application/json" } },
    );
}

interface Harness {
    sendBeacon: ReturnType<typeof vi.fn>;
    fireWindow(type: string): void;
    fireDocument(type: string): void;
    document: { visibilityState: string };
}

function stubBrowser(): Harness {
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
    const navigatorStub = { userAgent: "vitest", language: "en-US", sendBeacon };
    vi.stubGlobal("window", {
        location: { href: "https://app.example/" },
        navigator: navigatorStub,
        addEventListener: add(windowHandlers),
        document: documentStub,
    });
    vi.stubGlobal("navigator", navigatorStub);
    return {
        sendBeacon,
        document: documentStub,
        fireWindow: (type) => windowHandlers.get(type)?.forEach((fn) => fn()),
        fireDocument: (type) =>
            documentHandlers.get(type)?.forEach((fn) => fn()),
    };
}

function configure(extra: Record<string, unknown> = {}): void {
    setConfig({
        url: URL_PATH,
        projectName: "storefront",
        appId: "web",
        userId: "user-1",
        batchSize: 1,
        ...extra,
    });
}

async function settle(rounds = 25): Promise<void> {
    for (let index = 0; index < rounds; index += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

describe("durable replay chunk delivery", () => {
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

    it("persists a replay chunk with a stable identifier before foreground delivery", async () => {
        const harness = stubBrowser();
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
            throw new Error("offline");
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        dispatchReplayBatch([
            replayItem(0, { type: 2 }),
            replayItem(25),
        ]);
        await flushReportQueueAsync();

        const [stored] = await listOutboxRecords();
        expect(stored?.id).toBe("replay-chunk-replay-1-0");
        expect(stored!.encodedBody).toBeUndefined();
        expect(stored!.envelope).toMatchObject({
            protocolVersion: 1,
            id: "replay-chunk-replay-1-0",
            replayChunk: { replayId: "replay-1", sessionId: "session-1", index: 0 },
            data: [
                { replayId: "replay-1", replayOffset: 0, event: { type: 2 } },
                { replayId: "replay-1", replayOffset: 25 },
            ],
        });
        const init = fetchMock.mock.calls[0]?.[1];
        expect(init?.keepalive).toBeUndefined();
        expect(harness.sendBeacon).not.toHaveBeenCalled();
    });

    it("deletes a replay chunk only when its identifier is acknowledged", async () => {
        stubBrowser();
        const responses: Response[] = [
            new Response(
                JSON.stringify({ status: "accepted", acceptedIds: ["other-id"] }),
                { status: 202, headers: { "Content-Type": "application/json" } },
            ),
        ];
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
            responses.shift() ?? ack(init));
        vi.stubGlobal("fetch", fetchMock);
        configure();

        dispatchReplayBatch([replayItem(0, { type: 2 })]);
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);

        await flushReportQueueAsync({ ignoreBackoff: true });
        expect(await listOutboxRecords()).toHaveLength(0);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const bodies = fetchMock.mock.calls.map(([, init]) => init?.body);
        expect(bodies[1]).toBe(bodies[0]);
    });

    it("keeps notifying subscribers and onReport per event regardless of delivery", async () => {
        stubBrowser();
        vi.stubGlobal("fetch", vi.fn(async () => {
            throw new Error("offline");
        }));
        configure();
        const subscriber = vi.fn();
        const onReport = vi.fn();
        const unsubscribe = subscribeReports(subscriber);

        const items = [replayItem(0, { type: 2 }), replayItem(5)];
        dispatchReplayBatch(items, onReport);
        unsubscribe();

        expect(subscriber.mock.calls.map(([value]) => value)).toEqual(items);
        expect(onReport.mock.calls.map(([value]) => value)).toEqual(items);
    });

    it("numbers chunks per replay and coalesces unsealed events into one chunk", async () => {
        stubBrowser();
        vi.stubGlobal("fetch", vi.fn(async () => {
            throw new Error("offline");
        }));
        configure();

        dispatchReplayBatch([replayItem(0, { type: 2 })]);
        dispatchReplayBatch([replayItem(10)], undefined, { seal: false });
        dispatchReplayBatch([replayItem(20)], undefined, { seal: false });
        sealReplayChunks({ replayId: "replay-1" });
        dispatchReplayBatch([replayItem(0, { type: 2 }, "replay-2")]);
        await flushReportQueueAsync();

        const records = await listOutboxRecords();
        const summary = records
            .map((entry) => {
                const body = entry.envelope as {
                    id: string;
                    data: unknown[];
                };
                return [body.id, body.data.length];
            })
            .sort();
        expect(summary).toEqual([
            ["replay-chunk-replay-1-0", 1],
            ["replay-chunk-replay-1-1", 2],
            ["replay-chunk-replay-2-0", 1],
        ]);
    });

    it("splits data larger than the per-request budget into independently acknowledged chunks", async () => {
        stubBrowser();
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
            ack(init));
        vi.stubGlobal("fetch", fetchMock);
        configure();

        const filler = "x".repeat(200 * 1024);
        dispatchReplayBatch([
            replayItem(0, { type: 2, data: filler }),
            replayItem(1, { type: 3, data: filler }),
            replayItem(2, { type: 3, data: filler }),
        ]);
        await flushReportQueueAsync();

        const bodies = fetchMock.mock.calls.map(([, init]) =>
            JSON.parse(String(init?.body)));
        expect(bodies.map((body) => body.replayChunk.index).sort()).toEqual([0, 1]);
        expect(bodies.every((body) => body.replayChunk.replayId === "replay-1")).toBe(true);
        expect(
            fetchMock.mock.calls.every(([, init]) => init?.keepalive === undefined),
        ).toBe(true);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("never hands replay chunks to Beacon or keepalive while the page is hiding", async () => {
        const harness = stubBrowser();
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
            throw new Error("offline");
        });
        vi.stubGlobal("fetch", fetchMock);
        configure({ batchSize: 100 });

        lazyReportBatch({ type: "behavior", subType: "click" });
        dispatchReplayBatch([replayItem(0, { type: 2 })], undefined, { seal: false });
        await flushReportQueueAsync();
        fetchMock.mockClear();

        harness.document.visibilityState = "hidden";
        harness.fireDocument("visibilitychange");
        harness.fireWindow("pagehide");
        await settle();

        const sent = fetchMock.mock.calls.map(([, init]) =>
            JSON.parse(String(init?.body)));
        expect(sent.every((body) => body.replayChunk === undefined)).toBe(true);
        expect(
            harness.sendBeacon.mock.calls.every(
                ([, data]) => JSON.parse(String(data)).replayChunk === undefined,
            ),
        ).toBe(true);
        // The sealed chunk was persisted, not lost, even though it was not handed off.
        const stored = await listOutboxRecords();
        expect(stored.map((entry) => entry.id)).toContain("replay-chunk-replay-1-0");
    });

    it("excludes replay chunks from lifecycle handoff even when they fit the budget", async () => {
        stubBrowser();
        const fetchMock = vi.fn(async () => {
            throw new Error("offline");
        });
        const sendBeacon = vi.fn(() => true);
        vi.stubGlobal("fetch", fetchMock);
        configure();

        dispatchReplayBatch([replayItem(0, { type: 2 })]);
        await flushReportQueueAsync();
        fetchMock.mockClear();

        const result = handoffPendingForLifecycle(URL_PATH, {
            fetchImpl: fetchMock as unknown as typeof fetch,
            sendBeacon,
        });

        expect(result.handedOff).toEqual([]);
        expect(result.deferred).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(sendBeacon).not.toHaveBeenCalled();
    });

    it("resumes unacknowledged chunks after reload with the original identifiers and error offsets", async () => {
        stubBrowser();
        vi.stubGlobal("fetch", vi.fn(async () => {
            throw new Error("offline");
        }));
        configure();

        dispatchReplayBatch([
            replayItem(0, { type: 2 }),
            replayItem(1500, { type: 3, data: { source: 1 } }),
        ]);
        await flushReportQueueAsync();
        const [before] = await listOutboxRecords();

        // Reload: runtime state and the DB connection are gone, IndexedDB remains.
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        clearReportQueue();
        resetReportConfig();
        stubBrowser();
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
            ack(init));
        vi.stubGlobal("fetch", fetchMock);
        configure();

        startOutboxDelivery();
        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const resent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
        expect(resent.id).toBe(before!.id);
        expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toBe(
            encodeOutboxBody(before!),
        );
        expect(resent.data.map((entry: ReplayItem) => entry.replayOffset)).toEqual([0, 1500]);
        expect(resent.data.every((entry: ReplayItem) => entry.replayId === "replay-1")).toBe(true);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("resumes replay upload when connectivity returns", async () => {
        const harness = stubBrowser();
        let online = false;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            if (!online) throw new Error("offline");
            return ack(init);
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        dispatchReplayBatch([replayItem(0, { type: 2 })]);
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);

        online = true;
        harness.fireWindow("online");
        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("marks an oversize chunk rejected permanently instead of retrying it", async () => {
        stubBrowser();
        const fetchMock = vi.fn(async () =>
            new Response(
                JSON.stringify({ error: "request_too_large", message: "too big" }),
                { status: 413, headers: { "Content-Type": "application/json" } },
            ));
        vi.stubGlobal("fetch", fetchMock);
        configure();

        dispatchReplayBatch([replayItem(0, { type: 2 })]);
        await flushReportQueueAsync();
        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [stored] = await listOutboxRecords();
        expect(stored).toMatchObject({
            id: "replay-chunk-replay-1-0",
            status: "rejected",
            rejection: { status: 413 },
        });
        expect(getDeliveryHealth().permanentRejections).toBe(1);
    });

    it("does not upload replay data through Image mode", async () => {
        stubBrowser();
        const images: unknown[] = [];
        vi.stubGlobal("Image", class {
            set src(value: string) {
                images.push(value);
            }
        });
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
            ack(init));
        vi.stubGlobal("fetch", fetchMock);
        configure({ isImageUpload: true });

        dispatchReplayBatch([replayItem(0, { type: 2 })]);
        await flushReportQueueAsync();

        expect(images).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not stage replay data when reporting is not configured", async () => {
        stubBrowser();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        const onReport = vi.fn();

        dispatchReplayBatch([replayItem(0, { type: 2 })], onReport);
        await settle();

        expect(onReport).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await listOutboxRecords()).toHaveLength(0);
    });
});

describe("replay chunk delivery to the collector", () => {
    const servers: Array<{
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
        await Promise.all(servers.splice(0).map(async ({ server, directory }) => {
            await new Promise<void>((resolve, reject) => {
                server.close((error) => error ? reject(error) : resolve());
            });
            try {
                rmSync(directory, { recursive: true, force: true });
            } catch {
                // SQLite may keep the Windows file handle briefly after close.
            }
        }));
    });

    async function startServer(
        options: { reportMaxBytes?: number } = {},
    ): Promise<string> {
        const directory = mkdtempSync(`${tmpdir()}/replay-delivery-`);
        const server = createReportServer({
            databasePath: `${directory}/monitoring.sqlite`,
            logger: vi.fn(),
            ...options,
        });
        servers.push({ server, directory });
        await new Promise<void>((resolve) => {
            server.listen(0, "127.0.0.1", resolve);
        });
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    async function replays(baseUrl: string): Promise<{
        items: Array<Record<string, unknown>>;
    }> {
        return (await nativeFetch(
            `${baseUrl}/api/v1/replays?appId=web`,
        )).json() as Promise<{ items: Array<Record<string, unknown>> }>;
    }

    it("recovers a replay with a Full Snapshot after an offline interruption and error navigation offset", async () => {
        const baseUrl = await startServer();
        stubBrowser();
        let online = false;
        vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
            if (!online) throw new Error("offline");
            return nativeFetch(`${baseUrl}${input}`, init);
        });
        configure();

        // Pre-error segment (Full Snapshot first), then the error and a tail chunk.
        dispatchReplayBatch([
            replayItem(0, { type: 2 }),
            replayItem(300),
        ]);
        lazyReportBatch({
            type: "error",
            subType: "js",
            msg: "cart failed",
            stack: "Error: cart failed",
            replayId: "replay-1",
            sessionId: "session-1",
            replayOffset: 300,
        });
        dispatchReplayBatch([replayItem(900)], undefined, { seal: false });
        sealReplayChunks({ replayId: "replay-1" });
        await flushReportQueueAsync();
        expect((await listOutboxRecords()).length).toBeGreaterThan(1);
        expect((await replays(baseUrl)).items).toHaveLength(0);

        online = true;
        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(await listOutboxRecords()).toHaveLength(0);
        const list = await replays(baseUrl);
        expect(list.items[0]).toMatchObject({
            replayId: "replay-1",
            status: "ready",
            chunkCount: 2,
            missingChunks: [],
            eventCount: 3,
            errorCount: 1,
            duration: 900,
        });

        // Existing replay detail path: the error's offset is inside the playable range.
        const detail = await (await nativeFetch(
            `${baseUrl}/api/v1/replays/replay-1?appId=web`,
        )).json() as {
            session: { duration: number };
            events: Array<{ replayOffset: number; event: { type: number } }>;
        };
        expect(detail.events[0]?.event.type).toBe(2);
        expect(detail.events.map((item) => item.replayOffset)).toEqual([0, 300, 900]);
        const errors = await (await nativeFetch(
            `${baseUrl}/api/v1/errors?appId=web`,
        )).json() as { items: Array<{ fingerprint: string }> };
        const issue = await (await nativeFetch(
            `${baseUrl}/api/v1/errors/${encodeURIComponent(errors.items[0]!.fingerprint)}`,
        )).json() as {
            events: {
                items: Array<{ data: { replayId: string; replayOffset: number } }>;
            };
        };
        expect(issue.events.items[0]?.data.replayId).toBe("replay-1");
        const errorOffset = issue.events.items[0]!.data.replayOffset;
        expect(errorOffset).toBe(300);
        expect(errorOffset).toBeLessThanOrEqual(detail.session.duration);
        expect(detail.events.some((item) => item.replayOffset === errorOffset)).toBe(true);
    });

    it("re-sends an uncertain chunk without duplicating stored events", async () => {
        const baseUrl = await startServer();
        stubBrowser();
        let failAfterAcceptance = true;
        vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
            const response = await nativeFetch(`${baseUrl}${input}`, init);
            if (failAfterAcceptance) {
                failAfterAcceptance = false;
                throw new Error("timeout after server acceptance");
            }
            return response;
        });
        configure();

        dispatchReplayBatch([replayItem(0, { type: 2 }), replayItem(40)]);
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);

        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(await listOutboxRecords()).toHaveLength(0);
        expect((await replays(baseUrl)).items[0]).toMatchObject({
            eventCount: 2,
            chunkCount: 1,
            status: "ready",
        });
    });

    it("rejects an oversize chunk permanently and leaves the replay absent", async () => {
        const baseUrl = await startServer({ reportMaxBytes: 4096 });
        stubBrowser();
        vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
            nativeFetch(`${baseUrl}${input}`, init));
        configure();

        dispatchReplayBatch([
            replayItem(0, { type: 2, data: "x".repeat(8192) }),
        ]);
        await flushReportQueueAsync();

        const [stored] = await listOutboxRecords();
        expect(stored).toMatchObject({ status: "rejected", rejection: { status: 413 } });
        expect((await replays(baseUrl)).items).toHaveLength(0);
    });
});
