import type { OutboxCategory, OutboxRecord } from "./store.js";

export type { OutboxCategory } from "./store.js";

export const OUTBOX_CATEGORIES: readonly OutboxCategory[] = [
    "normal",
    "error",
    "replay",
];

/** Hard limit of one category. Reaching it refuses writes; it never evicts. */
export interface CategoryBudget {
    maxRecords: number;
    maxBytes: number;
}

/**
 * Explicit capacity policy. Each category owns an independent budget, so the
 * error budget is reserved by construction: no volume of normal reports or
 * Replay chunks can consume it.
 */
export interface OutboxCapacityOptions {
    normal?: Partial<CategoryBudget> | undefined;
    error?: Partial<CategoryBudget> | undefined;
    replay?: Partial<CategoryBudget> | undefined;
    /** Fraction (0, 1] of a budget at which a warning begins. Default 0.8. */
    softThreshold?: number | undefined;
    /** Age (ms) after which an unacknowledged record counts as long-pending. */
    longPendingMs?: number | undefined;
}

export interface CapacityPolicy {
    budgets: Record<OutboxCategory, CategoryBudget>;
    softThreshold: number;
    longPendingMs: number;
}

const MIB = 1024 * 1024;

export const DEFAULT_CAPACITY_POLICY: Readonly<CapacityPolicy> = {
    budgets: {
        normal: { maxRecords: 500, maxBytes: 4 * MIB },
        error: { maxRecords: 200, maxBytes: 2 * MIB },
        replay: { maxRecords: 64, maxBytes: 16 * MIB },
    },
    softThreshold: 0.8,
    longPendingMs: 24 * 60 * 60 * 1000,
};

/** Build one value per category, e.g. empty usage or zeroed counters. */
export function mapCategories<T>(
    make: (category: OutboxCategory) => T,
): Record<OutboxCategory, T> {
    return {
        normal: make("normal"),
        error: make("error"),
        replay: make("replay"),
    };
}

function clonePolicy(policy: Readonly<CapacityPolicy>): CapacityPolicy {
    return {
        budgets: mapCategories((category) => ({ ...policy.budgets[category] })),
        softThreshold: policy.softThreshold,
        longPendingMs: policy.longPendingMs,
    };
}

let activePolicy = clonePolicy(DEFAULT_CAPACITY_POLICY);

function positiveInteger(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value >= 1
        ? Math.floor(value)
        : undefined;
}

/** Apply configured budgets. Missing or invalid fields keep their value. */
export function setCapacityOptions(options: OutboxCapacityOptions = {}): void {
    for (const category of OUTBOX_CATEGORIES) {
        const budget = options[category];
        if (!budget) {
            continue;
        }
        const maxRecords = positiveInteger(budget.maxRecords);
        const maxBytes = positiveInteger(budget.maxBytes);
        if (maxRecords !== undefined) {
            activePolicy.budgets[category].maxRecords = maxRecords;
        }
        if (maxBytes !== undefined) {
            activePolicy.budgets[category].maxBytes = maxBytes;
        }
    }

    const soft = options.softThreshold;
    if (typeof soft === "number" && soft > 0 && soft <= 1) {
        activePolicy.softThreshold = soft;
    }
    const longPending = positiveInteger(options.longPendingMs);
    if (longPending !== undefined) {
        activePolicy.longPendingMs = longPending;
    }
}

export function resetCapacityOptions(): void {
    activePolicy = clonePolicy(DEFAULT_CAPACITY_POLICY);
}

export function getCapacityPolicy(): CapacityPolicy {
    return clonePolicy(activePolicy);
}

/** Category of a stored record; records written by older SDKs have none. */
export function categoryOf(
    record: Pick<OutboxRecord, "kind" | "category">,
): OutboxCategory {
    if (record.category) {
        return record.category;
    }
    return record.kind === "replay-chunk" ? "replay" : "normal";
}

export interface CategoryUsage {
    records: number;
    bytes: number;
    oldestCreatedAt: number | undefined;
}

export function emptyUsage(): CategoryUsage {
    return { records: 0, bytes: 0, oldestCreatedAt: undefined };
}

export function addToUsage(
    usage: CategoryUsage,
    bytes: number,
    createdAt: number,
): void {
    usage.records += 1;
    usage.bytes += bytes;
    usage.oldestCreatedAt =
        usage.oldestCreatedAt === undefined
            ? createdAt
            : Math.min(usage.oldestCreatedAt, createdAt);
}

export type AdmissionDecision =
    /** The record fits the budget. */
    | "admit"
    /** The budget is exhausted; writes are refused until space is freed. */
    | "refuse-full"
    /** The record alone exceeds the budget and can never fit. */
    | "refuse-oversize";

export function admissionDecision(
    usage: CategoryUsage,
    recordBytes: number,
    budget: CategoryBudget,
): AdmissionDecision {
    if (recordBytes > budget.maxBytes) {
        return "refuse-oversize";
    }
    if (
        usage.records + 1 > budget.maxRecords ||
        usage.bytes + recordBytes > budget.maxBytes
    ) {
        return "refuse-full";
    }
    return "admit";
}

export type CategoryState = "ok" | "warning" | "storage-full";
export type CategoryWarning = "soft-limit" | "long-pending";

export interface CategoryCapacity {
    /** Unacknowledged persistent records currently held for this category. */
    records: number;
    bytes: number;
    /** Age of the oldest pending record; undefined when none is pending. */
    oldestPendingAgeMs: number | undefined;
    budget: {
        maxRecords: number;
        maxBytes: number;
        /** Usage at which the warning state begins. */
        softRecords: number;
        softBytes: number;
    };
    state: CategoryState;
    warnings: CategoryWarning[];
    /** New durable writes refused for lack of capacity since SDK start. */
    refusedRecords: number;
    refusedBytes: number;
}

export interface CategoryRuntime {
    /** A write was refused and no space has been freed since. */
    blocked: boolean;
    refusedRecords: number;
    refusedBytes: number;
}

export function describeCategory(
    usage: CategoryUsage,
    budget: CategoryBudget,
    runtime: CategoryRuntime,
    policy: CapacityPolicy,
    now: number,
): CategoryCapacity {
    const softRecords = Math.max(
        1,
        Math.ceil(budget.maxRecords * policy.softThreshold),
    );
    const softBytes = Math.max(1, Math.ceil(budget.maxBytes * policy.softThreshold));
    const oldestPendingAgeMs =
        usage.oldestCreatedAt === undefined
            ? undefined
            : Math.max(0, now - usage.oldestCreatedAt);

    const full =
        runtime.blocked ||
        usage.records >= budget.maxRecords ||
        usage.bytes >= budget.maxBytes;

    const warnings: CategoryWarning[] = [];
    if (usage.records >= softRecords || usage.bytes >= softBytes) {
        warnings.push("soft-limit");
    }
    if (
        oldestPendingAgeMs !== undefined &&
        oldestPendingAgeMs >= policy.longPendingMs
    ) {
        warnings.push("long-pending");
    }

    return {
        records: usage.records,
        bytes: usage.bytes,
        oldestPendingAgeMs,
        budget: {
            maxRecords: budget.maxRecords,
            maxBytes: budget.maxBytes,
            softRecords,
            softBytes,
        },
        state: full ? "storage-full" : warnings.length > 0 ? "warning" : "ok",
        warnings,
        refusedRecords: runtime.refusedRecords,
        refusedBytes: runtime.refusedBytes,
    };
}
