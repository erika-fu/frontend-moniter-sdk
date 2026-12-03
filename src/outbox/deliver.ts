import { acceptedIdsFromResponse } from "./ack.js";
import { backoffDelayMs, parseRetryAfterMs } from "./backoff.js";
import {
    recordAcknowledgement,
    recordRejection,
    recordRetry,
} from "./health.js";
import {
    loadRecords,
    pendingSnapshot,
    removeRecords,
    saveRecord,
} from "./queue.js";
import {
    encodeOutboxBody,
    utf8ByteLength,
    type OutboxRecord,
} from "./store.js";

export type DeliveryOutcome =
    | { kind: "acknowledged"; id: string; latencyMs: number }
    | { kind: "retry"; id: string; reason: string; nextAttemptAt: number }
    | { kind: "rejected"; id: string; status: number; reason: string };

/** Foreground request deadline; the record is retained when it elapses. */
export const FOREGROUND_REQUEST_TIMEOUT_MS = 10_000;
/** Aggregate encoded bytes handed to Beacon/keepalive per lifecycle event. */
export const LIFECYCLE_BUDGET_BYTES = 48 * 1024;

export interface DeliverOptions {
    fetchImpl?: typeof fetch | undefined;
    /** Marks the request as a lifecycle handoff (`fetch` keepalive). */
    keepalive?: boolean | undefined;
    now?: (() => number) | undefined;
    random?: (() => number) | undefined;
}

export interface DeliverPendingOptions extends DeliverOptions {
    /**
     * Skip client-chosen backoff (used when connectivity returns). Service
     * `Retry-After` guidance is still honoured.
     */
    ignoreBackoff?: boolean | undefined;
}

async function readResponseBody(response: Response): Promise<unknown> {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
        try {
            return await response.json();
        } catch {
            return undefined;
        }
    }

    try {
        return await response.text();
    } catch {
        return undefined;
    }
}

/** Whether a record may be attempted at `now`. Rejected records never are. */
export function isDue(
    record: OutboxRecord,
    now: number,
    ignoreBackoff = false,
): boolean {
    if (record.status === "rejected") {
        return false;
    }
    if (
        record.serverHoldUntil !== undefined &&
        now < record.serverHoldUntil
    ) {
        return false;
    }
    if (ignoreBackoff) {
        return true;
    }
    return record.nextAttemptAt === undefined || now >= record.nextAttemptAt;
}

async function scheduleRetry(
    record: OutboxRecord,
    reason: string,
    retryAfterMs: number | undefined,
    now: number,
    random: (() => number) | undefined,
): Promise<DeliveryOutcome> {
    const attempts = (record.attempts ?? 0) + 1;
    const delay = retryAfterMs ?? backoffDelayMs(attempts, random);
    const updated: OutboxRecord = {
        ...record,
        attempts,
        nextAttemptAt: now + delay,
    };
    if (retryAfterMs !== undefined) {
        updated.serverHoldUntil = now + retryAfterMs;
    } else {
        delete updated.serverHoldUntil;
    }
    recordRetry();
    await saveRecord(updated);
    return {
        kind: "retry",
        id: record.id,
        reason,
        nextAttemptAt: updated.nextAttemptAt as number,
    };
}

async function markRejected(
    record: OutboxRecord,
    status: number,
    reason: string,
    now: number,
): Promise<DeliveryOutcome> {
    const updated: OutboxRecord = {
        ...record,
        status: "rejected",
        rejection: { status, reason, at: now },
    };
    delete updated.nextAttemptAt;
    delete updated.serverHoldUntil;
    recordRejection({ id: record.id, status, reason, at: now });
    await saveRecord(updated);
    return { kind: "rejected", id: record.id, status, reason };
}

/**
 * POST one stored envelope. The record is deleted only when a valid
 * acknowledgement names its id; otherwise it is rescheduled (retryable) or
 * marked rejected (permanent). Legacy records resent their original body;
 * structured records encode the frozen envelope at this boundary only.
 */
export async function deliverOutboxRecord(
    record: OutboxRecord,
    url: string,
    options: DeliverOptions = {},
): Promise<DeliveryOutcome> {
    const now = options.now ?? Date.now;
    const controller = new AbortController();
    const timer = setTimeout(
        () => controller.abort(),
        FOREGROUND_REQUEST_TIMEOUT_MS,
    );

    const startedAt = now();
    let wireBody: string;
    try {
        wireBody = encodeOutboxBody(record);
    } catch (error) {
        clearTimeout(timer);
        return markRejected(
            record,
            0,
            error instanceof Error ? error.message : "serialize_error",
            now(),
        );
    }

    let response: Response;
    let body: unknown;
    try {
        const fetchImpl = options.fetchImpl ?? globalThis.fetch;
        if (typeof fetchImpl !== "function") {
            throw new Error("fetch_unavailable");
        }
        const init: RequestInit = {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: wireBody,
            signal: controller.signal,
        };
        if (options.keepalive) {
            init.keepalive = true;
        }
        response = await fetchImpl(url, init);
        body = await readResponseBody(response);
    } catch (error) {
        return scheduleRetry(
            record,
            error instanceof Error ? error.message : "network_error",
            undefined,
            now(),
            options.random,
        );
    } finally {
        clearTimeout(timer);
    }

    const finishedAt = now();
    const acceptedIds = acceptedIdsFromResponse(response.status, body);
    if (acceptedIds.includes(record.id)) {
        await removeRecords([record.id]);
        const latencyMs = Math.max(0, finishedAt - startedAt);
        recordAcknowledgement(latencyMs);
        return { kind: "acknowledged", id: record.id, latencyMs };
    }

    const { status } = response;
    const reason = `http_${status}`;

    // 202 without an acknowledgement naming this id is a malformed or partial
    // acknowledgement: unacknowledged, so retry the same envelope.
    if (status === 202) {
        return scheduleRetry(record, reason, undefined, finishedAt, options.random);
    }
    // A legacy endpoint answers 2xx without ids and can never acknowledge.
    if (status >= 200 && status < 300) {
        return markRejected(record, status, "no_acknowledgement", finishedAt);
    }
    if (status === 408 || status === 429 || status >= 500) {
        return scheduleRetry(
            record,
            reason,
            parseRetryAfterMs(response.headers.get("retry-after"), finishedAt),
            finishedAt,
            options.random,
        );
    }
    if (status >= 400) {
        return markRejected(record, status, reason, finishedAt);
    }
    return scheduleRetry(record, reason, undefined, finishedAt, options.random);
}

/**
 * Attempt foreground delivery of every pending record whose retry time has
 * arrived. Returns the outcomes of the attempts that were made.
 */
export async function deliverPendingOutbox(
    url: string,
    options: DeliverPendingOptions = {},
): Promise<DeliveryOutcome[]> {
    const now = options.now ?? Date.now;
    const records = await loadRecords();
    const outcomes: DeliveryOutcome[] = [];
    for (const record of records) {
        if (!isDue(record, now(), options.ignoreBackoff === true)) {
            continue;
        }
        outcomes.push(await deliverOutboxRecord(record, url, options));
    }
    return outcomes;
}

export interface LifecycleHandoff {
    id: string;
    transport: "keepalive" | "beacon";
    /** Browser accepted the handoff. This is never a service acknowledgement. */
    accepted: boolean;
}

export interface LifecycleHandoffResult {
    handedOff: LifecycleHandoff[];
    /** Pending records left in the Outbox because of the size budget. */
    deferred: string[];
}

let keepaliveInFlightBytes = 0;
const handoffInFlight = new Set<string>();

export interface LifecycleHandoffOptions extends DeliverOptions {
    sendBeacon?: ((url: string, data: string) => boolean) | undefined;
}

/**
 * Best-effort synchronous handoff while the page is hiding or terminating.
 * Oldest pending records are selected until the lifecycle size budget is
 * used. Nothing is deleted here: only a response acknowledgement observed by
 * `deliverOutboxRecord` removes a record; Beacon acceptance never does.
 */
export function handoffPendingForLifecycle(
    url: string,
    options: LifecycleHandoffOptions = {},
): LifecycleHandoffResult {
    const now = (options.now ?? Date.now)();
    const result: LifecycleHandoffResult = { handedOff: [], deferred: [] };
    let remaining = LIFECYCLE_BUDGET_BYTES - keepaliveInFlightBytes;

    for (const record of pendingSnapshot()) {
        // Replay data is large and must never use Beacon/keepalive; it waits
        // for foreground HTTP delivery regardless of its encoded size.
        if (record.kind === "replay-chunk") {
            continue;
        }
        if (
            handoffInFlight.has(record.id) ||
            (record.serverHoldUntil !== undefined && now < record.serverHoldUntil)
        ) {
            continue;
        }

        let bytes: number;
        let wireBody: string;
        try {
            wireBody = encodeOutboxBody(record);
            bytes = utf8ByteLength(wireBody);
        } catch (error) {
            // Unencodable envelopes never fit a budget and can never be sent.
            void markRejected(
                record,
                0,
                error instanceof Error ? error.message : "serialize_error",
                now,
            );
            continue;
        }
        if (bytes > remaining) {
            result.deferred.push(record.id);
            continue;
        }

        const fetchImpl = options.fetchImpl ?? globalThis.fetch;
        if (typeof fetchImpl === "function") {
            remaining -= bytes;
            keepaliveInFlightBytes += bytes;
            handoffInFlight.add(record.id);
            result.handedOff.push({
                id: record.id,
                transport: "keepalive",
                accepted: true,
            });
            void deliverOutboxRecord(record, url, {
                ...options,
                fetchImpl,
                keepalive: true,
            })
                .catch(() => undefined)
                .finally(() => {
                    keepaliveInFlightBytes -= bytes;
                    handoffInFlight.delete(record.id);
                });
            continue;
        }

        const beacon =
            options.sendBeacon ??
            (typeof navigator !== "undefined" &&
            typeof navigator.sendBeacon === "function"
                ? (target: string, data: string) =>
                      navigator.sendBeacon(target, data)
                : undefined);
        if (!beacon) {
            continue;
        }
        remaining -= bytes;
        let accepted = false;
        try {
            accepted = beacon(url, wireBody);
        } catch {
            accepted = false;
        }
        result.handedOff.push({ id: record.id, transport: "beacon", accepted });
    }

    return result;
}

export function resetLifecycleHandoffForTests(): void {
    keepaliveInFlightBytes = 0;
    handoffInFlight.clear();
}
