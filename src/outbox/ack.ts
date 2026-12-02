export interface AcceptanceBody {
    status?: unknown;
    acceptedIds?: unknown;
}

/**
 * Extract envelope ids that the versioned collector durably accepted.
 * Legacy success bodies and malformed acknowledgements yield an empty list.
 */
export function acceptedIdsFromResponse(
    status: number,
    body: unknown,
): string[] {
    if (status !== 202) {
        return [];
    }

    if (!body || typeof body !== "object") {
        return [];
    }

    const acceptance = body as AcceptanceBody;
    if (acceptance.status !== "accepted") {
        return [];
    }

    if (!Array.isArray(acceptance.acceptedIds)) {
        return [];
    }

    return acceptance.acceptedIds.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
    );
}
