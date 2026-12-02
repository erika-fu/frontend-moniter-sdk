import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReportServer } from "../server/index.js";

const servers: Array<{
    server: ReturnType<typeof createReportServer>;
    directory: string;
}> = [];

afterEach(async () => {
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
    const directory = mkdtempSync(`${tmpdir()}/replay-chunks-`);
    const server = createReportServer({
        databasePath: `${directory}/monitoring.sqlite`,
        logger: vi.fn(),
        ...options,
    });
    servers.push({ server, directory });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
}

const START = 1_700_000_000_000;

function replayEvent(
    offset: number,
    event: Record<string, unknown> = { type: 3 },
): Record<string, unknown> {
    return {
        type: "replay",
        subType: "event",
        replayId: "replay-1",
        sessionId: "browser-session",
        replayOffset: offset,
        startTime: START + offset,
        event: { ...event, timestamp: START + offset },
    };
}

function chunk(
    index: number,
    data: unknown[],
    overrides: Record<string, unknown> = {},
): Record<string, unknown> {
    return {
        protocolVersion: 1,
        id: `replay-chunk-replay-1-${index}`,
        appId: "checkout",
        projectName: "Checkout",
        sessionId: "browser-session",
        timestamp: START + 10_000,
        release: "web@1.0.0",
        user: { id: "user-1" },
        environment: {
            url: "https://shop.test/cart",
            userAgent: "test",
            language: "zh-CN",
        },
        replayChunk: { replayId: "replay-1", sessionId: "browser-session", index },
        data,
        ...overrides,
    };
}

async function post(
    baseUrl: string,
    body: Record<string, unknown>,
): Promise<Response> {
    return fetch(`${baseUrl}/api/v1/reportData`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

async function replayList(baseUrl: string): Promise<{
    items: Array<Record<string, unknown>>;
}> {
    return (await fetch(
        `${baseUrl}/api/v1/replays?appId=checkout`,
    )).json() as Promise<{ items: Array<Record<string, unknown>> }>;
}

async function replayDetail(baseUrl: string): Promise<{
    session: Record<string, unknown>;
    events: Array<{ replayOffset: number; event: { type: number } }>;
}> {
    return (await fetch(
        `${baseUrl}/api/v1/replays/replay-1?appId=checkout`,
    )).json() as Promise<{
        session: Record<string, unknown>;
        events: Array<{ replayOffset: number; event: { type: number } }>;
    }>;
}

describe("replay chunk ingestion", () => {
    it("acknowledges a chunk carrying the Full Snapshot and marks the replay ready", async () => {
        const baseUrl = await startServer();

        const response = await post(baseUrl, chunk(0, [
            replayEvent(0, { type: 2 }),
            replayEvent(40),
        ]));

        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({
            status: "accepted",
            acceptedIds: ["replay-chunk-replay-1-0"],
        });
        expect((await replayList(baseUrl)).items[0]).toMatchObject({
            replayId: "replay-1",
            status: "ready",
            eventCount: 2,
            chunkCount: 1,
            missingChunks: [],
        });
    });

    it("re-acknowledges a duplicate chunk without duplicating stored events", async () => {
        const baseUrl = await startServer();
        const body = chunk(0, [replayEvent(0, { type: 2 }), replayEvent(40)]);

        await post(baseUrl, body);
        const duplicate = await post(baseUrl, body);

        expect(duplicate.status).toBe(202);
        expect(await duplicate.json()).toMatchObject({
            acceptedIds: ["replay-chunk-replay-1-0"],
        });
        const detail = await replayDetail(baseUrl);
        expect(detail.events).toHaveLength(2);
        expect(detail.session).toMatchObject({ eventCount: 2, chunkCount: 1 });
    });

    it("still acknowledges a duplicate chunk of a replay stored at its event limit", async () => {
        const baseUrl = await startServer();
        const full = chunk(
            0,
            Array.from({ length: 1000 }, (_, index) =>
                replayEvent(index, index === 0 ? { type: 2 } : { type: 3 })),
        );

        expect((await post(baseUrl, full)).status).toBe(202);
        const duplicate = await post(baseUrl, full);

        expect(duplicate.status).toBe(202);
        expect((await replayDetail(baseUrl)).events).toHaveLength(1000);
    });

    it("keeps events ordered and reports missing chunks until out-of-order arrivals fill the gap", async () => {
        const baseUrl = await startServer();

        await post(baseUrl, chunk(2, [replayEvent(300), replayEvent(400)]));
        await post(baseUrl, chunk(0, [replayEvent(0, { type: 2 }), replayEvent(100)]));

        expect((await replayList(baseUrl)).items[0]).toMatchObject({
            status: "incomplete",
            missingChunks: [1],
            chunkCount: 2,
        });

        await post(baseUrl, chunk(1, [replayEvent(200)]));

        const list = await replayList(baseUrl);
        expect(list.items[0]).toMatchObject({
            status: "ready",
            missingChunks: [],
            eventCount: 5,
            duration: 400,
        });
        expect((await replayDetail(baseUrl)).events.map((item) => item.replayOffset))
            .toEqual([0, 100, 200, 300, 400]);
    });

    it("orders events that share an offset by chunk and position, not arrival order", async () => {
        const baseUrl = await startServer();

        await post(baseUrl, chunk(1, [replayEvent(50, { type: 3, data: "late" })]));
        await post(baseUrl, chunk(0, [
            replayEvent(0, { type: 2 }),
            replayEvent(50, { type: 3, data: "early" }),
        ]));

        const detail = await replayDetail(baseUrl);
        expect(
            detail.events.map((item) =>
                (item.event as { data?: string }).data),
        ).toEqual([undefined, "early", "late"]);
    });

    it("keeps a replay incomplete when only later chunks arrived (no Full Snapshot)", async () => {
        const baseUrl = await startServer();

        await post(baseUrl, chunk(1, [replayEvent(100)]));

        expect((await replayList(baseUrl)).items[0]).toMatchObject({
            status: "incomplete",
            missingChunks: [0],
        });
    });

    it("keeps existing replay detail compatibility for unchunked reports", async () => {
        const baseUrl = await startServer();
        const legacy = chunk(0, [replayEvent(0, { type: 2 })]);
        delete legacy.replayChunk;
        await post(baseUrl, legacy);

        expect((await replayList(baseUrl)).items[0]).toMatchObject({
            status: "ready",
            chunkCount: 0,
            missingChunks: [],
        });
    });

    it("rejects malformed chunk metadata as a permanent invalid report", async () => {
        const baseUrl = await startServer();

        const response = await post(baseUrl, chunk(0, [replayEvent(0)], {
            replayChunk: { replayId: "replay-1", index: -1 },
        }));

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_report" });
    });

    it("rejects an oversize chunk body permanently without storing it", async () => {
        const baseUrl = await startServer({ reportMaxBytes: 2048 });
        const big = chunk(0, [
            replayEvent(0, { type: 2, data: "x".repeat(4096) }),
        ]);

        const response = await post(baseUrl, big);

        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({ error: "request_too_large" });
        expect((await replayList(baseUrl)).items).toHaveLength(0);
    });

    it("rejects chunks that push a replay past its event limit", async () => {
        const baseUrl = await startServer();

        await post(baseUrl, chunk(
            0,
            Array.from({ length: 1000 }, (_, index) => replayEvent(index)),
        ));
        const response = await post(baseUrl, chunk(1, [replayEvent(1001)]));

        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({
            error: "replay_limit_exceeded",
        });
    });
});
