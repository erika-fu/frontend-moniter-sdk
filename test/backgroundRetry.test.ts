import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_SYNC_TAG } from "../src/outbox/backgroundSync.js";
import {
    handleOutboxSync,
    type OutboxSyncEventLike,
} from "../src/outbox/serviceWorker.js";
import {
    clearOutboxForTests,
    listOutboxRecords,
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
} from "../src/report.js";

const URL = "/api/v1/reportData";

function ackResponse(init?: RequestInit): Response {
    const envelope = JSON.parse(String(init?.body));
    return new Response(
        JSON.stringify({ status: "accepted", acceptedIds: [envelope.id] }),
        { status: 202, headers: { "Content-Type": "application/json" } },
    );
}

function errorResponse(status: number): Response {
    return new Response(JSON.stringify({ error: "x", message: "x" }), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

interface FakeRegistration {
    sync?: { register: ReturnType<typeof vi.fn> };
}

function stubBrowser(serviceWorker?: {
    getRegistration: () => Promise<FakeRegistration | undefined>;
}): void {
    const navigatorStub = {
        userAgent: "vitest",
        language: "en-US",
        ...(serviceWorker ? { serviceWorker } : {}),
    };
    vi.stubGlobal("window", {
        location: { href: "https://app.example/" },
        navigator: navigatorStub,
        addEventListener: () => undefined,
        document: {
            visibilityState: "visible",
            addEventListener: () => undefined,
        },
    });
    vi.stubGlobal("navigator", navigatorStub);
}

function registrationWithSync(
    register: ReturnType<typeof vi.fn> = vi.fn(async () => undefined),
): { registration: FakeRegistration; register: ReturnType<typeof vi.fn> } {
    return { registration: { sync: { register } }, register };
}

function configure(backgroundSync: boolean | undefined): void {
    setConfig({
        url: URL,
        projectName: "storefront",
        appId: "web",
        userId: "user-1",
        batchSize: 1,
        ...(backgroundSync === undefined ? {} : { backgroundSync }),
    });
}

/** Let real IndexedDB and promise work finish. */
async function settle(rounds = 25): Promise<void> {
    for (let index = 0; index < rounds; index += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}

function pendingRecord(id: string): OutboxRecord {
    return {
        id,
        encodedBody: JSON.stringify({
            protocolVersion: 1,
            id,
            data: [{ type: "error", message: "boom" }],
        }),
        createdAt: 1,
    };
}

function syncEvent(
    overrides: Partial<OutboxSyncEventLike> = {},
): OutboxSyncEventLike & { settled: () => Promise<unknown> } {
    let work: Promise<unknown> = Promise.resolve();
    return {
        tag: BACKGROUND_SYNC_TAG,
        lastChance: false,
        waitUntil: (promise) => {
            work = promise;
        },
        ...overrides,
        settled: () => work,
    };
}

describe("optional Service Worker retry trigger", () => {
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
        resetReportConfig();
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        await clearOutboxForTests();
    });

    describe("page side", () => {
        it("keeps complete foreground delivery when there is no Service Worker support", async () => {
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
            configure(true);

            lazyReportBatch({ type: "error", message: "boom" });
            await flushReportQueueAsync();
            expect(await listOutboxRecords()).toHaveLength(1);
            expect(getDeliveryHealth().backgroundTrigger.state).toBe(
                "unsupported",
            );

            await flushReportQueueAsync({ ignoreBackoff: true });
            expect(await listOutboxRecords()).toHaveLength(0);
            expect(getDeliveryHealth()).toMatchObject({
                pendingRecords: 0,
                state: "healthy",
            });
        });

        it("never touches Background Sync unless explicitly enabled", async () => {
            const { registration, register } = registrationWithSync();
            stubBrowser({ getRegistration: async () => registration });
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => errorResponse(503)),
            );
            configure(undefined);

            lazyReportBatch({ type: "error", message: "boom" });
            await flushReportQueueAsync();
            await settle();

            expect(register).not.toHaveBeenCalled();
            expect(getDeliveryHealth().backgroundTrigger).toMatchObject({
                state: "disabled",
                registrations: 0,
            });
        });

        it("registers a retry trigger for pending records without claiming acknowledgement", async () => {
            const { registration, register } = registrationWithSync();
            stubBrowser({ getRegistration: async () => registration });
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => errorResponse(503)),
            );
            configure(true);

            lazyReportBatch({ type: "error", message: "boom" });
            await flushReportQueueAsync();
            await settle();

            expect(register).toHaveBeenCalledWith(BACKGROUND_SYNC_TAG);
            const health = getDeliveryHealth();
            expect(health.backgroundTrigger).toMatchObject({
                state: "registered",
                registrations: 1,
                failures: 0,
            });
            // A registered trigger is availability, not delivery.
            expect(health.pendingRecords).toBe(1);
            expect(health.lastAckLatencyMs).toBeUndefined();
            expect(await listOutboxRecords()).toHaveLength(1);
        });

        it("does not register a trigger when nothing is pending", async () => {
            const { registration, register } = registrationWithSync();
            stubBrowser({ getRegistration: async () => registration });
            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: string, init?: RequestInit) =>
                    ackResponse(init),
                ),
            );
            configure(true);

            lazyReportBatch({ type: "error", message: "boom" });
            await flushReportQueueAsync();
            await settle();

            expect(register).not.toHaveBeenCalled();
            expect(getDeliveryHealth().lastAckLatencyMs).toBeDefined();
        });

        it("leaves records pending for foreground retry when registration is denied", async () => {
            const denied = vi.fn(async () => {
                throw new DOMException("denied", "NotAllowedError");
            });
            const { registration } = registrationWithSync(denied);
            stubBrowser({ getRegistration: async () => registration });
            let attempt = 0;
            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: string, init?: RequestInit) => {
                    attempt += 1;
                    return attempt === 1
                        ? errorResponse(503)
                        : ackResponse(init);
                }),
            );
            configure(true);

            lazyReportBatch({ type: "error", message: "boom" });
            await flushReportQueueAsync();
            await settle();

            expect(getDeliveryHealth().backgroundTrigger).toMatchObject({
                state: "failed",
                failures: 1,
                lastFailure: "NotAllowedError",
            });
            expect(await listOutboxRecords()).toHaveLength(1);

            await flushReportQueueAsync({ ignoreBackoff: true });
            expect(await listOutboxRecords()).toHaveLength(0);
        });

        it("reports an app without a registered Service Worker or without SyncManager", async () => {
            stubBrowser({ getRegistration: async () => undefined });
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => errorResponse(503)),
            );
            configure(true);

            lazyReportBatch({ type: "error", message: "boom" });
            await flushReportQueueAsync();
            await settle();
            expect(getDeliveryHealth().backgroundTrigger.state).toBe(
                "no-registration",
            );

            vi.unstubAllGlobals();
            stubBrowser({ getRegistration: async () => ({}) });
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => errorResponse(503)),
            );
            lazyReportBatch({ type: "error", message: "again" });
            await flushReportQueueAsync({ ignoreBackoff: true });
            await settle();
            expect(getDeliveryHealth().backgroundTrigger.state).toBe(
                "unsupported",
            );
            expect(await listOutboxRecords()).toHaveLength(2);
        });

        it("still delivers in the foreground when the sync registration was cleared", async () => {
            const { registration, register } = registrationWithSync();
            stubBrowser({ getRegistration: async () => registration });
            let attempt = 0;
            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: string, init?: RequestInit) => {
                    attempt += 1;
                    return attempt === 1
                        ? errorResponse(503)
                        : ackResponse(init);
                }),
            );
            configure(true);

            lazyReportBatch({ type: "error", message: "boom" });
            await flushReportQueueAsync();
            await settle();
            expect(register).toHaveBeenCalledTimes(1);

            // The browser never fires the sync event (registration cleared).
            await flushReportQueueAsync({ ignoreBackoff: true });
            expect(await listOutboxRecords()).toHaveLength(0);
        });
    });

    describe("Service Worker side", () => {
        it("delivers the stored envelope unchanged and deletes it after a valid acknowledgement", async () => {
            const record = pendingRecord("id-sw-1");
            await putOutboxRecord(record);
            const fetchMock = vi.fn(
                async (_url: string, init?: RequestInit) => ackResponse(init),
            );

            const event = syncEvent();
            expect(
                handleOutboxSync(event, {
                    url: URL,
                    fetchImpl: fetchMock as unknown as typeof fetch,
                }),
            ).toBe(true);
            await event.settled();

            expect(fetchMock).toHaveBeenCalledTimes(1);
            const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
            expect(init.body).toBe(record.encodedBody);
            expect(await listOutboxRecords()).toHaveLength(0);
        });

        it("ignores sync events that belong to someone else", async () => {
            await putOutboxRecord(pendingRecord("id-sw-2"));
            const fetchMock = vi.fn();

            const event = syncEvent({ tag: "app-own-sync" });
            expect(
                handleOutboxSync(event, {
                    url: URL,
                    fetchImpl: fetchMock as unknown as typeof fetch,
                }),
            ).toBe(false);
            await event.settled();

            expect(fetchMock).not.toHaveBeenCalled();
            expect(await listOutboxRecords()).toHaveLength(1);
        });

        it("keeps records pending and asks the browser to retry when the collector does not acknowledge", async () => {
            await putOutboxRecord(pendingRecord("id-sw-3"));
            const failing = vi.fn(async () => errorResponse(503));
            const malformed = vi.fn(
                async () =>
                    new Response(JSON.stringify({ acceptedIds: [] }), {
                        status: 202,
                        headers: { "Content-Type": "application/json" },
                    }),
            );

            const retry = syncEvent();
            handleOutboxSync(retry, {
                url: URL,
                fetchImpl: failing as unknown as typeof fetch,
            });
            await expect(retry.settled()).rejects.toThrow();
            expect(await listOutboxRecords()).toHaveLength(1);

            const lastChance = syncEvent({ lastChance: true });
            handleOutboxSync(lastChance, {
                url: URL,
                fetchImpl: malformed as unknown as typeof fetch,
            });
            await expect(lastChance.settled()).resolves.toBeUndefined();

            const [stored] = await listOutboxRecords();
            expect(stored?.id).toBe("id-sw-3");
            expect(stored?.status).not.toBe("rejected");
        });

        it("tolerates repeated and delayed sync execution", async () => {
            await putOutboxRecord(pendingRecord("id-sw-4"));
            const fetchMock = vi.fn(
                async (_url: string, init?: RequestInit) => ackResponse(init),
            );
            const options = {
                url: URL,
                fetchImpl: fetchMock as unknown as typeof fetch,
            };

            const first = syncEvent();
            handleOutboxSync(first, options);
            const second = syncEvent();
            handleOutboxSync(second, options);
            await Promise.all([first.settled(), second.settled()]);
            const third = syncEvent();
            handleOutboxSync(third, options);
            await third.settled();

            expect(await listOutboxRecords()).toHaveLength(0);
            // The same envelope id may be sent more than once, never deleted twice.
            const ids = fetchMock.mock.calls.map(([, init]) =>
                JSON.parse(String((init as RequestInit).body)).id,
            );
            expect(new Set(ids)).toEqual(new Set(["id-sw-4"]));
        });
    });
});
