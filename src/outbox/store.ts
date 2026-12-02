export interface OutboxRejection {
    /** HTTP status of the permanent rejection (0 when not HTTP related). */
    status: number;
    reason: string;
    at: number;
}

export interface OutboxRecord {
    id: string;
    /** Immutable encoded envelope; resent byte-for-byte on every attempt. */
    encodedBody: string;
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
            reject(new Error("IndexedDB is unavailable"));
            return;
        }

        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onerror = () => {
            reject(request.error ?? new Error("Failed to open outbox database"));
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

export async function putOutboxRecord(record: OutboxRecord): Promise<void> {
    await runStoreRequest("readwrite", (store) => store.put(record));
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

    const database = await openDatabase();
    await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(STORE_NAME, "readwrite");
        const store = transaction.objectStore(STORE_NAME);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => {
            reject(transaction.error ?? new Error("Outbox delete failed"));
        };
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
