export interface DeliveryRejection {
    id: string;
    status: number;
    reason: string;
    at: number;
}

/**
 * Observable delivery health. `degraded` means the SDK is not currently able
 * to claim durable persistence: IndexedDB failed or records live only in the
 * bounded in-memory fallback.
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
}

interface Counters {
    retryCount: number;
    lastAckLatencyMs: number | undefined;
    permanentRejections: number;
    lastRejection: DeliveryRejection | undefined;
    persistenceFailures: number;
    persistenceDegraded: boolean;
    droppedMemoryRecords: number;
}

function initialCounters(): Counters {
    return {
        retryCount: 0,
        lastAckLatencyMs: undefined,
        permanentRejections: 0,
        lastRejection: undefined,
        persistenceFailures: 0,
        persistenceDegraded: false,
        droppedMemoryRecords: 0,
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

export function recordPersistenceFailure(): void {
    counters.persistenceFailures += 1;
    counters.persistenceDegraded = true;
}

export function recordPersistenceOk(): void {
    counters.persistenceDegraded = false;
}

export function recordDroppedMemoryRecords(count: number): void {
    counters.droppedMemoryRecords += count;
}

export interface QueueStats {
    pendingRecords: number;
    pendingBytes: number;
    rejectedRecords: number;
    memoryFallbackRecords: number;
}

export function composeDeliveryHealth(stats: QueueStats): DeliveryHealth {
    return {
        ...stats,
        retryCount: counters.retryCount,
        lastAckLatencyMs: counters.lastAckLatencyMs,
        permanentRejections: counters.permanentRejections,
        lastRejection: counters.lastRejection
            ? { ...counters.lastRejection }
            : undefined,
        persistenceFailures: counters.persistenceFailures,
        degraded:
            counters.persistenceDegraded || stats.memoryFallbackRecords > 0,
        droppedMemoryRecords: counters.droppedMemoryRecords,
    };
}

export function resetDeliveryHealthForTests(): void {
    counters = initialCounters();
}
