import {
    composeDeliveryHealth,
    recordDroppedMemoryRecords,
    recordPersistenceFailure,
    recordPersistenceOk,
    type DeliveryHealth,
    type QueueStats,
} from "./health.js";
import {
    deleteOutboxRecords,
    listOutboxRecords,
    putOutboxRecord,
    type OutboxRecord,
} from "./store.js";

/** Bounds for the explicit non-durable fallback used when IndexedDB fails. */
export const MEMORY_FALLBACK_MAX_RECORDS = 20;
export const MEMORY_FALLBACK_MAX_BYTES = 1024 * 1024;

/**
 * Synchronous view of every known unacknowledged record. IndexedDB stays the
 * source of truth for durable records; the mirror lets lifecycle handlers
 * select payloads without awaiting storage while the page is unloading.
 */
let mirror = new Map<string, OutboxRecord>();
/** Ids that could not be persisted and live only in memory. */
const memoryOnly = new Set<string>();
/** Ids whose IndexedDB write has not finished yet. */
const persisting = new Set<string>();

export function byteLength(value: string): number {
    if (typeof TextEncoder !== "undefined") {
        return new TextEncoder().encode(value).byteLength;
    }
    return value.length;
}

function byCreatedAt(a: OutboxRecord, b: OutboxRecord): number {
    return a.createdAt - b.createdAt;
}

function enforceMemoryBound(): void {
    let bytes = 0;
    for (const id of memoryOnly) {
        bytes += byteLength(mirror.get(id)?.encodedBody ?? "");
    }

    let dropped = 0;
    for (const id of memoryOnly) {
        if (
            memoryOnly.size <= MEMORY_FALLBACK_MAX_RECORDS &&
            bytes <= MEMORY_FALLBACK_MAX_BYTES
        ) {
            break;
        }
        bytes -= byteLength(mirror.get(id)?.encodedBody ?? "");
        memoryOnly.delete(id);
        mirror.delete(id);
        dropped += 1;
    }
    if (dropped > 0) {
        recordDroppedMemoryRecords(dropped);
    }
}

/**
 * Register a record in the mirror synchronously, then persist it. A storage
 * failure moves it to the bounded in-memory fallback and degrades health.
 */
export async function enqueueRecord(
    record: OutboxRecord,
): Promise<"persisted" | "memory" | "dropped"> {
    mirror.set(record.id, record);
    persisting.add(record.id);
    try {
        await putOutboxRecord(record);
        recordPersistenceOk();
        return "persisted";
    } catch {
        recordPersistenceFailure();
        memoryOnly.add(record.id);
        enforceMemoryBound();
        return memoryOnly.has(record.id) ? "memory" : "dropped";
    } finally {
        persisting.delete(record.id);
    }
}

/**
 * Reload the durable records, merged with records that only exist in memory.
 * When storage cannot be read, the in-memory view is returned unchanged.
 */
export async function loadRecords(): Promise<OutboxRecord[]> {
    try {
        const stored = await listOutboxRecords();
        recordPersistenceOk();
        const next = new Map<string, OutboxRecord>();
        for (const record of stored) {
            next.set(record.id, record);
        }
        for (const id of [...memoryOnly, ...persisting]) {
            const local = mirror.get(id);
            if (local && !next.has(id)) {
                next.set(id, local);
            }
        }
        mirror = next;
    } catch {
        recordPersistenceFailure();
    }
    return [...mirror.values()].sort(byCreatedAt);
}

/** Persist updated retry metadata; the encoded body never changes. */
export async function saveRecord(record: OutboxRecord): Promise<void> {
    mirror.set(record.id, record);
    if (memoryOnly.has(record.id)) {
        return;
    }
    try {
        await putOutboxRecord(record);
        recordPersistenceOk();
    } catch {
        recordPersistenceFailure();
    }
}

/** Delete exactly the acknowledged records. */
export async function removeRecords(ids: string[]): Promise<void> {
    const durableIds = ids.filter((id) => !memoryOnly.has(id));
    for (const id of ids) {
        mirror.delete(id);
        memoryOnly.delete(id);
    }
    if (durableIds.length === 0) {
        return;
    }
    try {
        await deleteOutboxRecords(durableIds);
        recordPersistenceOk();
    } catch {
        recordPersistenceFailure();
    }
}

/** Unacknowledged, still-retryable records, oldest first (synchronous). */
export function pendingSnapshot(): OutboxRecord[] {
    return [...mirror.values()]
        .filter((record) => record.status !== "rejected")
        .sort(byCreatedAt);
}

export function queueStats(): QueueStats {
    const stats: QueueStats = {
        pendingRecords: 0,
        pendingBytes: 0,
        rejectedRecords: 0,
        memoryFallbackRecords: memoryOnly.size,
    };
    for (const record of mirror.values()) {
        if (record.status === "rejected") {
            stats.rejectedRecords += 1;
            continue;
        }
        stats.pendingRecords += 1;
        stats.pendingBytes += byteLength(record.encodedBody);
    }
    return stats;
}

/** Latest delivery-health snapshot (counts are as of the last Outbox sync). */
export function getDeliveryHealth(): DeliveryHealth {
    return composeDeliveryHealth(queueStats());
}

export function resetOutboxQueueForTests(): void {
    mirror = new Map();
    memoryOnly.clear();
    persisting.clear();
}
