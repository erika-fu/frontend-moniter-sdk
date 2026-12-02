/**
 * Optional Background Sync retry trigger.
 *
 * Foreground delivery is complete without it. When an application opts in and
 * already owns a registered Service Worker, a pending Outbox may additionally
 * ask the browser for a future `sync` event, at which the application's
 * Service Worker (see `serviceWorker.ts`) retries the same records. The
 * registration is availability only: it is never a delivery guarantee, and
 * only a collector acknowledgement deletes a record.
 */

/** Background Sync tag the SDK registers and its Service Worker handler owns. */
export const BACKGROUND_SYNC_TAG = "frontend-moniter-sdk-outbox";

/**
 * - `disabled`: not enabled by the application (the default).
 * - `idle`: enabled, no registration attempted yet.
 * - `unsupported`: no Service Worker API, or the registration has no
 *   Background Sync.
 * - `no-registration`: the application has not registered a Service Worker.
 * - `registered`: the latest request for a retry opportunity was accepted.
 * - `failed`: the browser refused the latest request (for example denied).
 */
export type BackgroundTriggerState =
    | "disabled"
    | "idle"
    | "unsupported"
    | "no-registration"
    | "registered"
    | "failed";

/**
 * Availability of the optional trigger. Deliberately separate from delivery
 * health counters such as `lastAckLatencyMs`, which only collector
 * acknowledgements move.
 */
export interface BackgroundTriggerHealth {
    state: BackgroundTriggerState;
    /** Accepted registration requests. */
    registrations: number;
    /** Refused registration requests. */
    failures: number;
    lastRegisteredAt: number | undefined;
    /** Error name of the latest refusal. */
    lastFailure: string | undefined;
}

interface SyncRegistrationLike {
    sync?: { register?: (tag: string) => Promise<void> } | undefined;
}

interface ServiceWorkerContainerLike {
    getRegistration?: () => Promise<SyncRegistrationLike | undefined>;
}

let enabled = false;
let trigger: BackgroundTriggerHealth = initialTrigger();
let inFlight: Promise<BackgroundTriggerState> | undefined;

function initialTrigger(): BackgroundTriggerHealth {
    return {
        state: enabled ? "idle" : "disabled",
        registrations: 0,
        failures: 0,
        lastRegisteredAt: undefined,
        lastFailure: undefined,
    };
}

/** Enable or disable the trigger. Missing values leave it unchanged. */
export function setBackgroundSyncEnabled(value: boolean): void {
    if (enabled === value) {
        return;
    }
    enabled = value;
    trigger.state = value ? "idle" : "disabled";
}

export function isBackgroundSyncEnabled(): boolean {
    return enabled;
}

export function getBackgroundTriggerHealth(): BackgroundTriggerHealth {
    return { ...trigger };
}

async function register(): Promise<BackgroundTriggerState> {
    const container =
        typeof navigator === "undefined"
            ? undefined
            : (navigator as { serviceWorker?: ServiceWorkerContainerLike })
                  .serviceWorker;
    if (!container || typeof container.getRegistration !== "function") {
        trigger.state = "unsupported";
        return trigger.state;
    }

    try {
        // `getRegistration` resolves immediately; `serviceWorker.ready` would
        // wait forever in an application that never registers a worker.
        const registration = await container.getRegistration();
        if (!registration) {
            trigger.state = "no-registration";
            return trigger.state;
        }
        const sync = registration.sync;
        if (!sync || typeof sync.register !== "function") {
            trigger.state = "unsupported";
            return trigger.state;
        }
        await sync.register(BACKGROUND_SYNC_TAG);
        trigger.state = "registered";
        trigger.registrations += 1;
        trigger.lastRegisteredAt = Date.now();
        trigger.lastFailure = undefined;
    } catch (error) {
        trigger.state = "failed";
        trigger.failures += 1;
        trigger.lastFailure =
            (error as { name?: unknown } | null)?.name?.toString() ?? "Error";
    }
    return trigger.state;
}

/**
 * Ask the browser for one more opportunity to retry pending records. Never
 * throws and never affects foreground delivery; concurrent requests share one
 * registration attempt.
 */
export function requestBackgroundRetry(): Promise<BackgroundTriggerState> {
    if (!enabled) {
        return Promise.resolve("disabled");
    }
    inFlight ??= register().finally(() => {
        inFlight = undefined;
    });
    return inFlight;
}

/** Forget counters (not the enabled flag), e.g. between tests. */
export function resetBackgroundTriggerForTests(): void {
    trigger = initialTrigger();
    inFlight = undefined;
}

/** Disable the trigger and forget its counters. */
export function resetBackgroundSyncOptions(): void {
    enabled = false;
    resetBackgroundTriggerForTests();
}
