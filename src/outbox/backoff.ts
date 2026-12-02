/** First retry waits roughly this long before jitter. */
export const BACKOFF_BASE_MS = 1_000;
/** Client-chosen backoff never exceeds this ceiling. */
export const BACKOFF_MAX_MS = 5 * 60_000;
/** Server `Retry-After` guidance is honoured up to this ceiling. */
export const RETRY_AFTER_MAX_MS = 60 * 60_000;
/** Guards against tight retry loops when a server answers `Retry-After: 0`. */
export const MIN_RETRY_DELAY_MS = 1_000;

/**
 * Bounded exponential backoff with "equal jitter": the delay for attempt `n`
 * (1-based) is uniform in [ceiling / 2, ceiling] where
 * ceiling = min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2^(n - 1)).
 */
export function backoffDelayMs(
    attempt: number,
    random: () => number = Math.random,
): number {
    const exponent = Math.min(Math.max(attempt, 1) - 1, 30);
    const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent);
    const jitter = Math.min(Math.max(random(), 0), 1);
    return Math.round(ceiling / 2 + (ceiling / 2) * jitter);
}

/**
 * Parse `Retry-After` (delta-seconds or HTTP-date) into a delay in ms.
 * Missing or invalid values yield `undefined` so the caller uses backoff.
 */
export function parseRetryAfterMs(
    value: string | null | undefined,
    now: number,
): number | undefined {
    if (!value) {
        return undefined;
    }
    const trimmed = value.trim();
    let delay: number;
    if (/^\d+$/.test(trimmed)) {
        delay = Number(trimmed) * 1000;
    } else {
        const date = Date.parse(trimmed);
        if (Number.isNaN(date)) {
            return undefined;
        }
        delay = date - now;
    }
    return Math.min(Math.max(delay, MIN_RETRY_DELAY_MS), RETRY_AFTER_MAX_MS);
}
