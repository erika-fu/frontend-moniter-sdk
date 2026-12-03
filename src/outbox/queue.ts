import {
    addToUsage,
    admissionDecision,
    categoryOf,
    emptyUsage,
    getCapacityPolicy,
} from "./capacity.js";
import {
    clearCapacityBlock,
    composeDeliveryHealth,
    emptyUsageByCategory,
    recordCapacityRefusal,
    recordDroppedMemoryRecords,
    recordPersistenceFailure,
    recordPersistenceOk,
    recordPurgedRejectedRecords,
    type DeliveryHealth,
    type QueueStats,
} from "./health.js";
import {
    classifyStorageError,
    deleteOutboxRecords,
    listOutboxRecords,
    outboxRecordBytes,
    putOutboxRecord,
    utf8ByteLength,
    type OutboxCategory,
    type OutboxRecord,
} from "./store.js";

/** Bounds for the explicit non-durable fallback used when IndexedDB fails. */
export const MEMORY_FALLBACK_MAX_RECORDS = 20;
export const MEMORY_FALLBACK_MAX_BYTES = 1024 * 1024;
/**
 * Product policy for permanently rejected records, which are never retried:
 * only the newest few are kept for diagnostics. They do not count toward a
 * capacity budget, and removals are counted in `purgedRejectedRecords`.
 */
export const MAX_REJECTED_DIAGNOSTIC_RECORDS = 50;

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
/** Ids registered in the mirror that still await their admission decision. */
const provisional = new Set<string>();
/**
 * Whether persisted records have been read into the mirror at least once.
 * Capacity is accounted from the mirror, so admission waits for this after a
 * restart to see the usage left by an earlier page load.
 */
let hydrated = false;
let hydration: Promise<void> | undefined;

/**
 * Read persisted records into the mirror once. Started as soon as reporting is
 * configured, so it normally finishes long before the first record is written.
 */
export function hydrateOutbox(): Promise<void> {
    if (hydrated) {
        return Promise.resolve();
    }
    hydration ??= loadRecords().then(() => undefined);
    return hydration;
}

export function byteLength(value: string): number {
    return utf8ByteLength(value);
}

function byCreatedAt(a: OutboxRecord, b: OutboxRecord): number {
    return a.createdAt - b.createdAt;
}

function enforceMemoryBound(): void {
    let bytes = 0;
    for (const id of memoryOnly) {
        const stored = mirror.get(id);
        bytes += stored ? outboxRecordBytes(stored) : 0;
    }

    let dropped = 0;
    for (const id of memoryOnly) {
        if (
            memoryOnly.size <= MEMORY_FALLBACK_MAX_RECORDS &&
            bytes <= MEMORY_FALLBACK_MAX_BYTES
        ) {
            break;
        }
        const stored = mirror.get(id);
        bytes -= stored ? outboxRecordBytes(stored) : 0;
        memoryOnly.delete(id);
        mirror.delete(id);
        dropped += 1;
    }
    if (dropped > 0) {
        recordDroppedMemoryRecords(dropped);
    }
}

/**
 * Whether a mirror record occupies persistent capacity. Rejected records,
 * memory-lane records, and records still waiting for their admission decision
 * do not.
 */
function countsTowardCapacity(record: OutboxRecord): boolean {
    return (
        record.status !== "rejected" &&
        !memoryOnly.has(record.id) &&
        !provisional.has(record.id)
    );
}

/** Persistent usage of one category, ignoring `excludeId` (a re-enqueue). */
function categoryUsage(category: OutboxCategory, excludeId?: string) {
    const usage = emptyUsage();
    for (const stored of mirror.values()) {
        if (
            stored.id !== excludeId &&
            countsTowardCapacity(stored) &&
            categoryOf(stored) === category
        ) {
            addToUsage(usage, outboxRecordBytes(stored), stored.createdAt);
        }
    }
    return usage;
}

/**
 * Decide whether the category budget can take a new durable write, and count
 * the refusal when it cannot. A refusal never evicts a stored record.
 */
function admitOrRefuse(record: OutboxRecord): boolean {
    const category = categoryOf(record);
    const bytes = outboxRecordBytes(record);
    const decision = admissionDecision(
        categoryUsage(category, record.id),
        bytes,
        getCapacityPolicy().budgets[category],
    );
    if (decision === "admit") {
        return true;
    }
    recordCapacityRefusal(category, bytes, decision === "refuse-full");
    return false;
}

/**
 * Register a record in the mirror synchronously, then admit and persist it.
 * A full category budget refuses the write (`refused`); a storage failure
 * moves it to the bounded in-memory fallback and degrades health.
 */
export async function enqueueRecord(
    record: OutboxRecord,
): Promise<"persisted" | "memory" | "dropped" | "refused" | "acknowledged"> {
    // Registered first so lifecycle handoff can see it before storage settles.
    mirror.set(record.id, record);
    persisting.add(record.id);
    if (!hydrated) {
        // Not counted toward capacity until its admission is decided, so
        // concurrent cold-start records cannot refuse each other.
        provisional.add(record.id);
    }
    try {
        if (provisional.has(record.id)) {
            await hydrateOutbox();
            provisional.delete(record.id);
        }
        // A handoff may have acknowledged, retried, or rejected the record
        // while it waited; always persist the latest copy, never a stale one.
        const latest = mirror.get(record.id);
        if (!latest) {
            return "acknowledged";
        }
        if (latest.status !== "rejected" && !admitOrRefuse(latest)) {
            mirror.delete(record.id);
            return "refused";
        }
        try {
            await putOutboxRecord(latest);
            recordPersistenceOk();
            return "persisted";
        } catch (error) {
            recordPersistenceFailure(classifyStorageError(error));
            memoryOnly.add(record.id);
            enforceMemoryBound();
            return memoryOnly.has(record.id) ? "memory" : "dropped";
        }
    } finally {
        provisional.delete(record.id);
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
        // A successful read says nothing about writes, so it must not clear a
        // write failure such as a quota error; only a write or delete does.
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
    } catch (error) {
        recordPersistenceFailure(classifyStorageError(error));
    }
    hydrated = true;
    return [...mirror.values()].sort(byCreatedAt);
}

/**
 * Keep only the newest diagnostic rejected records. This is an explicit,
 * counted retention policy for records the service permanently refused.
 */
async function pruneRejectedRecords(): Promise<void> {
    const rejected = [...mirror.values()]
        .filter((stored) => stored.status === "rejected")
        .sort(
            (a, b) =>
                (a.rejection?.at ?? a.createdAt) -
                (b.rejection?.at ?? b.createdAt),
        );
    const excess = rejected.length - MAX_REJECTED_DIAGNOSTIC_RECORDS;
    if (excess <= 0) {
        return;
    }
    const ids = rejected.slice(0, excess).map((stored) => stored.id);
    recordPurgedRejectedRecords(ids.length);
    await removeRecords(ids);
}

/** Persist updated retry metadata; the frozen envelope / body never changes. */
export async function saveRecord(record: OutboxRecord): Promise<void> {
    mirror.set(record.id, record);
    if (record.status === "rejected") {
        // A rejected record no longer occupies its category budget.
        clearCapacityBlock(categoryOf(record));
    }
    if (memoryOnly.has(record.id) || provisional.has(record.id)) {
        // A record still being admitted is written, with these updates, by its
        // pending `enqueueRecord`; writing here would bypass admission.
        return;
    }
    try {
        await putOutboxRecord(record);
        recordPersistenceOk();
    } catch (error) {
        recordPersistenceFailure(classifyStorageError(error));
    }
    if (record.status === "rejected") {
        await pruneRejectedRecords();
    }
}

/** Delete exactly the acknowledged records; freed capacity resumes writes. */
export async function removeRecords(ids: string[]): Promise<void> {
    const durableIds = ids.filter((id) => !memoryOnly.has(id));
    for (const id of ids) {
        const stored = mirror.get(id);
        if (stored) {
            clearCapacityBlock(categoryOf(stored));
        }
        mirror.delete(id);
        memoryOnly.delete(id);
    }
    if (durableIds.length === 0) {
        return;
    }
    try {
        await deleteOutboxRecords(durableIds);
        recordPersistenceOk();
    } catch (error) {
        recordPersistenceFailure(classifyStorageError(error));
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
        usage: emptyUsageByCategory(),
    };
    for (const record of mirror.values()) {
        if (record.status === "rejected") {
            stats.rejectedRecords += 1;
            continue;
        }
        const bytes = outboxRecordBytes(record);
        stats.pendingRecords += 1;
        stats.pendingBytes += bytes;
        if (countsTowardCapacity(record)) {
            addToUsage(stats.usage[categoryOf(record)], bytes, record.createdAt);
        }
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
    hydrated = false;
    hydration = undefined;
}
