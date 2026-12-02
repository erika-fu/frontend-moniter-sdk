import { BACKGROUND_SYNC_TAG } from "./backgroundSync.js";
import { deliverPendingOutbox } from "./deliver.js";
import { pendingSnapshot } from "./queue.js";

/** The part of a Background Sync `SyncEvent` the handler uses. */
export interface OutboxSyncEventLike {
    tag: string;
    /** The browser will not retry this sync again if it fails. */
    lastChance?: boolean | undefined;
    waitUntil(promise: Promise<unknown>): void;
}

export interface OutboxSyncOptions {
    /** Report endpoint, the same `url` the page passes to `init()`. */
    url: string;
    fetchImpl?: typeof fetch | undefined;
}

/** Minimal slice of `ServiceWorkerGlobalScope` used to install the handler. */
export interface OutboxSyncScope {
    addEventListener(
        type: "sync",
        listener: (event: OutboxSyncEventLike) => void,
    ): void;
}

/**
 * Retry every pending Outbox record from the Service Worker. Records are the
 * same stored envelopes the page sends, with the same stable ids, and are
 * deleted only when the collector returns a valid acknowledgement naming
 * them. Client backoff is skipped (a sync fires when connectivity returns);
 * service `Retry-After` guidance is still honoured.
 */
async function retryPendingFromWorker(options: OutboxSyncOptions, lastChance: boolean) {
    await deliverPendingOutbox(options.url, {
        ignoreBackoff: true,
        fetchImpl: options.fetchImpl,
    });
    // Anything left is still unacknowledged: failing this sync asks the browser
    // for another one. On the last chance the foreground retries instead.
    if (!lastChance && pendingSnapshot().length > 0) {
        throw new Error("Outbox records remain unacknowledged");
    }
}

/**
 * Handle a Background Sync event in the application's Service Worker.
 * Returns `false` (and does nothing) for sync tags the SDK does not own.
 * Delayed, repeated, or concurrent executions are safe: delivery is
 * idempotent by envelope id and only acknowledged records are deleted.
 */
export function handleOutboxSync(
    event: OutboxSyncEventLike,
    options: OutboxSyncOptions,
): boolean {
    if (event.tag !== BACKGROUND_SYNC_TAG) {
        return false;
    }
    event.waitUntil(retryPendingFromWorker(options, event.lastChance === true));
    return true;
}

/**
 * Install the `sync` listener in a Service Worker script:
 *
 * ```ts
 * installOutboxSyncHandler(self, { url: "/api/v1/reportData" });
 * ```
 */
export function installOutboxSyncHandler(
    scope: OutboxSyncScope,
    options: OutboxSyncOptions,
): void {
    scope.addEventListener("sync", (event) => {
        handleOutboxSync(event, options);
    });
}
