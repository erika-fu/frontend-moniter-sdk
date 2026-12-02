import { acceptedIdsFromResponse } from "./ack.js";
import {
    deleteOutboxRecords,
    listOutboxRecords,
    type OutboxRecord,
} from "./store.js";

export type DeliveryOutcome =
    | { kind: "acknowledged"; acceptedIds: string[] }
    | { kind: "retained"; reason: string };

/** Foreground request deadline; the record is retained when it elapses. */
export const FOREGROUND_REQUEST_TIMEOUT_MS = 10_000;

async function readResponseBody(response: Response): Promise<unknown> {
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
        try {
            return await response.json();
        } catch {
            return undefined;
        }
    }

    try {
        return await response.text();
    } catch {
        return undefined;
    }
}

/**
 * POST one stored envelope and delete it only when named in acceptedIds.
 */
export async function deliverOutboxRecord(
    record: OutboxRecord,
    url: string,
    fetchImpl: typeof fetch = fetch,
): Promise<DeliveryOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(
        () => controller.abort(),
        FOREGROUND_REQUEST_TIMEOUT_MS,
    );

    let response: Response;
    let body: unknown;
    try {
        response = await fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: record.encodedBody,
            signal: controller.signal,
        });
        body = await readResponseBody(response);
    } catch (error) {
        return {
            kind: "retained",
            reason: error instanceof Error ? error.message : "network_error",
        };
    } finally {
        clearTimeout(timer);
    }

    const acceptedIds = acceptedIdsFromResponse(response.status, body);
    const matched = acceptedIds.filter((id) => id === record.id);
    if (matched.length === 0) {
        return {
            kind: "retained",
            reason: `http_${response.status}`,
        };
    }

    await deleteOutboxRecords(matched);
    return { kind: "acknowledged", acceptedIds: matched };
}

/**
 * Attempt foreground delivery of every pending Outbox record.
 */
export async function deliverPendingOutbox(
    url: string,
    fetchImpl: typeof fetch = fetch,
): Promise<DeliveryOutcome[]> {
    const records = await listOutboxRecords();
    const outcomes: DeliveryOutcome[] = [];
    for (const record of records) {
        outcomes.push(await deliverOutboxRecord(record, url, fetchImpl));
    }
    return outcomes;
}
