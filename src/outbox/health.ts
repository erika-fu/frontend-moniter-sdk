import {
    getBackgroundTriggerHealth,
    resetBackgroundTriggerForTests,
    type BackgroundTriggerHealth,
} from "./backgroundSync.js";
import {
    OUTBOX_CATEGORIES,
    describeCategory,
    emptyUsage,
    getCapacityPolicy,
    mapCategories,
    type CategoryCapacity,
    type CategoryRuntime,
    type CategoryUsage,
} from "./capacity.js";
import type { OutboxCategory, StorageFailureKind } from "./store.js";

export interface DeliveryRejection {
    id: string;
    status: number;
    reason: string;
    at: number;
}

/** Result of asking the browser to make site storage persistent. */
export type StoragePersistence =
    | "unknown"
    | "granted"
    | "denied"
    | "unsupported"
    | "error";

/**
 * Overall delivery state, most severe first:
 * `storage-full` (a budget is exhausted or the browser reported a quota
 * failure), `degraded` (not durably persisting), `warning` (soft limit,
 * long-pending records, or refused storage persistence), `healthy`.
 */
export type DeliveryState = "healthy" | "warning" | "degraded" | "storage-full";

/**
 * Observable delivery health. `degraded` means the SDK is not currently able
 * to claim durable persistence: IndexedDB failed, records live only in the
 * bounded in-memory fallback, or a capacity budget refused new writes.
 */
export interface DeliveryHealth {
    /** Records still awaiting a service acknowledgement (retryable). */
    pendingRecords: number;
    pendingBytes: number;
    /** Permanently rejected records kept for diagnostics, never retried. */
    rejectedRecords: number;
    /** Cumulative retryable failures that scheduled another attempt. */
    retryCount: number;
    /** Request round-trip of the latest acknowledged delivery. */
    lastAckLatencyMs: number | undefined;
    permanentRejections: number;
    lastRejection: DeliveryRejection | undefined;
    persistenceFailures: number;
    degraded: boolean;
    /** Records currently held only in memory (not durable). */
    memoryFallbackRecords: number;
    /** Memory-fallback records dropped to stay within the memory bound. */
    droppedMemoryRecords: number;
    state: DeliveryState;
    /** Per-category persistent usage, oldest pending age, and budget. */
    capacity: Record<OutboxCategory, CategoryCapacity>;
    /** Latest storage failure, or `none` after storage works again. */
    persistenceFailureKind: StorageFailureKind | "none";
    /** Cumulative IndexedDB `QuotaExceededError` write failures. */
    quotaFailures: number;
    storagePersistence: StoragePersistence;
    /** Diagnostic rejected records removed to honour the retention bound. */
    purgedRejectedRecords: number;
    /**
     * Availability of the optional Background Sync retry trigger. Separate
     * from acknowledgement: a registered trigger delivers nothing by itself.
     */
    backgroundTrigger: BackgroundTriggerHealth;
}

interface Counters {
    retryCount: number;
    lastAckLatencyMs: number | undefined;
    permanentRejections: number;
    lastRejection: DeliveryRejection | undefined;
    persistenceFailures: number;
    persistenceDegraded: boolean;
    persistenceFailureKind: StorageFailureKind | "none";
    quotaFailures: number;
    storagePersistence: StoragePersistence;
    purgedRejectedRecords: number;
    droppedMemoryRecords: number;
    categories: Record<OutboxCategory, CategoryRuntime>;
}

function initialCategoryCounters(): CategoryRuntime {
    return { blocked: false, refusedRecords: 0, refusedBytes: 0 };
}

function initialCounters(): Counters {
    return {
        retryCount: 0,
        lastAckLatencyMs: undefined,
        permanentRejections: 0,
        lastRejection: undefined,
        persistenceFailures: 0,
        persistenceDegraded: false,
        persistenceFailureKind: "none",
        quotaFailures: 0,
        storagePersistence: "unknown",
        purgedRejectedRecords: 0,
        droppedMemoryRecords: 0,
        categories: mapCategories(initialCategoryCounters),
    };
}

let counters = initialCounters();

export function recordRetry(): void {
    counters.retryCount += 1;
}

export function recordAcknowledgement(latencyMs: number): void {
    counters.lastAckLatencyMs = latencyMs;
}

export function recordRejection(rejection: DeliveryRejection): void {
    counters.permanentRejections += 1;
    counters.lastRejection = rejection;
}

export function recordPersistenceFailure(
    kind: StorageFailureKind = "error",
): void {
    counters.persistenceFailures += 1;
    counters.persistenceDegraded = true;
    counters.persistenceFailureKind = kind;
    if (kind === "quota-exceeded") {
        counters.quotaFailures += 1;
    }
}

export function recordPersistenceOk(): void {
    counters.persistenceDegraded = false;
    counters.persistenceFailureKind = "none";
}

export function recordDroppedMemoryRecords(count: number): void {
    counters.droppedMemoryRecords += count;
}

export function recordPurgedRejectedRecords(count: number): void {
    counters.purgedRejectedRecords += count;
}

export function recordStoragePersistence(result: StoragePersistence): void {
    counters.storagePersistence = result;
}

/**
 * A durable write was refused. `blocking` marks the category storage-full
 * until space is freed; an oversize record only counts as refused.
 */
export function recordCapacityRefusal(
    category: OutboxCategory,
    bytes: number,
    blocking: boolean,
): void {
    const entry = counters.categories[category];
    entry.refusedRecords += 1;
    entry.refusedBytes += bytes;
    if (blocking) {
        entry.blocked = true;
    }
}

/** Space was freed in this category (acknowledgement, rejection, purge). */
export function clearCapacityBlock(category: OutboxCategory): void {
    counters.categories[category].blocked = false;
}

export interface QueueStats {
    pendingRecords: number;
    pendingBytes: number;
    rejectedRecords: number;
    memoryFallbackRecords: number;
    /** Persistent (non-memory, non-rejected) usage per capacity category. */
    usage: Record<OutboxCategory, CategoryUsage>;
}

export function emptyUsageByCategory(): Record<OutboxCategory, CategoryUsage> {
    return mapCategories(emptyUsage);
}

export function composeDeliveryHealth(
    stats: QueueStats,
    now: number = Date.now(),
): DeliveryHealth {
    const policy = getCapacityPolicy();
    const capacity = {} as Record<OutboxCategory, CategoryCapacity>;
    for (const category of OUTBOX_CATEGORIES) {
        capacity[category] = describeCategory(
            stats.usage[category],
            policy.budgets[category],
            counters.categories[category],
            policy,
            now,
        );
    }

    const categories = OUTBOX_CATEGORIES.map((category) => capacity[category]);
    const storageFull =
        counters.persistenceFailureKind === "quota-exceeded" ||
        categories.some((entry) => entry.state === "storage-full");
    const degraded =
        counters.persistenceDegraded ||
        stats.memoryFallbackRecords > 0 ||
        storageFull;
    const warning =
        counters.storagePersistence === "denied" ||
        categories.some((entry) => entry.state === "warning");

    const { usage: _usage, ...queue } = stats;
    return {
        ...queue,
        retryCount: counters.retryCount,
        lastAckLatencyMs: counters.lastAckLatencyMs,
        permanentRejections: counters.permanentRejections,
        lastRejection: counters.lastRejection
            ? { ...counters.lastRejection }
            : undefined,
        persistenceFailures: counters.persistenceFailures,
        degraded,
        droppedMemoryRecords: counters.droppedMemoryRecords,
        state: storageFull
            ? "storage-full"
            : degraded
              ? "degraded"
              : warning
                ? "warning"
                : "healthy",
        capacity,
        persistenceFailureKind: counters.persistenceFailureKind,
        quotaFailures: counters.quotaFailures,
        storagePersistence: counters.storagePersistence,
        purgedRejectedRecords: counters.purgedRejectedRecords,
        backgroundTrigger: getBackgroundTriggerHealth(),
    };
}

export function resetDeliveryHealthForTests(): void {
    counters = initialCounters();
    resetBackgroundTriggerForTests();
}
