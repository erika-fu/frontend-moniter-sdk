import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { eventWithTime } from "@rrweb/types";

const { record } = vi.hoisted(() => ({
    record: vi.fn(),
}));

vi.mock("rrweb", () => ({ record }));

import {
    flushReplayOnError,
    getReplaySession,
    observeReplay,
    stopObserveReplay,
} from "../src/replay/index.js";
import {
    clearOutboxForTests,
    listOutboxRecords,
    resetOutboxConnectionForTests,
} from "../src/outbox/store.js";
import {
    clearReportQueue,
    flushReportQueueAsync,
    resetDeliveryRuntimeForTests,
    resetReportConfig,
    setConfig,
} from "../src/report.js";

describe("replay observer durable delivery", () => {
    beforeEach(async () => {
        resetReportConfig();
        clearReportQueue();
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        await clearOutboxForTests();
    });

    afterEach(async () => {
        stopObserveReplay();
        record.mockReset();
        vi.useRealTimers();
        vi.unstubAllGlobals();
        resetDeliveryRuntimeForTests();
        resetOutboxConnectionForTests();
        await clearOutboxForTests();
        resetReportConfig();
    });

    it("uploads the pre-error window and post-error continuation as numbered chunks of one replay", async () => {
        vi.stubGlobal("window", {
            location: { href: "https://app.example/" },
            addEventListener: vi.fn(),
            document: { addEventListener: vi.fn(), visibilityState: "visible" },
        });
        vi.stubGlobal("navigator", { userAgent: "vitest", language: "en-US" });
        vi.stubGlobal("fetch", vi.fn(async () => {
            throw new Error("offline");
        }));
        let emit: ((event: eventWithTime, isCheckout?: boolean) => void) | undefined;
        record.mockImplementation((options) => {
            emit = options.emit;
            return vi.fn();
        });
        setConfig({ url: "/api/v1/reportData", appId: "web", batchSize: 1 });

        observeReplay({ postErrorDuration: 60_000, postErrorIdleTimeout: 60_000 });
        const session = getReplaySession()!;
        const at = (offset: number, type: number): eventWithTime =>
            ({ type, timestamp: session.startedAt + offset, data: {} }) as unknown as eventWithTime;
        emit?.(at(0, 2));
        emit?.(at(100, 3));

        flushReplayOnError({
            replayId: session.replayId,
            sessionId: session.sessionId,
            replayOffset: 100,
        });
        emit?.(at(200, 3));
        emit?.(at(300, 3));
        stopObserveReplay();
        await flushReportQueueAsync();

        const chunks = (await listOutboxRecords())
            .map((entry) => entry.envelope as {
                id: string;
                replayChunk: { index: number; replayId: string; sessionId: string };
                data: Array<{ replayOffset: number; event: { type: number } }>;
            })
            .sort((left, right) => left.replayChunk.index - right.replayChunk.index);
        expect(chunks.map((chunk) => chunk.id)).toEqual([
            `replay-chunk-${session.replayId}-0`,
            `replay-chunk-${session.replayId}-1`,
        ]);
        expect(
            chunks.map((chunk) =>
                chunk.data.map((item: { replayOffset: number }) => item.replayOffset)),
        ).toEqual([[0, 100], [200, 300]]);
        expect(chunks[0]!.data[0]!.event.type).toBe(2);
        expect(
            chunks.every((chunk) =>
                chunk.replayChunk.replayId === session.replayId &&
                chunk.replayChunk.sessionId === session.sessionId),
        ).toBe(true);
    });
});
