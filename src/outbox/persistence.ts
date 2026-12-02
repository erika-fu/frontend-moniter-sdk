import { recordStoragePersistence, type StoragePersistence } from "./health.js";

interface StorageManagerLike {
    persist?: () => Promise<boolean>;
    persisted?: () => Promise<boolean>;
}

/** The single request made for this page load; later calls share it. */
let request: Promise<StoragePersistence> | undefined;

async function askBrowser(): Promise<StoragePersistence> {
    const storage =
        typeof navigator === "undefined"
            ? undefined
            : (navigator as { storage?: StorageManagerLike }).storage;
    if (!storage || typeof storage.persist !== "function") {
        return "unsupported";
    }

    try {
        if (
            typeof storage.persisted === "function" &&
            (await storage.persisted())
        ) {
            return "granted";
        }
        return (await storage.persist()) ? "granted" : "denied";
    } catch {
        return "error";
    }
}

/**
 * Ask the browser to treat this origin's storage as persistent, so the Outbox
 * is not evicted under storage pressure. The outcome is recorded in delivery
 * health (`storagePersistence`): a refusal is a warning, never an exception,
 * and the Outbox keeps working on best-effort storage.
 *
 * Requested at most once per page load.
 */
export function requestStoragePersistence(): Promise<StoragePersistence> {
    request ??= askBrowser().then((result) => {
        recordStoragePersistence(result);
        return result;
    });
    return request;
}

export function resetStoragePersistenceForTests(): void {
    request = undefined;
}
