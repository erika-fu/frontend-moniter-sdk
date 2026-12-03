import config, {
    setConfig,
    type ReportConfigOptions,
} from "./config.js";
import { addCache, clearCache, getCache } from "./cache.js";
import {
    deliverPendingOutbox,
    handoffPendingForLifecycle,
    resetLifecycleHandoffForTests,
} from "./outbox/deliver.js";
import { requestBackgroundRetry } from "./outbox/backgroundSync.js";
import { resetDeliveryHealthForTests } from "./outbox/health.js";
import {
    enqueueRecord,
    getDeliveryHealth,
    hydrateOutbox,
    pendingSnapshot,
    resetOutboxQueueForTests,
} from "./outbox/queue.js";
import {
    requestStoragePersistence,
    resetStoragePersistenceForTests,
} from "./outbox/persistence.js";
import {
    freezeEnvelope,
    type OutboxCategory,
    type OutboxRecord,
} from "./outbox/store.js";

export { getDeliveryHealth };
export type {
    DeliveryHealth,
    DeliveryState,
    StoragePersistence,
} from "./outbox/health.js";
export type {
    CategoryBudget,
    CategoryCapacity,
    CategoryState,
    CategoryWarning,
    OutboxCapacityOptions,
} from "./outbox/capacity.js";
export type { OutboxCategory } from "./outbox/store.js";

export {
    getReportConfig,
    resetReportConfig,
    setConfig,
    type ReportConfig,
    type ReportConfigOptions,
} from "./config.js";

export interface ReportEnvelope<T = unknown> {
    protocolVersion: 1;
    id: string;
    projectName: string;
    appId: string;
    sessionId: string;
    timestamp: number;
    release: string;
    userId: string;
    user: {
        id: string;
    };
    environment: {
        url: string;
        userAgent: string;
        language: string;
    };
    /** Present on Replay uploads: which chunk of which replay this envelope is. */
    replayChunk?: ReplayChunkMeta;
    data: T;
}

export interface ReplayChunkMeta {
    replayId: string;
    sessionId?: string;
    /** 0-based position of this chunk within its replay. */
    index: number;
}

interface EnvelopeOverrides {
    id?: string;
    replayChunk?: ReplayChunkMeta;
}

type ReportCallback<T> = (data: T) => void;

let lifecycleWindow: Window | undefined;
const reportListeners = new Set<(data: unknown) => void>();
let sessionId = "";

// SDK 安装前保存原始 XHR 方法，避免监控 XHR 包装器再次捕获上报请求。
const originalOpen =
    typeof XMLHttpRequest === "undefined"
        ? undefined
        : XMLHttpRequest.prototype.open;
const originalSend =
    typeof XMLHttpRequest === "undefined"
        ? undefined
        : XMLHttpRequest.prototype.send;

/**
 * 为每个上报载荷生成便于服务端去重和追踪的标识。
 */
function generateUniqueId(): string {
    return `id-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function getSessionId(): string {
    if (sessionId) {
        return sessionId;
    }

    const randomUuid = globalThis.crypto?.randomUUID;
    sessionId =
        typeof randomUuid === "function"
            ? randomUuid.call(globalThis.crypto)
            : generateUniqueId();
    return sessionId;
}

/**
 * 将采集数据包装为统一的上报载荷。
 */
function createEnvelope<T>(
    data: T,
    overrides: EnvelopeOverrides = {},
): ReportEnvelope<T> {
    const browserWindow =
        typeof window === "undefined" ? undefined : window;
    const browserNavigator =
        typeof navigator === "undefined" ? undefined : navigator;

    return {
        protocolVersion: 1,
        id: overrides.id ?? generateUniqueId(),
        projectName: config.projectName,
        appId: config.appId,
        sessionId: getSessionId(),
        timestamp: Date.now(),
        release: config.release,
        userId: config.userId,
        user: {
            id: config.userId,
        },
        environment: {
            url: browserWindow?.location?.href ?? "",
            userAgent: browserNavigator?.userAgent ?? "",
            language: browserNavigator?.language ?? "",
        },
        ...(overrides.replayChunk ? { replayChunk: overrides.replayChunk } : {}),
        data,
    };
}

/**
 * 隔离传输回调异常，避免监控逻辑影响页面业务。
 */
function invokeSafely(callback: () => void): void {
    try {
        callback();
    } catch {
        // 上报传输失败不能影响页面业务。
    }
}

/**
 * 订阅 SDK 采集到的数据。该订阅仅用于业务侧观察，不影响网络上报。
 */
export function subscribeReports<T>(
    listener: ReportCallback<T>,
): () => void {
    const reportListener = (data: unknown) => {
        listener(data as T);
    };
    reportListeners.add(reportListener);

    return () => {
        reportListeners.delete(reportListener);
    };
}

/**
 * 通知本地订阅者，并隔离订阅者异常。
 */
export function notifyReportListeners(data: unknown): void {
    for (const listener of reportListeners) {
        invokeSafely(() => listener(data));
    }
}

/**
 * 将采集数据统一送入网络上报、本地订阅和单次采集回调。
 */
export function dispatchReport<T>(
    data: T,
    onReport?: ReportCallback<T>,
): void {
    invokeSafely(() => lazyReportBatch(data));
    notifyReportListeners(data);
    if (onReport) {
        invokeSafely(() => onReport(data));
    }
}

/** Serialized item bytes after which an open Replay chunk is sealed. */
const MAX_REPORT_BATCH_BYTES = 512 * 1024;
/** How long unsealed Replay events may wait before their chunk is sealed. */
const REPLAY_CHUNK_FLUSH_MS = 1000;

function serializedBytes(value: unknown): number {
    const serialized = JSON.stringify(value);
    if (typeof TextEncoder !== "undefined") {
        return new TextEncoder().encode(serialized).byteLength;
    }
    return serialized.length;
}

/**
 * Best-effort flush of the shared queue for Image mode, which cannot read an
 * acknowledgement. Clears staging only when the browser accepts the handoff.
 */
function flushQueueBestEffort(): boolean {
    const batch = getCache();
    if (batch.length === 0) {
        return false;
    }

    if (!report(batch)) {
        return false;
    }
    clearCache();
    return true;
}

/** The part of a Replay report item the chunker needs. */
export interface ReplayChunkItem {
    replayId: string;
    sessionId?: string | undefined;
}

export interface ReplayBatchOptions {
    /**
     * Seal the open chunk for the item's replay now (default). `false` leaves
     * the items in an open chunk that is sealed by size, after a short delay,
     * by {@link sealReplayChunks}, or when the page hides.
     */
    seal?: boolean | undefined;
}

export interface SealReplayOptions {
    /** Only seal this replay; default is every open replay. */
    replayId?: string | undefined;
    /** Start foreground delivery after sealing (default true). */
    deliver?: boolean | undefined;
}

interface ReplayStage {
    sessionId: string | undefined;
    items: ReplayChunkItem[];
    bytes: number;
    timer: ReturnType<typeof setTimeout> | undefined;
}

const replayStages = new Map<string, ReplayStage>();
/**
 * Next chunk number per replay. Entries are kept after a replay ends so a late
 * event can never restart numbering and reuse an acknowledged chunk id; the
 * oldest entries are pruned to bound memory.
 */
const replayNextChunkIndex = new Map<string, number>();
const MAX_TRACKED_REPLAYS = 500;

function replayChunkId(replayId: string, index: number): string {
    return `replay-chunk-${replayId}-${index}`;
}

/**
 * Freeze the open chunk of one replay into an immutable Outbox record with a
 * stable id. Registration in the Outbox mirror is synchronous; persistence
 * follows. Returns whether a record was created.
 */
function sealReplayStage(replayId: string): boolean {
    const stage = replayStages.get(replayId);
    if (!stage) {
        return false;
    }
    replayStages.delete(replayId);
    if (stage.timer !== undefined) {
        clearTimeout(stage.timer);
    }
    if (stage.items.length === 0) {
        return false;
    }

    // The index is consumed even if encoding fails below: that chunk's data is
    // lost, and the gap lets the collector report the replay as incomplete.
    const index = replayNextChunkIndex.get(replayId) ?? 0;
    replayNextChunkIndex.delete(replayId);
    replayNextChunkIndex.set(replayId, index + 1);
    if (replayNextChunkIndex.size > MAX_TRACKED_REPLAYS) {
        const oldest = replayNextChunkIndex.keys().next().value;
        if (oldest !== undefined) {
            replayNextChunkIndex.delete(oldest);
        }
    }
    try {
        const envelope = createEnvelope(stage.items, {
            id: replayChunkId(replayId, index),
            replayChunk: {
                replayId,
                ...(stage.sessionId ? { sessionId: stage.sessionId } : {}),
                index,
            },
        });
        const record: OutboxRecord = {
            id: envelope.id,
            envelope: freezeEnvelope(envelope),
            createdAt: nextCreatedAt(),
            kind: "replay-chunk",
            category: "replay",
        };
        void enqueueRecord(record);
        return true;
    } catch {
        // A chunk that cannot be serialized can never be delivered.
        return false;
    }
}

function armReplayStageTimer(replayId: string, stage: ReplayStage): void {
    if (stage.timer !== undefined) {
        return;
    }
    const timer = setTimeout(() => {
        stage.timer = undefined;
        sealReplayChunks({ replayId });
    }, REPLAY_CHUNK_FLUSH_MS);
    (timer as { unref?: () => void }).unref?.();
    stage.timer = timer;
}

/**
 * Seal open Replay chunks into the persistent Outbox and, unless
 * `deliver: false`, start foreground delivery.
 */
export function sealReplayChunks(options: SealReplayOptions = {}): void {
    const replayIds = options.replayId !== undefined
        ? [options.replayId]
        : [...replayStages.keys()];
    let sealed = false;
    for (const replayId of replayIds) {
        sealed = sealReplayStage(replayId) || sealed;
    }
    if (sealed && options.deliver !== false) {
        resumeDelivery();
    }
}

function stageReplayItems(data: ReplayChunkItem[], seal: boolean): void {
    // Replay is large and unacknowledgeable over Image mode, so it is only
    // uploaded as acknowledged chunks over foreground HTTP.
    if (
        !config.url ||
        typeof window === "undefined" ||
        config.isImageUpload
    ) {
        return;
    }
    installLifecycleFlush();

    const touched = new Set<string>();
    let sealed = false;
    for (const item of data) {
        const replayId = item.replayId;
        if (typeof replayId !== "string" || replayId === "") {
            continue;
        }
        let stage = replayStages.get(replayId);
        const itemBytes = serializedBytes(item);
        if (
            stage &&
            stage.items.length > 0 &&
            stage.bytes + itemBytes > MAX_REPORT_BATCH_BYTES
        ) {
            sealed = sealReplayStage(replayId) || sealed;
            stage = undefined;
        }
        if (!stage) {
            stage = {
                sessionId: item.sessionId,
                items: [],
                bytes: 0,
                timer: undefined,
            };
            replayStages.set(replayId, stage);
        }
        stage.items.push(item);
        stage.bytes += itemBytes;
        touched.add(replayId);
    }

    for (const replayId of touched) {
        const stage = replayStages.get(replayId);
        if (!stage) {
            continue;
        }
        if (seal) {
            sealed = sealReplayStage(replayId) || sealed;
        } else {
            armReplayStageTimer(replayId, stage);
        }
    }
    if (sealed) {
        resumeDelivery();
    }
}

/**
 * Send a group of related Replay events as persistent, independently
 * acknowledged chunks. Chunks bypass ordinary `batchSize`, are numbered per
 * replay, and are delivered only by foreground HTTP — never Beacon/keepalive.
 * Each event still notifies subscribers and `onReport` regardless of delivery.
 */
export function dispatchReplayBatch<T extends ReplayChunkItem>(
    data: T[],
    onReport?: ReportCallback<T>,
    options: ReplayBatchOptions = {},
): void {
    if (data.length === 0) return;
    invokeSafely(() => stageReplayItems(data, options.seal !== false));
    for (const item of data) {
        notifyReportListeners(item);
        if (onReport) invokeSafely(() => onReport(item));
    }
}

/**
 * 优先在浏览器空闲阶段执行传输，不支持时退化为异步任务。
 */
function schedule(callback: () => void): void {
    if (typeof window === "undefined") {
        return;
    }

    if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(
            () => invokeSafely(callback),
            { timeout: 3000 },
        );
        return;
    }
    setTimeout(() => invokeSafely(callback), 0);
}

/**
 * 判断当前运行环境是否支持 Beacon 传输。
 */
export function isSupportSendBeacon(): boolean {
    return (
        typeof navigator !== "undefined" &&
        typeof navigator.sendBeacon === "function"
    );
}

/**
 * 通过图片查询参数发送已经序列化的上报载荷。
 */
export function imgRequest(data: string): boolean {
    if (typeof Image === "undefined") {
        return false;
    }

    const image = new Image();
    const separator = config.url.includes("?") ? "&" : "?";
    image.src = `${config.url}${separator}data=${encodeURIComponent(data)}`;
    return true;
}

/**
 * 通过 sendBeacon 同步提交上报载荷，并返回浏览器是否接受了数据。
 */
export function beaconRequest(data: string): boolean {
    if (!isSupportSendBeacon()) {
        return false;
    }

    try {
        return navigator.sendBeacon(config.url, data);
    } catch {
        return false;
    }
}

/**
 * 使用监控安装前保存的 XHR 方法发送载荷，避免采集上报请求自身。
 */
export function xhrRequest(data: string): boolean {
    if (
        typeof XMLHttpRequest === "undefined" ||
        !originalOpen ||
        !originalSend
    ) {
        return false;
    }

    schedule(() => {
        const xhr = new XMLHttpRequest();
        const open = originalOpen as (
            this: XMLHttpRequest,
            method: string,
            url: string,
        ) => void;
        open.call(xhr, "POST", config.url);
        xhr.setRequestHeader("Content-Type", "application/json");
        originalSend.call(xhr, data);
    });
    return true;
}

/**
 * 立即安排一次数据上报。返回 false 表示当前没有可用的上报配置或传输方式。
 */
export function report<T>(data: T): boolean {
    if (!config.url || typeof window === "undefined") {
        return false;
    }

    let reportData: string;
    try {
        reportData = JSON.stringify(createEnvelope(data));
    } catch {
        return false;
    }
    if (config.isImageUpload) {
        return imgRequest(reportData);
    }
    if (isSupportSendBeacon() && beaconRequest(reportData)) {
        return true;
    }
    if (typeof XMLHttpRequest !== "undefined" && originalOpen && originalSend) {
        return xhrRequest(reportData);
    }
    return false;
}

let flushInFlight: Promise<boolean> | undefined;
let rerunRequested = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

export interface FlushOptions {
    /**
     * Skip client-chosen backoff, e.g. when the browser reports it is online
     * again. Service `Retry-After` guidance is still honoured.
     */
    ignoreBackoff?: boolean | undefined;
}

let lastCreatedAt = 0;

/**
 * Strictly increasing record timestamp. Records created in the same
 * millisecond would otherwise tie and be delivered in the order of their
 * random ids instead of the order they were sealed.
 */
function nextCreatedAt(): number {
    lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
    return lastCreatedAt;
}

function isErrorReport(item: unknown): boolean {
    return (item as { type?: unknown } | null)?.type === "error";
}

function createBatchRecord(
    items: unknown[],
    category: OutboxCategory,
): OutboxRecord | undefined {
    if (items.length === 0) {
        return undefined;
    }
    try {
        const envelope = createEnvelope(items);
        return {
            id: envelope.id,
            envelope: freezeEnvelope(envelope),
            createdAt: nextCreatedAt(),
            category,
        };
    } catch {
        // A batch that cannot be serialized can never be delivered.
        return undefined;
    }
}

/**
 * Snapshot staged reports into immutable envelope records and clear staging
 * synchronously, so concurrent reports are neither wiped nor merged. Error
 * reports are enveloped apart from other reports, so the reserved error
 * Outbox budget never carries (or is consumed by) behavior and performance
 * data. A batch without errors still becomes exactly one envelope.
 */
function stageBatchRecords(): OutboxRecord[] {
    const batch = getCache();
    clearCache();
    if (batch.length === 0) {
        return [];
    }

    const errors = batch.filter(isErrorReport);
    const others = batch.filter((item) => !isErrorReport(item));
    return [
        createBatchRecord(others, "normal"),
        createBatchRecord(errors, "error"),
    ].filter((record): record is OutboxRecord => record !== undefined);
}

async function persistAndDeliverStagedBatch(
    options: FlushOptions,
): Promise<boolean> {
    if (!config.url || typeof window === "undefined") {
        return false;
    }

    // Image mode cannot read an acknowledgement, so it stays on the legacy
    // best-effort transport instead of claiming durable delivery.
    if (config.isImageUpload) {
        return flushQueueBestEffort();
    }

    const records = stageBatchRecords();
    for (const record of records) {
        // A full budget refuses the write and is counted in delivery health;
        // a storage failure falls back to bounded memory and degrades health.
        await enqueueRecord(record);
    }

    const outcomes = await deliverPendingOutbox(config.url, {
        ignoreBackoff: options.ignoreBackoff === true,
    });
    return records.length > 0 || outcomes.length > 0;
}

/**
 * Arm one timer for the earliest scheduled retry so pending records resume
 * when their backoff or server-guided delay expires.
 */
function rescheduleRetryTimer(): void {
    if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
    }
    if (!config.url || config.isImageUpload) {
        return;
    }

    let earliest: number | undefined;
    for (const record of pendingSnapshot()) {
        if (record.nextAttemptAt === undefined) {
            continue;
        }
        const dueAt = Math.max(
            record.nextAttemptAt,
            record.serverHoldUntil ?? 0,
        );
        earliest = earliest === undefined ? dueAt : Math.min(earliest, dueAt);
    }
    if (earliest === undefined) {
        return;
    }

    const timer = setTimeout(
        () => {
            retryTimer = undefined;
            flushReportQueueAsync().catch(() => undefined);
        },
        Math.max(0, earliest - Date.now()),
    );
    // Never keep a Node-based host alive just for a retry timer.
    (timer as { unref?: () => void }).unref?.();
    retryTimer = timer;
}

/**
 * Arm the foreground retry timer and, when the application opted in, ask the
 * browser for one extra background retry opportunity. Both are triggers only:
 * the background one never replaces foreground delivery.
 */
function armRetryTriggers(): void {
    rescheduleRetryTimer();
    if (
        config.url &&
        !config.isImageUpload &&
        pendingSnapshot().length > 0
    ) {
        void requestBackgroundRetry();
    }
}

/**
 * Persist the staged batch as one immutable Outbox envelope, then attempt
 * delivery of every record whose retry time has arrived. Records are deleted
 * only when the collector acknowledges their id; failures schedule a retry.
 */
export async function flushReportQueueAsync(
    options: FlushOptions = {},
): Promise<boolean> {
    if (flushInFlight) {
        if (options.ignoreBackoff) {
            // A running pass may already have skipped records still in backoff.
            return flushInFlight.then(() => flushReportQueueAsync(options));
        }
        // A record sealed while a pass is running was not seen by that pass.
        rerunRequested = true;
        return flushInFlight;
    }

    flushInFlight = (async () => {
        let flushed = false;
        try {
            while (true) {
                rerunRequested = false;
                const result = await persistAndDeliverStagedBatch(options);
                flushed = result || flushed;
                // Image mode is a single best-effort attempt per flush.
                if (
                    config.isImageUpload ||
                    (getCache().length === 0 && !rerunRequested)
                ) {
                    return flushed;
                }
            }
        } catch {
            return flushed;
        } finally {
            flushInFlight = undefined;
            armRetryTriggers();
        }
    })();

    return flushInFlight;
}

function flushQueue(): boolean {
    if (!config.url || typeof window === "undefined") {
        return false;
    }

    const batch = getCache();
    // Kick durable persist + fetch delivery (also drains pending Outbox).
    // Boolean means staging had data to flush, not collector acknowledgement.
    void flushReportQueueAsync();
    return batch.length > 0;
}

/**
 * Page is hiding or terminating: persist whatever is staged, then make a
 * small synchronous best-effort handoff within the lifecycle size budget.
 * Handoff never deletes a record; only a service acknowledgement does.
 */
function flushForLifecycle(): void {
    if (!config.url || typeof window === "undefined") {
        return;
    }
    if (config.isImageUpload) {
        flushQueueBestEffort();
        return;
    }

    // Persist open Replay chunks, but never hand them to Beacon/keepalive.
    sealReplayChunks({ deliver: false });
    for (const record of stageBatchRecords()) {
        // Registers in the synchronous mirror before the IndexedDB write.
        void enqueueRecord(record);
    }
    handoffPendingForLifecycle(config.url);
    armRetryTriggers();
}

function resumeDelivery(options: FlushOptions = {}): void {
    if (!config.url || typeof window === "undefined") {
        return;
    }
    flushReportQueueAsync(options).catch(() => undefined);
}

function installLifecycleFlush(): void {
    if (config.url && !config.isImageUpload) {
        // Read persisted records early so capacity is known, and the first
        // write does not wait on storage (e.g. during a pagehide handoff).
        void hydrateOutbox();
    }
    if (
        typeof window === "undefined" ||
        typeof window.addEventListener !== "function" ||
        lifecycleWindow === window
    ) {
        return;
    }

    // 每个 Window 只注册一次，避免重复初始化 SDK 时重复发送同一批数据。
    lifecycleWindow = window;
    window.addEventListener("pagehide", flushForLifecycle);
    // Connectivity returned: the previous failure says nothing about now.
    window.addEventListener("online", () => resumeDelivery({ ignoreBackoff: true }));
    // Restored from the back/forward cache: the document is active again.
    window.addEventListener("pageshow", () => resumeDelivery());
    const documentTarget = window.document;
    if (documentTarget) {
        documentTarget.addEventListener("visibilitychange", () => {
            if (documentTarget.visibilityState === "hidden") {
                // 页面隐藏或卸载前，优先把未达到批量阈值的数据交给浏览器。
                flushForLifecycle();
            } else if (documentTarget.visibilityState === "visible") {
                resumeDelivery();
            }
        });
    }
}

/**
 * SDK startup: install lifecycle triggers and resume delivery of records left
 * pending by an earlier page load.
 */
export function startOutboxDelivery(): void {
    if (!config.url || typeof window === "undefined") {
        return;
    }
    installLifecycleFlush();
    if (!config.isImageUpload) {
        // Outcome is observable as `getDeliveryHealth().storagePersistence`.
        void requestStoragePersistence();
    }
    resumeDelivery();
}

/** Clear timers and in-memory Outbox/health state between tests. */
export function resetDeliveryRuntimeForTests(): void {
    if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
    }
    flushInFlight = undefined;
    rerunRequested = false;
    for (const stage of replayStages.values()) {
        if (stage.timer !== undefined) {
            clearTimeout(stage.timer);
        }
    }
    replayStages.clear();
    replayNextChunkIndex.clear();
    lifecycleWindow = undefined;
    resetOutboxQueueForTests();
    resetDeliveryHealthForTests();
    resetLifecycleHandoffForTests();
    resetStoragePersistenceForTests();
    lastCreatedAt = 0;
}

/**
 * 缓存监控数据，并在达到配置的批量大小时统一上报。
 */
export function lazyReportBatch(data: unknown): boolean {
    if (!config.url) {
        return false;
    }

    installLifecycleFlush();
    addCache(data);
    // batchSize 为 0 时按单条上报处理，避免数据永远留在缓存中。
    const batchSize = Math.max(1, config.batchSize);
    if (getCache().length < batchSize) {
        return false;
    }

    return flushQueue();
}

/**
 * 立即上报当前缓存中的数据，不足一个批次的数据也会被发送。
 * 返回 true 表示已启动耐久投递，不代表服务端确认。
 */
export function flushReportQueue(): boolean {
    return flushQueue();
}

/**
 * 清空尚未达到批量阈值的待上报数据。
 */
export function clearReportQueue(): void {
    clearCache();
}
