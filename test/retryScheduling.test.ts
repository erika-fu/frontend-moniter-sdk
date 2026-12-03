import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    BACKOFF_MAX_MS,
    backoffDelayMs,
    parseRetryAfterMs,
} from "../src/outbox/backoff.js";
import { LIFECYCLE_BUDGET_BYTES } from "../src/outbox/deliver.js";
import { enqueueRecord } from "../src/outbox/queue.js";
import {
    clearOutboxForTests,
    encodeOutboxBody,
    listOutboxRecords,
    outboxRecordBytes,
    putOutboxRecord,
    resetOutboxConnectionForTests,
    type OutboxRecord,
} from "../src/outbox/store.js";
import {
    clearReportQueue,
    flushReportQueueAsync,
    getDeliveryHealth,
    lazyReportBatch,
    resetDeliveryRuntimeForTests,
    resetReportConfig,
    setConfig,
    startOutboxDelivery,
} from "../src/report.js";

const URL = "/api/v1/reportData";
const START = new Date("2026-01-01T00:00:00.000Z").getTime();

/** Let real IndexedDB and promise work finish while timers stay faked. */
async function settle(rounds = 25): Promise<void> {
    for (let index = 0; index < rounds; index += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

function ackResponse(init?: RequestInit): Response {
    const envelope = JSON.parse(String(init?.body));
    return new Response(
        JSON.stringify({ status: "accepted", acceptedIds: [envelope.id] }),
        { status: 202, headers: { "Content-Type": "application/json" } },
    );
}

function errorResponse(
    status: number,
    headers: Record<string, string> = {},
): Response {
    return new Response(JSON.stringify({ error: "x", message: "x" }), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
    });
}

interface BrowserHarness {
    document: { visibilityState: string };
    sendBeacon: ReturnType<typeof vi.fn>;
    fireWindow(type: string): void;
    fireDocument(type: string): void;
}

function stubBrowser(): BrowserHarness {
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
        userAgent: "vitest",
        language: "en-US",
        sendBeacon,
    };
    vi.stubGlobal("window", {
        location: { href: "https://app.example/" },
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
        batchSize,
    });
}

function record(id: string, bytes: number, createdAt = START): OutboxRecord {
    const filler = "x".repeat(bytes);
    return {
        id,
        encodedBody: JSON.stringify({
            protocolVersion: 1,
            id,
            data: [{ filler }],
        }),
        createdAt,
    };
}

describe("backoff policy", () => {
    it("grows exponentially, applies jitter, and stays bounded", () => {
        expect(backoffDelayMs(1, () => 0)).toBe(500);
        expect(backoffDelayMs(1, () => 1)).toBe(1000);
        expect(backoffDelayMs(3, () => 0)).toBe(2000);
        expect(backoffDelayMs(3, () => 1)).toBe(4000);
        expect(backoffDelayMs(3, () => 0.5)).toBe(3000);
        expect(backoffDelayMs(500, () => 1)).toBe(BACKOFF_MAX_MS);
        expect(backoffDelayMs(500, () => 0)).toBe(BACKOFF_MAX_MS / 2);
    });

    it("parses Retry-After seconds and dates, floors tiny delays, and rejects junk", () => {
        expect(parseRetryAfterMs("5", START)).toBe(5000);
        expect(parseRetryAfterMs("0", START)).toBe(1000);
        expect(parseRetryAfterMs("999999999", START)).toBe(60 * 60_000);
        expect(
            parseRetryAfterMs(new Date(START + 12_000).toUTCString(), START),
        ).toBe(12_000);
        expect(parseRetryAfterMs("soon", START)).toBeUndefined();
        expect(parseRetryAfterMs(null, START)).toBeUndefined();
    });
});

describe("retry scheduling and lifecycle handoff", () => {
    beforeEach(async () => {
        resetReportConfig();
        clearReportQueue();
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        await clearOutboxForTests();
        vi.unstubAllGlobals();
    });

    afterEach(async () => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        await clearOutboxForTests();
    });

    function fakeTime(): void {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        vi.setSystemTime(START);
    }

    it("retries on a bounded, jittered backoff timer and recovers when the delay expires", async () => {
        fakeTime();
        stubBrowser();
        let attempt = 0;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            attempt += 1;
            if (attempt === 1) {
                throw new Error("offline");
            }
            return ackResponse(init);
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "error", message: "boom" });
        await flushReportQueueAsync();

        const [pending] = await listOutboxRecords();
        expect(pending?.attempts).toBe(1);
        const delay = (pending?.nextAttemptAt ?? 0) - START;
        expect(delay).toBeGreaterThanOrEqual(500);
        expect(delay).toBeLessThanOrEqual(1000);

        await vi.advanceTimersByTimeAsync(delay - 1);
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(await listOutboxRecords()).toHaveLength(0);
        expect(getDeliveryHealth()).toMatchObject({
            pendingRecords: 0,
            retryCount: 1,
        });
    });

    it("doubles the backoff ceiling on consecutive failures", async () => {
        fakeTime();
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();

        lazyReportBatch({ type: "error", message: "boom" });
        await flushReportQueueAsync();
        await flushReportQueueAsync({ ignoreBackoff: true });
        await flushReportQueueAsync({ ignoreBackoff: true });

        const [pending] = await listOutboxRecords();
        expect(pending?.attempts).toBe(3);
        const delay = (pending?.nextAttemptAt ?? 0) - START;
        expect(delay).toBeGreaterThanOrEqual(2000);
        expect(delay).toBeLessThanOrEqual(4000);
        expect(getDeliveryHealth().retryCount).toBe(3);
    });

    it("honours server Retry-After exactly, even when the browser reports online", async () => {
        fakeTime();
        const browser = stubBrowser();
        let attempt = 0;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            attempt += 1;
            return attempt === 1
                ? errorResponse(503, { "Retry-After": "7" })
                : ackResponse(init);
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "error", message: "busy" });
        await flushReportQueueAsync();

        const [pending] = await listOutboxRecords();
        expect(pending?.nextAttemptAt).toBe(START + 7000);
        expect(pending?.serverHoldUntil).toBe(START + 7000);

        await vi.advanceTimersByTimeAsync(2000);
        browser.fireWindow("online");
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(5000);
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("recovers from offline to online without waiting for the backoff delay", async () => {
        fakeTime();
        const browser = stubBrowser();
        let online = false;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            if (!online) {
                throw new TypeError("Failed to fetch");
            }
            return ackResponse(init);
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "performance", subType: "fcp", value: 1 });
        await flushReportQueueAsync();
        expect(await listOutboxRecords()).toHaveLength(1);

        online = true;
        browser.fireWindow("online");
        await settle();

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("resumes eligible records when the document becomes visible, but not before they are due", async () => {
        fakeTime();
        const browser = stubBrowser();
        let attempt = 0;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            attempt += 1;
            if (attempt === 1) {
                throw new Error("offline");
            }
            return ackResponse(init);
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "error", message: "later" });
        await flushReportQueueAsync();

        browser.fireDocument("visibilitychange");
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Move the clock without running the retry timer (e.g. a frozen tab).
        vi.setSystemTime(START + 10_000);
        browser.fireDocument("visibilitychange");
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("resumes records left pending by an earlier page load at SDK startup", async () => {
        stubBrowser();
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
            ackResponse(init),
        );
        vi.stubGlobal("fetch", fetchMock);
        const leftover = record("id-previous-load", 64);
        await putOutboxRecord(leftover);
        resetDeliveryRuntimeForTests();
        configure();

        startOutboxDelivery();
        await settle();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toBe(
            leftover.encodedBody,
        );
        expect(await listOutboxRecords()).toHaveLength(0);
    });

    it("does not retry a permanent rejection and exposes it as delivery health", async () => {
        stubBrowser();
        const fetchMock = vi.fn(async () => errorResponse(400));
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "error", message: "invalid" });
        await flushReportQueueAsync();
        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [stored] = await listOutboxRecords();
        expect(stored?.status).toBe("rejected");
        expect(getDeliveryHealth()).toMatchObject({
            pendingRecords: 0,
            rejectedRecords: 1,
            permanentRejections: 1,
            lastRejection: { status: 400, reason: "http_400" },
        });
    });

    it("treats a legacy 200 without acknowledgement as a permanent protocol rejection", async () => {
        stubBrowser();
        const fetchMock = vi.fn(
            async () => new Response("ok", { status: 200 }),
        );
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "error", message: "legacy" });
        await flushReportQueueAsync();
        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(getDeliveryHealth().lastRejection?.reason).toBe(
            "no_acknowledgement",
        );
    });

    it("keeps retrying 429 and 5xx responses instead of rejecting them", async () => {
        stubBrowser();
        const statuses = [429, 500, 502];
        const fetchMock = vi.fn(async () => errorResponse(statuses.shift()!));
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "error", message: "flaky" });
        await flushReportQueueAsync();
        await flushReportQueueAsync({ ignoreBackoff: true });
        await flushReportQueueAsync({ ignoreBackoff: true });

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(getDeliveryHealth()).toMatchObject({
            pendingRecords: 1,
            retryCount: 3,
            permanentRejections: 0,
        });
    });

    it("hands the pending payload to a keepalive request when the page becomes hidden", async () => {
        const browser = stubBrowser();
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
            ackResponse(init),
        );
        vi.stubGlobal("fetch", fetchMock);
        configure(5);

        lazyReportBatch({ type: "behavior", subType: "click" });
        expect(fetchMock).not.toHaveBeenCalled();

        browser.document.visibilityState = "hidden";
        browser.fireDocument("visibilitychange");

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const init = fetchMock.mock.calls[0]?.[1];
        expect(init?.keepalive).toBe(true);
        expect(JSON.parse(String(init?.body)).data).toEqual([
            { type: "behavior", subType: "click" },
        ]);
        expect(browser.sendBeacon).not.toHaveBeenCalled();

        // The acknowledgement arrived while the page stayed alive.
        await settle();
        expect(await listOutboxRecords()).toHaveLength(0);
        expect(getDeliveryHealth().lastAckLatencyMs).toBeTypeOf("number");
    });

    it("uses pagehide for the same lifecycle handoff", async () => {
        const browser = stubBrowser();
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
            ackResponse(init),
        );
        vi.stubGlobal("fetch", fetchMock);
        configure(5);

        lazyReportBatch({ type: "error", message: "leaving" });
        browser.fireWindow("pagehide");

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]?.[1]?.keepalive).toBe(true);
        await settle();
    });

    it("keeps the record after a Beacon the browser accepted but the service never acknowledged", async () => {
        const browser = stubBrowser();
        vi.stubGlobal("fetch", undefined);
        configure(5);

        lazyReportBatch({ type: "error", message: "beaconed" });
        browser.fireWindow("pagehide");
        await settle();

        expect(browser.sendBeacon).toHaveBeenCalledTimes(1);
        expect(browser.sendBeacon.mock.calls[0]?.[0]).toBe(URL);
        const [stored] = await listOutboxRecords();
        expect(encodeOutboxBody(stored!)).toBe(
            browser.sendBeacon.mock.calls[0]?.[1],
        );
        expect(getDeliveryHealth().pendingRecords).toBe(1);
    });

    it("keeps the record when a keepalive request never produces an acknowledgement", async () => {
        const browser = stubBrowser();
        // The page is torn down before any response is observed.
        vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
        configure(5);

        lazyReportBatch({ type: "error", message: "unloaded" });
        browser.fireWindow("pagehide");
        await settle();

        expect(await listOutboxRecords()).toHaveLength(1);
        expect(getDeliveryHealth().pendingRecords).toBe(1);
    });

    it("selects only payloads within the lifecycle size budget, oldest first", async () => {
        const browser = stubBrowser();
        const fetchMock = vi.fn(
            (_url: string, _init?: RequestInit) =>
                new Promise<Response>(() => undefined),
        );
        vi.stubGlobal("fetch", fetchMock);
        configure(5);
        startOutboxDelivery();
        await settle();

        const small = record("id-small", 1024, START);
        const oversize = record("id-oversize", LIFECYCLE_BUDGET_BYTES + 1, START + 1);
        const alsoSmall = record("id-also-small", 2048, START + 2);
        await enqueueRecord(oversize);
        await enqueueRecord(small);
        await enqueueRecord(alsoSmall);

        browser.fireWindow("pagehide");

        const sent = fetchMock.mock.calls.map(
            (call) => JSON.parse(String(call[1]?.body)).id,
        );
        expect(sent).toEqual(["id-small", "id-also-small"]);
        // The oversize record stays in the Outbox for foreground delivery.
        expect(
            (await listOutboxRecords()).map((stored) => stored.id).sort(),
        ).toEqual(["id-also-small", "id-oversize", "id-small"]);
    });

    it("falls back to a bounded in-memory lane and reports degraded health when persistence fails", async () => {
        stubBrowser();
        vi.stubGlobal("indexedDB", undefined);
        resetOutboxConnectionForTests();
        const fetchMock = vi.fn(async () => {
            throw new Error("offline");
        });
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "error", message: "no-storage" });
        await flushReportQueueAsync();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(getDeliveryHealth()).toMatchObject({
            degraded: true,
            memoryFallbackRecords: 1,
            pendingRecords: 1,
        });
        expect(getDeliveryHealth().persistenceFailures).toBeGreaterThan(0);
    });

    it("still delivers and acknowledges reports from the memory fallback", async () => {
        stubBrowser();
        vi.stubGlobal("indexedDB", undefined);
        resetOutboxConnectionForTests();
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
            ackResponse(init),
        );
        vi.stubGlobal("fetch", fetchMock);
        configure();

        lazyReportBatch({ type: "error", message: "memory-only" });
        await flushReportQueueAsync();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const health = getDeliveryHealth();
        expect(health.pendingRecords).toBe(0);
        expect(health.memoryFallbackRecords).toBe(0);
        // Storage stayed unavailable, so the SDK still reports degradation.
        expect(health.degraded).toBe(true);
        expect(health.persistenceFailures).toBeGreaterThan(0);
    });

    it("bounds the in-memory fallback and counts dropped records", async () => {
        stubBrowser();
        vi.stubGlobal("indexedDB", undefined);
        resetOutboxConnectionForTests();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();

        for (let index = 0; index < 25; index += 1) {
            lazyReportBatch({ type: "error", message: `drop-${index}` });
            await flushReportQueueAsync();
        }

        const health = getDeliveryHealth();
        expect(health.memoryFallbackRecords).toBe(20);
        expect(health.droppedMemoryRecords).toBe(5);
        expect(health.degraded).toBe(true);
    });

    it("reports pending records, bytes, retry count, and acknowledgement latency", async () => {
        stubBrowser();
        let attempt = 0;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init?: RequestInit) => {
                attempt += 1;
                if (attempt === 1) {
                    throw new Error("offline");
                }
                return ackResponse(init);
            }),
        );
        configure();

        lazyReportBatch({ type: "error", message: "health" });
        await flushReportQueueAsync();

        const [stored] = await listOutboxRecords();
        expect(getDeliveryHealth()).toMatchObject({
            pendingRecords: 1,
            pendingBytes: outboxRecordBytes(stored!),
            retryCount: 1,
            lastAckLatencyMs: undefined,
            degraded: false,
        });

        await flushReportQueueAsync({ ignoreBackoff: true });
        const health = getDeliveryHealth();
        expect(health.pendingRecords).toBe(0);
        expect(health.pendingBytes).toBe(0);
        expect(health.lastAckLatencyMs).toBeGreaterThanOrEqual(0);
    });
});
