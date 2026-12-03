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
    flushReportQueueAsync,
    lazyReportBatch,
    resetDeliveryRuntimeForTests,
    resetReportConfig,
    setConfig,
    startOutboxDelivery,
} from "../src/report.js";

const URL = "/api/v1/reportData";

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

function configure(batchSize = 1): void {
    setConfig({
        url: URL,
        projectName: "storefront",
        appId: "web",
        userId: "user-1",
        release: "1.0.0",
        batchSize,
    });
}

describe("ordinary report structured delivery", () => {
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

    it("persists a normal batch as a structured envelope and JSON-encodes it only at transport", async () => {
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

        expect(
            lazyReportBatch({ type: "behavior", subType: "click" }),
        ).toBe(true);
        await flushReportQueueAsync();

        expect(observed).toBeDefined();
        expect(observed!.record.encodedBody).toBeUndefined();
        expect(observed!.record.envelope).toMatchObject({
            protocolVersion: 1,
            data: [{ type: "behavior", subType: "click" }],
        });
        expect(observed!.body).toBe(JSON.stringify(observed!.record.envelope));
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(await listOutboxRecords()).toHaveLength(0);

        // Error batches use the same structured envelope + encode-at-transport path.
        observed = undefined;
        expect(lazyReportBatch({ type: "error", message: "boom" })).toBe(true);
        await flushReportQueueAsync();
        expect(observed!.record.encodedBody).toBeUndefined();
        expect(observed!.record.envelope).toMatchObject({
            data: [{ type: "error", message: "boom" }],
        });
        expect(observed!.record.category).toBe("error");
        expect(observed!.body).toBe(JSON.stringify(observed!.record.envelope));
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("retries the same frozen event id and business meaning without recollecting", async () => {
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

        lazyReportBatch({ type: "performance", name: "LCP", value: 1200 });
        await flushReportQueueAsync();

        const [stored] = await listOutboxRecords();
        const frozen = structuredClone(stored!.envelope);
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
        expect(JSON.parse(bodies[0]!).id).toBe(stored!.id);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("deletes a record only when the collector acknowledgement names its event id", async () => {
        stubBrowser();
        let attempt = 0;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            attempt += 1;
            const envelope = JSON.parse(String(init?.body));
            if (attempt === 1) {
                return new Response(
                    JSON.stringify({
                        status: "accepted",
                        acceptedIds: ["someone-else"],
                    }),
                    {
                        status: 202,
                        headers: { "Content-Type": "application/json" },
                    },
                );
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
        configure();

        lazyReportBatch({ type: "error", message: "boom" });
        await flushReportQueueAsync();

        const pending = await listOutboxRecords();
        expect(pending).toHaveLength(1);
        expect(pending[0]?.id).toBeDefined();
        expect(pending[0]?.status).not.toBe("rejected");

        await flushReportQueueAsync({ ignoreBackoff: true });
        expect(await listOutboxRecords()).toHaveLength(0);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("lifecycle handoff encodes the frozen envelope at the transport boundary without acknowledging", async () => {
        const browser = stubBrowser();
        vi.stubGlobal("fetch", undefined);
        configure();
        startOutboxDelivery();
        await settle();

        lazyReportBatch({ type: "behavior", subType: "click" });
        // Force stage+persist without a working fetch so the record stays pending.
        await flushReportQueueAsync();
        const [stored] = await listOutboxRecords();
        expect(stored?.envelope).toBeDefined();
        expect(stored?.encodedBody).toBeUndefined();
        const expectedWire = encodeOutboxBody(stored!);

        browser.document.visibilityState = "hidden";
        browser.fireDocument("visibilitychange");
        await settle();

        expect(browser.sendBeacon).toHaveBeenCalledTimes(1);
        expect(browser.sendBeacon.mock.calls[0]?.[0]).toBe(URL);
        expect(browser.sendBeacon.mock.calls[0]?.[1]).toBe(expectedWire);
        // Beacon acceptance is never a collector acknowledgement.
        expect(await listOutboxRecords()).toHaveLength(1);
        expect(getDeliveryHealth().pendingRecords).toBe(1);

        browser.sendBeacon.mockClear();
        browser.fireWindow("pagehide");
        await settle();
        // Still pending; second handoff may retry the same frozen wire body.
        expect(await listOutboxRecords()).toHaveLength(1);
        if (browser.sendBeacon.mock.calls.length > 0) {
            expect(browser.sendBeacon.mock.calls[0]?.[1]).toBe(expectedWire);
        }
    });

    it("permanently rejects a record whose frozen envelope cannot be JSON-encoded at transport", async () => {
        stubBrowser();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const record: OutboxRecord = {
            id: "bigint-envelope",
            envelope: {
                protocolVersion: 1,
                id: "bigint-envelope",
                data: [{ type: "behavior", subType: "click" }],
            },
            createdAt: Date.now(),
            category: "normal",
        };
        expect(await enqueueRecord(record)).toBe("persisted");

        // Corrupt the frozen envelope after admission so capacity saw real bytes.
        const unencodable: OutboxRecord = {
            ...record,
            envelope: {
                protocolVersion: 1,
                id: "bigint-envelope",
                data: [{ type: "behavior", value: 1n }],
            },
        };
        expect(() => encodeOutboxBody(unencodable)).toThrow();
        await saveRecord(unencodable);

        const outcome = await deliverOutboxRecord(unencodable, URL);
        expect(outcome).toEqual({
            kind: "rejected",
            id: "bigint-envelope",
            status: 0,
            reason: expect.stringMatching(/bigint|serialize|Do not know/i),
        });
        expect(fetchMock).not.toHaveBeenCalled();

        const [stored] = await listOutboxRecords();
        expect(stored?.status).toBe("rejected");
        expect(stored?.rejection?.reason).toMatch(/bigint|serialize|Do not know/i);
        expect(getDeliveryHealth().permanentRejections).toBeGreaterThanOrEqual(
            1,
        );
    });

    it("lifecycle handoff permanently rejects when the frozen envelope cannot be encoded", async () => {
        stubBrowser();
        vi.stubGlobal("fetch", undefined);
        const sendBeacon = vi.fn(() => true);
        const record: OutboxRecord = {
            id: "beacon-bigint",
            envelope: {
                protocolVersion: 1,
                id: "beacon-bigint",
                data: [{ type: "behavior", subType: "click" }],
            },
            createdAt: Date.now(),
            category: "normal",
        };
        expect(await enqueueRecord(record)).toBe("persisted");
        await saveRecord({
            ...record,
            envelope: {
                protocolVersion: 1,
                id: "beacon-bigint",
                data: [{ type: "behavior", value: 2n }],
            },
        });

        const result = handoffPendingForLifecycle(URL, { sendBeacon });
        await settle();

        expect(sendBeacon).not.toHaveBeenCalled();
        expect(result.handedOff).toEqual([]);
        const [stored] = await listOutboxRecords();
        expect(stored?.status).toBe("rejected");
        expect(stored?.id).toBe("beacon-bigint");
    });
});
