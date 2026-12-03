export interface OutboxRejection {
    /** HTTP status of the permanent rejection (0 when not HTTP related). */
    status: number;
    reason: string;
    at: number;
}

/** Independently budgeted kinds of durable telemetry. */
export type OutboxCategory = "normal" | "error" | "replay";

/** Why an IndexedDB operation failed, as observable by delivery health. */
export type StorageFailureKind = "unavailable" | "quota-exceeded" | "error";

/** IndexedDB cannot be opened (missing, blocked, or denied by the browser). */
export class OutboxUnavailableError extends Error {
    constructor(message: string, options?: { cause?: unknown }) {
        super(message);
        this.name = "OutboxUnavailableError";
        if (options?.cause !== undefined) {
            (this as { cause?: unknown }).cause = options.cause;
        }
    }
}

/** DOMException code of `QuotaExceededError` in legacy browsers. */
const QUOTA_EXCEEDED_CODE = 22;

export function classifyStorageError(error: unknown): StorageFailureKind {
    if (error instanceof OutboxUnavailableError) {
        return "unavailable";
    }
    const candidate = error as { name?: unknown; code?: unknown } | null;
    if (
        candidate?.name === "QuotaExceededError" ||
        candidate?.code === QUOTA_EXCEEDED_CODE
    ) {
        return "quota-exceeded";
    }
    return "error";
}

export interface OutboxRecord {
    id: string;
    /**
     * Capacity category. Absent on records written by older SDK versions;
     * those are inferred from `kind`.
     */
    category?: OutboxCategory | undefined;
    /**
     * Structured, normalized envelope frozen at enqueue time. New SDK writes
     * use this field; IndexedDB stores it as a structured-clone value.
     */
    envelope?: unknown | undefined;
    /**
     * Legacy pre-encoded JSON body from older SDK versions. Absent on records
     * written by the current SDK. Retained so upgrades can still deliver
     * pending records byte-for-byte.
     */
    encodedBody?: string | undefined;
    createdAt: number;
    /**
     * `replay-chunk` records carry Replay data. They are only ever delivered by
     * foreground HTTP and are never selected for Beacon/keepalive handoff.
     * Absent means an ordinary report.
     */
    kind?: "report" | "replay-chunk" | undefined;
    /** Retryable delivery failures so far; absent means never attempted. */
    attempts?: number | undefined;
    /** Earliest time (epoch ms) the scheduler may retry this record. */
    nextAttemptAt?: number | undefined;
    /** Service-supplied retry guidance (epoch ms); honoured even after `online`. */
    serverHoldUntil?: number | undefined;
    /** `rejected` records are never retried; they stay for diagnostics. */
    status?: "pending" | "rejected" | undefined;
    rejection?: OutboxRejection | undefined;
}

/** UTF-8 size of a string; shared by capacity accounting and wire encoding. */
export function utf8ByteLength(value: string): number {
    if (typeof TextEncoder !== "undefined") {
        return new TextEncoder().encode(value).byteLength;
    }
    return value.length;
}

/**
 * Wire body for one Outbox record. Legacy records keep their original string;
 * structured records are JSON-encoded only at the transport boundary.
 */
export function encodeOutboxBody(record: OutboxRecord): string {
    if (typeof record.encodedBody === "string") {
        return record.encodedBody;
    }
    if (record.envelope !== undefined) {
        return JSON.stringify(record.envelope);
    }
    throw new Error("outbox_record_missing_payload");
}

/** UTF-8 byte length of the body that delivery would send for this record. */
export function outboxRecordBytes(record: OutboxRecord): number {
    return utf8ByteLength(encodeOutboxBody(record));
}

/**
 * Snapshot an envelope so later mutations of the source object cannot change
 * what was frozen at enqueue time. Falls back to JSON clone when structured
 * clone is unavailable.
 */
export function freezeEnvelope(envelope: unknown): unknown {
    if (typeof structuredClone === "function") {
        return structuredClone(envelope);
    }
    return JSON.parse(JSON.stringify(envelope));
}

const DB_NAME = "frontend-moniter-sdk-outbox";
const DB_VERSION = 1;
const STORE_NAME = "pending";

let dbPromise: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
    if (dbPromise) {
        return dbPromise;
    }

    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof indexedDB === "undefined") {
            reject(new OutboxUnavailableError("IndexedDB is unavailable"));
            return;
        }

        let request: IDBOpenDBRequest;
        try {
            request = indexedDB.open(DB_NAME, DB_VERSION);
        } catch (error) {
            reject(
                new OutboxUnavailableError("IndexedDB cannot be opened", {
                    cause: error,
                }),
            );
            return;
        }
        request.onerror = () => {
            reject(
                new OutboxUnavailableError("Failed to open outbox database", {
                    cause: request.error,
                }),
            );
        };
        request.onupgradeneeded = () => {
            const database = request.result;
            if (!database.objectStoreNames.contains(STORE_NAME)) {
                database.createObjectStore(STORE_NAME, { keyPath: "id" });
            }
        };
        request.onsuccess = () => {
            resolve(request.result);
        };
    });

    return dbPromise;
}

function runStoreRequest<T>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
    return openDatabase().then(
        (database) =>
            new Promise<T>((resolve, reject) => {
                const transaction = database.transaction(STORE_NAME, mode);
                const store = transaction.objectStore(STORE_NAME);
                const request = work(store);
                request.onerror = () => {
                    reject(request.error ?? new Error("Outbox request failed"));
                };
                request.onsuccess = () => {
                    resolve(request.result);
                };
            }),
    );
}

/**
 * Run write requests and resolve only when the transaction has committed.
 * Quota failures often surface at commit time, after every request already
 * reported success.
 */
async function commitWrite(work: (store: IDBObjectStore) => void): Promise<void> {
    const database = await openDatabase();
    await new Promise<void>((resolve, reject) => {
        try {
            const transaction = database.transaction(STORE_NAME, "readwrite");
            // A failing request bubbles an `error` event before the transaction
            // aborts, and `transaction.error` is only set at abort time. Keep
            // the request's error and settle on `abort` so a QuotaExceededError
            // is never replaced by a generic failure.
            let requestError: unknown;
            transaction.oncomplete = () => resolve();
            transaction.onerror = (event) => {
                requestError = (event.target as IDBRequest | null)?.error;
            };
            transaction.onabort = () => {
                reject(
                    transaction.error ??
                        requestError ??
                        new Error("Outbox write aborted"),
                );
            };
            work(transaction.objectStore(STORE_NAME));
        } catch (error) {
            reject(error);
        }
    });
}

export async function putOutboxRecord(record: OutboxRecord): Promise<void> {
    await commitWrite((store) => {
        store.put(record);
    });
}

export async function listOutboxRecords(): Promise<OutboxRecord[]> {
    const records = await runStoreRequest<OutboxRecord[]>(
        "readonly",
        (store) => store.getAll(),
    );
    return records ?? [];
}

export async function deleteOutboxRecords(ids: string[]): Promise<void> {
    if (ids.length === 0) {
        return;
    }

    await commitWrite((store) => {
        for (const id of ids) {
            store.delete(id);
        }
    });
}

export function resetOutboxConnectionForTests(): void {
    dbPromise = undefined;
}

export async function clearOutboxForTests(): Promise<void> {
    const records = await listOutboxRecords().catch(() => [] as OutboxRecord[]);
    await deleteOutboxRecords(records.map((record) => record.id));
}
