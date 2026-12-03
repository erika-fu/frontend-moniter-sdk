import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    DEFAULT_CAPACITY_POLICY,
    admissionDecision,
    describeCategory,
    getCapacityPolicy,
    type CategoryUsage,
} from "../src/outbox/capacity.js";
import {
    MAX_REJECTED_DIAGNOSTIC_RECORDS,
    enqueueRecord,
    loadRecords,
} from "../src/outbox/queue.js";
import {
    clearOutboxForTests,
    listOutboxRecords,
    outboxRecordBytes,
    resetOutboxConnectionForTests,
    type OutboxCategory,
    type OutboxRecord,
} from "../src/outbox/store.js";
import {
    requestStoragePersistence,
    resetStoragePersistenceForTests,
} from "../src/outbox/persistence.js";
import {
    clearReportQueue,
    dispatchReplayBatch,
    flushReportQueueAsync,
    getDeliveryHealth,
    getReportConfig,
    lazyReportBatch,
    resetDeliveryRuntimeForTests,
    resetReportConfig,
    sealReplayChunks,
    setConfig,
    startOutboxDelivery,
} from "../src/report.js";

const URL = "/api/v1/reportData";
const START = new Date("2026-01-01T00:00:00.000Z").getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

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

function stubBrowser(): void {
    const navigatorStub = { userAgent: "vitest", language: "en-US" };
    vi.stubGlobal("window", {
        location: { href: "https://app.example/" },
        navigator: navigatorStub,
        addEventListener: () => undefined,
        document: { visibilityState: "visible", addEventListener: () => undefined },
    });
    vi.stubGlobal("navigator", navigatorStub);
}

function configure(outbox: Record<string, unknown> = {}): void {
    setConfig({
        url: URL,
        projectName: "storefront",
        appId: "web",
        userId: "user-1",
        batchSize: 1,
        outbox,
    });
}

function record(
    id: string,
    category: OutboxCategory,
    bytes = 100,
    createdAt = Date.now(),
): OutboxRecord {
    return {
        id,
        category,
        ...(category === "replay" ? { kind: "replay-chunk" as const } : {}),
        encodedBody: JSON.stringify({ id, data: ["x".repeat(bytes)] }),
        createdAt,
    };
}

async function storedIds(): Promise<string[]> {
    return (await listOutboxRecords()).map((stored) => stored.id).sort();
}

function usage(
    records: number,
    bytes: number,
    oldestCreatedAt?: number,
): CategoryUsage {
    return { records, bytes, oldestCreatedAt };
}

describe("capacity policy", () => {
    const budget = { maxRecords: 10, maxBytes: 1000 };
    const idle = { blocked: false, refusedRecords: 0, refusedBytes: 0 };

    it("admits until a record or byte limit would be exceeded", () => {
        expect(admissionDecision(usage(9, 900), 100, budget)).toBe("admit");
        expect(admissionDecision(usage(10, 100), 10, budget)).toBe("refuse-full");
        expect(admissionDecision(usage(2, 950), 100, budget)).toBe("refuse-full");
        expect(admissionDecision(usage(0, 0), 1001, budget)).toBe(
            "refuse-oversize",
        );
    });

    it("warns at the soft threshold, then reports storage-full at the hard limit", () => {
        const policy = { ...getCapacityPolicy(), softThreshold: 0.8 };
        const state = (u: CategoryUsage, runtime = idle) =>
            describeCategory(u, budget, runtime, policy, START).state;

        expect(state(usage(7, 100))).toBe("ok");
        expect(state(usage(8, 100))).toBe("warning");
        expect(state(usage(1, 800))).toBe("warning");
        expect(state(usage(10, 100))).toBe("storage-full");
        expect(state(usage(1, 1000))).toBe("storage-full");
        expect(state(usage(1, 10), { ...idle, blocked: true })).toBe(
            "storage-full",
        );
    });

    it("ignores invalid options and restores defaults on reset", () => {
        configure({
            normal: { maxRecords: 0, maxBytes: -5 },
            error: { maxRecords: 7.9 },
            softThreshold: 4,
            longPendingMs: Number.NaN,
        });
        const policy = getCapacityPolicy();
        expect(policy.budgets.normal).toEqual(
            DEFAULT_CAPACITY_POLICY.budgets.normal,
        );
        expect(policy.budgets.error.maxRecords).toBe(7);
        expect(policy.softThreshold).toBe(DEFAULT_CAPACITY_POLICY.softThreshold);
        expect(policy.longPendingMs).toBe(DEFAULT_CAPACITY_POLICY.longPendingMs);

        resetReportConfig();
        expect(getCapacityPolicy()).toEqual(DEFAULT_CAPACITY_POLICY);
        expect(getReportConfig()).not.toHaveProperty("outbox");
    });
});

describe("Outbox capacity governance", () => {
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
        vi.restoreAllMocks();
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        await clearOutboxForTests();
    });

    it("tracks records, bytes, oldest pending age, and budget per category", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(START + 10_000);
        configure({
            normal: { maxRecords: 10, maxBytes: 50_000 },
            error: { maxRecords: 5, maxBytes: 20_000 },
            replay: { maxRecords: 3, maxBytes: 30_000 },
        });

        const normalA = record("n-1", "normal", 200, START);
        const normalB = record("n-2", "normal", 300, START + 4000);
        const errorA = record("e-1", "error", 100, START + 8000);
        for (const item of [normalA, normalB, errorA]) {
            await enqueueRecord(item);
        }

        const { capacity } = getDeliveryHealth();
        expect(capacity.normal).toMatchObject({
            records: 2,
            bytes: outboxRecordBytes(normalA) + outboxRecordBytes(normalB),
            oldestPendingAgeMs: 10_000,
            budget: { maxRecords: 10, maxBytes: 50_000 },
            state: "ok",
        });
        expect(capacity.error).toMatchObject({
            records: 1,
            bytes: outboxRecordBytes(errorA),
            oldestPendingAgeMs: 2000,
            budget: { maxRecords: 5, maxBytes: 20_000 },
        });
        expect(capacity.replay).toMatchObject({
            records: 0,
            bytes: 0,
            oldestPendingAgeMs: undefined,
            budget: { maxRecords: 3, maxBytes: 30_000 },
        });
    });

    it("keeps categories isolated and reserves error capacity against a normal-report spike", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure({
            normal: { maxRecords: 3 },
            error: { maxRecords: 2 },
        });

        for (let index = 0; index < 8; index += 1) {
            lazyReportBatch({ type: "behavior", subType: "click", index });
            await flushReportQueueAsync();
        }

        let health = getDeliveryHealth();
        expect(health.capacity.normal).toMatchObject({
            records: 3,
            state: "storage-full",
            refusedRecords: 5,
        });
        expect(health.capacity.error.state).toBe("ok");

        // The spike filled "normal" but errors still have their reserved room.
        lazyReportBatch({ type: "error", message: "boom" });
        await flushReportQueueAsync();

        health = getDeliveryHealth();
        expect(health.capacity.error).toMatchObject({
            records: 1,
            refusedRecords: 0,
        });
        const stored = await listOutboxRecords();
        expect(stored.filter((item) => item.category === "error")).toHaveLength(1);
        expect(stored.filter((item) => item.category === "normal")).toHaveLength(3);
    });

    it("envelopes errors apart from other reports in a mixed batch", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();
        setConfig({ batchSize: 3 });

        lazyReportBatch({ type: "behavior", subType: "click" });
        lazyReportBatch({ type: "error", message: "boom" });
        lazyReportBatch({ type: "performance", subType: "fcp", value: 1 });
        await flushReportQueueAsync();

        const stored = (await listOutboxRecords()).map((item) => ({
            category: item.category,
            types: (item.envelope as { data: Array<{ type: string }> }).data.map(
                (entry) => entry.type,
            ),
        }));
        expect(stored).toHaveLength(2);
        expect(stored).toContainEqual({
            category: "normal",
            types: ["behavior", "performance"],
        });
        expect(stored).toContainEqual({ category: "error", types: ["error"] });
    });

    it("isolates Replay from normal and error budgets and leaves a visible chunk gap", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure({ replay: { maxRecords: 2 } });

        for (let chunk = 0; chunk < 4; chunk += 1) {
            dispatchReplayBatch([
                {
                    type: "replay",
                    replayId: "replay-1",
                    sessionId: "session-1",
                    index: chunk,
                },
            ]);
            await flushReportQueueAsync();
        }
        sealReplayChunks({ deliver: false });
        await settle();

        const health = getDeliveryHealth();
        expect(health.capacity.replay).toMatchObject({
            records: 2,
            state: "storage-full",
            refusedRecords: 2,
        });
        expect(health.capacity.normal.state).toBe("ok");
        expect(health.capacity.error.state).toBe("ok");
        // Chunks 0 and 1 were kept; 2 and 3 were refused, not evicted.
        expect(await storedIds()).toEqual([
            "replay-chunk-replay-1-0",
            "replay-chunk-replay-1-1",
        ]);
    });

    it("exposes a warning before any hard refusal", async () => {
        configure({ normal: { maxRecords: 10 }, softThreshold: 0.5 });

        for (let index = 0; index < 4; index += 1) {
            await enqueueRecord(record(`n-${index}`, "normal"));
        }
        expect(getDeliveryHealth()).toMatchObject({
            state: "healthy",
            degraded: false,
        });

        await enqueueRecord(record("n-4", "normal"));
        let health = getDeliveryHealth();
        expect(health.capacity.normal).toMatchObject({
            state: "warning",
            warnings: ["soft-limit"],
            refusedRecords: 0,
        });
        expect(health).toMatchObject({ state: "warning", degraded: false });

        for (let index = 5; index < 10; index += 1) {
            await enqueueRecord(record(`n-${index}`, "normal"));
        }
        health = getDeliveryHealth();
        expect(health.capacity.normal.state).toBe("storage-full");
        expect(health.capacity.normal.refusedRecords).toBe(0);
    });

    it("refuses new writes at the hard limit without deleting any unacknowledged record", async () => {
        configure({ normal: { maxRecords: 3 } });
        const outcomes: string[] = [];
        for (let index = 0; index < 5; index += 1) {
            outcomes.push(await enqueueRecord(record(`n-${index}`, "normal")));
        }

        expect(outcomes).toEqual([
            "persisted",
            "persisted",
            "persisted",
            "refused",
            "refused",
        ]);
        expect(await storedIds()).toEqual(["n-0", "n-1", "n-2"]);

        const health = getDeliveryHealth();
        expect(health).toMatchObject({
            state: "storage-full",
            degraded: true,
            pendingRecords: 3,
        });
        expect(health.capacity.normal).toMatchObject({
            state: "storage-full",
            records: 3,
            refusedRecords: 2,
        });
        expect(health.capacity.normal.refusedBytes).toBeGreaterThan(0);
    });

    it("refuses on bytes and does not mark the category full for a record that can never fit", async () => {
        configure({ normal: { maxRecords: 100, maxBytes: 600 } });

        expect(await enqueueRecord(record("big", "normal", 5000))).toBe("refused");
        let health = getDeliveryHealth();
        expect(health.capacity.normal).toMatchObject({
            state: "ok",
            refusedRecords: 1,
        });

        expect(await enqueueRecord(record("a", "normal", 200))).toBe("persisted");
        expect(await enqueueRecord(record("b", "normal", 200))).toBe("persisted");
        expect(await enqueueRecord(record("c", "normal", 200))).toBe("refused");
        health = getDeliveryHealth();
        expect(health.capacity.normal.state).toBe("storage-full");
        expect(await storedIds()).toEqual(["a", "b"]);
    });

    it("resumes durable writes after acknowledged delivery frees capacity, without restart", async () => {
        stubBrowser();
        let online = false;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init?: RequestInit) => {
                if (!online) {
                    throw new Error("offline");
                }
                return ackResponse(init);
            }),
        );
        configure({ error: { maxRecords: 2 } });

        for (let index = 0; index < 3; index += 1) {
            lazyReportBatch({ type: "error", message: `e-${index}` });
            await flushReportQueueAsync();
        }
        expect(getDeliveryHealth()).toMatchObject({
            state: "storage-full",
            degraded: true,
        });
        expect((await listOutboxRecords()).length).toBe(2);

        online = true;
        await flushReportQueueAsync({ ignoreBackoff: true });
        expect(await listOutboxRecords()).toHaveLength(0);
        expect(getDeliveryHealth()).toMatchObject({
            state: "healthy",
            degraded: false,
        });

        lazyReportBatch({ type: "error", message: "after-recovery" });
        await flushReportQueueAsync();
        const health = getDeliveryHealth();
        expect(health.capacity.error.refusedRecords).toBe(1);
        expect(health.pendingRecords).toBe(0);
        expect(health.lastAckLatencyMs).toBeGreaterThanOrEqual(0);
    });

    it("rebuilds capacity state from persisted records after a restart", async () => {
        configure({ normal: { maxRecords: 2 } });
        await enqueueRecord(record("n-0", "normal", 100, START));
        await enqueueRecord(record("n-1", "normal", 100, START + 1));
        expect(getDeliveryHealth().capacity.normal.state).toBe("storage-full");

        // Simulate a reload: in-memory state is lost, IndexedDB is not.
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        expect(getDeliveryHealth().capacity.normal.records).toBe(0);

        await loadRecords();
        expect(getDeliveryHealth().capacity.normal).toMatchObject({
            records: 2,
            state: "storage-full",
        });

        expect(await enqueueRecord(record("n-2", "normal"))).toBe("refused");
        expect(await storedIds()).toEqual(["n-0", "n-1"]);
    });

    it("checks usage left by an earlier page load before admitting its first record", async () => {
        configure({ normal: { maxRecords: 2 } });
        await enqueueRecord(record("n-0", "normal"));
        await enqueueRecord(record("n-1", "normal"));

        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();

        // No explicit load: admission itself must see the persisted usage.
        expect(await enqueueRecord(record("n-2", "normal"))).toBe("refused");
        expect(await storedIds()).toEqual(["n-0", "n-1"]);
    });

    it("treats a record that was acknowledged while hydrating as delivered, not as a new write", async () => {
        configure();
        await enqueueRecord(record("old", "normal"));
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();

        const pending = record("handed-off", "normal");
        const outcome = enqueueRecord(pending);
        const { removeRecords } = await import("../src/outbox/queue.js");
        await removeRecords([pending.id]);

        expect(await outcome).toBe("acknowledged");
        expect(await storedIds()).toEqual(["old"]);
    });

    it("reports an IndexedDB quota failure explicitly and recovers when storage works again", async () => {
        configure();
        const put = vi
            .spyOn(IDBObjectStore.prototype, "put")
            .mockImplementation(() => {
                throw new DOMException("disk full", "QuotaExceededError");
            });

        expect(await enqueueRecord(record("q-1", "error"))).toBe("memory");
        let health = getDeliveryHealth();
        expect(health).toMatchObject({
            state: "storage-full",
            degraded: true,
            persistenceFailureKind: "quota-exceeded",
            quotaFailures: 1,
            memoryFallbackRecords: 1,
            pendingRecords: 1,
        });
        // The record is held in bounded memory, not counted as persistent.
        expect(health.capacity.error.records).toBe(0);

        put.mockRestore();
        expect(await enqueueRecord(record("q-2", "error"))).toBe("persisted");
        health = getDeliveryHealth();
        expect(health.persistenceFailureKind).toBe("none");
        expect(health.quotaFailures).toBe(1);
        expect(await storedIds()).toEqual(["q-2"]);
    });

    it("detects a quota failure that only surfaces when the write transaction commits", async () => {
        configure();
        vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(
            function (this: IDBObjectStore) {
                queueMicrotask(() => this.transaction.abort());
                return {} as IDBRequest;
            },
        );

        const outcome = await enqueueRecord(record("commit-fail", "normal"));
        expect(outcome).toBe("memory");
        const health = getDeliveryHealth();
        expect(health.persistenceFailures).toBeGreaterThan(0);
        expect(health.degraded).toBe(true);
        expect(health.persistenceFailureKind).not.toBe("none");
    });

    it("classifies a quota error reported by the failing request, not only by the transaction", async () => {
        configure();
        await enqueueRecord(record("dup", "normal"));
        // `add` of an existing key makes a real request fail asynchronously;
        // the request then reports the quota error (transaction.error is still
        // null while the bubbling `error` event runs).
        vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(
            function (this: IDBObjectStore, value: unknown) {
                const request = this.add(value);
                Object.defineProperty(request, "error", {
                    configurable: true,
                    get: () => new DOMException("disk full", "QuotaExceededError"),
                    // fake-indexeddb assigns the real error internally.
                    set: () => undefined,
                });
                Object.defineProperty(this.transaction, "error", {
                    configurable: true,
                    get: () => null,
                    set: () => undefined,
                });
                Object.defineProperty(this.transaction, "error", {
                    configurable: true,
                    get: () => null,
                    set: () => undefined,
                });
                return request;
            },
        );

        expect(await enqueueRecord(record("dup", "normal"))).toBe("memory");
        expect(getDeliveryHealth()).toMatchObject({
            persistenceFailureKind: "quota-exceeded",
            quotaFailures: 1,
            state: "storage-full",
        });
    });

    it("keeps a quota failure visible through the read that follows a delivery attempt", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();
        vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
            throw new DOMException("disk full", "QuotaExceededError");
        });

        // The flush writes, fails on quota, then reads the Outbox to deliver;
        // that successful read must not clear the write failure.
        lazyReportBatch({ type: "error", message: "boom" });
        await flushReportQueueAsync();

        expect(getDeliveryHealth()).toMatchObject({
            state: "storage-full",
            persistenceFailureKind: "quota-exceeded",
            quotaFailures: 1,
            memoryFallbackRecords: 1,
        });
    });

    it("does not let concurrent cold-start records refuse each other", async () => {
        configure({ normal: { maxRecords: 2 } });
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();

        const outcomes = await Promise.all([
            enqueueRecord(record("a", "normal")),
            enqueueRecord(record("b", "normal")),
            enqueueRecord(record("c", "normal")),
        ]);

        expect(outcomes).toEqual(["persisted", "persisted", "refused"]);
        expect(await storedIds()).toEqual(["a", "b"]);
    });

    it("does not bypass admission when a handoff updates a record that is still being admitted", async () => {
        configure({ normal: { maxRecords: 1 } });
        await enqueueRecord(record("old", "normal"));
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();

        const incoming = record("incoming", "normal");
        const outcome = enqueueRecord(incoming);
        // A lifecycle keepalive for the same record failed and scheduled a
        // retry before admission was decided.
        const { saveRecord } = await import("../src/outbox/queue.js");
        await saveRecord({ ...incoming, attempts: 1, nextAttemptAt: START });

        expect(await outcome).toBe("refused");
        expect(await storedIds()).toEqual(["old"]);
    });

    it("persists records in the order they were sealed, even within one millisecond", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(START);
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        configure();

        lazyReportBatch({ type: "behavior", subType: "click" });
        lazyReportBatch({ type: "error", message: "boom" });
        await flushReportQueueAsync();

        const ordered = (await listOutboxRecords())
            .sort((a, b) => a.createdAt - b.createdAt)
            .map((stored) => {
                const data = (stored.envelope as { data: Array<{ type: string }> })
                    .data;
                return data[0]!.type;
            });
        expect(ordered).toEqual(["behavior", "error"]);
        const createdAt = (await listOutboxRecords()).map(
            (stored) => stored.createdAt,
        );
        expect(new Set(createdAt).size).toBe(createdAt.length);
    });

    it("reports unavailable persistence as its own failure kind", async () => {
        configure();
        vi.stubGlobal("indexedDB", undefined);
        resetOutboxConnectionForTests();

        expect(await enqueueRecord(record("u-1", "normal"))).toBe("memory");
        expect(getDeliveryHealth()).toMatchObject({
            degraded: true,
            state: "degraded",
            persistenceFailureKind: "unavailable",
            quotaFailures: 0,
            memoryFallbackRecords: 1,
        });
    });

    it("flags long-pending records as a warning while keeping them", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(START + 2 * DAY_MS);
        configure({ longPendingMs: DAY_MS });

        await enqueueRecord(record("stale", "normal", 100, START));
        await enqueueRecord(record("fresh", "error", 100, START + 2 * DAY_MS));

        const health = getDeliveryHealth();
        expect(health.capacity.normal).toMatchObject({
            state: "warning",
            warnings: ["long-pending"],
            oldestPendingAgeMs: 2 * DAY_MS,
        });
        expect(health.capacity.error.state).toBe("ok");
        expect(health.state).toBe("warning");
        expect(await storedIds()).toEqual(["fresh", "stale"]);
    });

    describe("browser storage persistence", () => {
        it("records a granted request", async () => {
            const persist = vi.fn(async () => true);
            vi.stubGlobal("navigator", {
                storage: { persist, persisted: async () => false },
            });
            expect(await requestStoragePersistence()).toBe("granted");
            expect(persist).toHaveBeenCalledTimes(1);
            expect(getDeliveryHealth()).toMatchObject({
                storagePersistence: "granted",
                state: "healthy",
            });
        });

        it("skips the prompt when storage is already persistent", async () => {
            const persist = vi.fn(async () => true);
            vi.stubGlobal("navigator", {
                storage: { persist, persisted: async () => true },
            });
            expect(await requestStoragePersistence()).toBe("granted");
            expect(persist).not.toHaveBeenCalled();
        });

        it("surfaces a refusal as a warning without failing delivery", async () => {
            vi.stubGlobal("navigator", {
                storage: { persist: async () => false },
            });
            expect(await requestStoragePersistence()).toBe("denied");
            expect(getDeliveryHealth()).toMatchObject({
                storagePersistence: "denied",
                state: "warning",
                degraded: false,
            });
        });

        it("distinguishes unsupported browsers and failed requests", async () => {
            vi.stubGlobal("navigator", {});
            expect(await requestStoragePersistence()).toBe("unsupported");
            expect(getDeliveryHealth().storagePersistence).toBe("unsupported");

            resetStoragePersistenceForTests();
            vi.stubGlobal("navigator", {
                storage: {
                    persist: async () => {
                        throw new Error("blocked");
                    },
                },
            });
            expect(await requestStoragePersistence()).toBe("error");
            expect(getDeliveryHealth().storagePersistence).toBe("error");
        });

        it("is requested once at SDK startup and never for Image mode", async () => {
            stubBrowser();
            const persist = vi.fn(async () => false);
            vi.stubGlobal("navigator", {
                userAgent: "vitest",
                language: "en-US",
                storage: { persist },
            });
            vi.stubGlobal("fetch", vi.fn(async () => ackResponse()));

            configure();
            startOutboxDelivery();
            startOutboxDelivery();
            await settle();
            expect(persist).toHaveBeenCalledTimes(1);
            expect(getDeliveryHealth().storagePersistence).toBe("denied");

            resetStoragePersistenceForTests();
            persist.mockClear();
            setConfig({ isImageUpload: true });
            startOutboxDelivery();
            await settle();
            expect(persist).not.toHaveBeenCalled();
        });
    });

    it("keeps a bounded diagnostic window of rejected records outside capacity budgets", async () => {
        stubBrowser();
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("{}", { status: 400 })),
        );
        configure({ normal: { maxRecords: 2 } });

        const total = MAX_REJECTED_DIAGNOSTIC_RECORDS + 3;
        for (let index = 0; index < total; index += 1) {
            lazyReportBatch({ type: "behavior", subType: "click", index });
            await flushReportQueueAsync();
        }

        const health = getDeliveryHealth();
        expect(health.permanentRejections).toBe(total);
        expect(health.rejectedRecords).toBe(MAX_REJECTED_DIAGNOSTIC_RECORDS);
        expect(health.purgedRejectedRecords).toBe(3);
        // Rejected records never filled the two-record normal budget.
        expect(health.capacity.normal).toMatchObject({
            records: 0,
            state: "ok",
            refusedRecords: 0,
        });
        expect(
            (await listOutboxRecords()).every(
                (stored) => stored.status === "rejected",
            ),
        ).toBe(true);
    });
});
