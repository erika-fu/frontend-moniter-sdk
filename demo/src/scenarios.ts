import {
    cancelNavigationAttempt,
    commitNavigationAttempt,
    getSoftNavigationSupport,
    isSoftNavigationSupported,
    markNavigationRedirect,
    markViewFirstContentfulPaint,
    observeKeyContentPaint,
    observeSoftNavigationViewPaint,
    observeViewFirstContentfulPaint,
    observeViewLargestContentfulPaint,
    resetKeyContentPaint,
    resetSoftNavigationViewPaint,
    resetViewFirstContentfulPaint,
    resetViewLargestContentfulPaint,
    startNavigationAttempt,
    stopObserveKeyContentPaint,
    stopObserveSoftNavigationViewPaint,
    stopObserveViewFirstContentfulPaint,
    stopObserveViewLargestContentfulPaint,
    type SoftNavigationSupportStatus,
} from "../../src/index.js";

export function requestWithFetch(success: boolean): void {
    const path = success
        ? window.location.pathname
        : `/sdk-demo-fetch-${Date.now()}.json`;
    void fetch(path).catch(() => undefined);
}

export function requestWithXHR(success: boolean): void {
    const xhr = new XMLHttpRequest();
    xhr.open(
        "GET",
        success
            ? window.location.pathname
            : `/sdk-demo-xhr-${Date.now()}.json`,
    );
    xhr.send();
}

export function throwJavaScriptError(): void {
    window.setTimeout(() => {
        throw new Error("demo: JavaScript runtime error");
    });
}

export function rejectPromise(): void {
    void Promise.reject(new Error("demo: unhandled Promise rejection"));
}

export function failResource(): void {
    const image = new Image();
    image.hidden = true;
    image.addEventListener("error", () => image.remove(), { once: true });
    document.body.append(image);
    image.src = `/sdk-demo-resource-${Date.now()}.png`;
}

export function switchRoute(route: string): void {
    window.location.hash = route;
}

/**
 * 用 History API 切换查询参数，触发 SDK 对 pushState 的自动 PV。
 */
export function pushHistoryRoute(route: string): void {
    const url = new URL(window.location.href);
    url.searchParams.set("route", route);
    window.history.pushState({ route }, "", url);
}

/**
 * 演示框架式 Navigation Attempt：先提交最终目的地，再更新可见 URL。
 *
 * 先 commit 再改 hash，避免自动 PV 抢先占用同一地址并丢掉 Page Name。
 * 生产接入通常关闭 `autoPageView`，只在路由成功钩子里 commit。
 */
export function commitManualNavigation(
    route: string,
    pageName: string,
    routePattern: string,
): void {
    const pageUrl = new URL(route, window.location.href).href;
    startNavigationAttempt();
    commitNavigationAttempt({
        pageName,
        routePattern,
        pageUrl,
    });
    window.location.hash = route;
}

/**
 * 演示取消的 Navigation Attempt：不产生 Page View。
 */
export function cancelManualNavigation(): void {
    startNavigationAttempt();
    cancelNavigationAttempt();
}

/**
 * 演示重定向链：中间目的地不上报，最终页保留原始 View Start 与 redirectCount。
 *
 * pageUrl 故意带上 `token`，提交后应被脱敏剥离。
 */
export function commitRedirectNavigation(): void {
    const pageUrl = new URL(
        "#/scenario/orders?token=secret&id=7",
        window.location.href,
    ).href;
    startNavigationAttempt();
    markNavigationRedirect();
    markNavigationRedirect();
    commitNavigationAttempt({
        pageName: "orders",
        routePattern: "/scenario/orders",
        pageUrl,
    });
    window.location.hash = "#/scenario/orders";
}

export interface SoftNavigationSupportSnapshot {
    supported: boolean;
    status: SoftNavigationSupportStatus;
}

/**
 * 探测并启动 Soft Navigation View Paint 观察（渐进增强）。
 * 不完整支持时安全降级；不宣称覆盖标准 Core Web Vitals。
 */
export function probeSoftNavigationViewPaintSupport(): SoftNavigationSupportSnapshot {
    resetSoftNavigationViewPaint();
    observeSoftNavigationViewPaint();
    const status = getSoftNavigationSupport();
    return {
        supported: isSoftNavigationSupported(),
        status,
    };
}

export function stopSoftNavigationViewPaintDemo(): void {
    stopObserveSoftNavigationViewPaint();
}

/**
 * Soft Navigation 优先场景：提交 Page View 并启用原生 soft-navigation 观察。
 * 在支持的浏览器中，VFCP/VLCP 会以 `soft-navigation` 作为 Measurement Source；
 * 否则可继续用 declared-content / application-mark 回退。
 */
export function runSoftNavigationViewPaintScenario(): SoftNavigationSupportSnapshot {
    const support = probeSoftNavigationViewPaintSupport();
    const pageUrl = new URL(
        `#/scenario/soft-navigation?t=${Date.now()}`,
        window.location.href,
    ).href;
    startNavigationAttempt();
    commitNavigationAttempt({
        pageName: "soft-navigation",
        routePattern: "/scenario/soft-navigation",
        pageUrl,
    });
    window.location.hash = "#/scenario/soft-navigation";
    return support;
}

export type SkeletonToContentPhase = "idle" | "skeleton" | "content";

export interface SkeletonToContentResult {
    root: HTMLElement;
    phase: SkeletonToContentPhase;
    dispose: () => void;
}

/**
 * 可复现的 skeleton → 真实内容场景，演示 View First Contentful Paint。
 *
 * 1. 提交 Page View（Navigation Attempt）
 * 2. 在声明内容区放入 skeleton（不应触发 VFCP）
 * 3. 延迟后替换为 `data-view-content`（declared-content）或调用 mark（application-mark）
 */
function mountPaintStage(
    root: HTMLElement,
    mount?: HTMLElement | null,
): void {
    (mount ?? document.body).append(root);
}

export function runSkeletonToContentScenario(
    mode: "declared-content" | "application-mark" = "declared-content",
    delayMs = 400,
    mount?: HTMLElement | null,
): SkeletonToContentResult {
    resetViewFirstContentfulPaint();

    const pageUrl = new URL(
        `#/scenario/delayed-content?t=${Date.now()}`,
        window.location.href,
    ).href;
    startNavigationAttempt();
    commitNavigationAttempt({
        pageName: "delayed-content",
        routePattern: "/scenario/delayed-content",
        pageUrl,
    });
    window.location.hash = "#/scenario/delayed-content";

    const root = document.createElement("section");
    root.className = "demo-paint-stage";
    root.setAttribute("data-view-fcp-root", "");
    root.setAttribute("aria-label", "delayed content scenario");
    mountPaintStage(root, mount);

    const heading = document.createElement("div");
    heading.className = "demo-paint-stage__header";
    const kicker = document.createElement("p");
    kicker.className = "demo-paint-stage__kicker";
    kicker.textContent = "VIEW FCP STAGE";
    const status = document.createElement("p");
    status.className = "demo-paint-stage__status";
    status.textContent = "正在展示 skeleton（不计为 VFCP）…";
    heading.append(kicker, status);
    root.append(heading);

    const region = document.createElement("div");
    region.className = "demo-paint-stage__region";
    root.append(region);

    const skeleton = document.createElement("div");
    skeleton.className = "demo-paint-block demo-paint-block--skeleton";
    skeleton.setAttribute("data-view-skeleton", "");
    skeleton.textContent = "Loading product…";
    region.append(skeleton);

    if (mode === "declared-content") {
        observeViewFirstContentfulPaint({ root: region });
    }

    let phase: SkeletonToContentPhase = "skeleton";
    const timer = window.setTimeout(() => {
        skeleton.remove();
        const content = document.createElement("article");
        content.className = "demo-paint-block demo-paint-block--content";
        content.textContent = "Product details ready";
        if (mode === "declared-content") {
            content.setAttribute("data-view-content", "");
        }
        region.append(content);
        status.textContent = "真实内容已插入。";
        phase = "content";
        if (mode === "application-mark") {
            markViewFirstContentfulPaint();
        }
    }, delayMs);

    return {
        root,
        get phase() {
            return phase;
        },
        dispose() {
            window.clearTimeout(timer);
            stopObserveViewFirstContentfulPaint();
            root.remove();
            phase = "idle";
        },
    };
}

export type ViewLargestContentfulPaintPhase = "small" | "replaced" | "idle";

export interface ViewLargestContentfulPaintScenario {
    root: HTMLElement;
    readonly phase: ViewLargestContentfulPaintPhase;
    dispose: () => void;
}

/**
 * 首屏区内先放一个小候选，同时展示更大的广告（默认排除）。
 * 延迟后插入更大的合格内容，替换本地候选；超时后只上报一次最终值。
 */
export function runViewLargestContentfulPaintScenario(options?: {
    replacementDelay?: number;
    timeout?: number;
    mount?: HTMLElement | null;
}): ViewLargestContentfulPaintScenario {
    resetViewLargestContentfulPaint();
    const replacementDelay = options?.replacementDelay ?? 700;
    const timeout = options?.timeout ?? 8_000;

    const pageUrl = new URL(
        `#/scenario/view-lcp?t=${Date.now()}`,
        window.location.href,
    ).href;
    startNavigationAttempt();
    commitNavigationAttempt({
        pageName: "view-lcp",
        routePattern: "/scenario/view-lcp",
        pageUrl,
    });
    window.location.hash = "#/scenario/view-lcp";

    const root = document.createElement("section");
    root.className = "demo-paint-stage";
    root.setAttribute("data-view-lcp-demo", "");
    root.setAttribute("aria-label", "view largest contentful paint scenario");
    mountPaintStage(root, options?.mount);

    const heading = document.createElement("div");
    heading.className = "demo-paint-stage__header";
    const kicker = document.createElement("p");
    kicker.className = "demo-paint-stage__kicker";
    kicker.textContent = "VIEW LCP STAGE";
    const status = document.createElement("p");
    status.className = "demo-paint-stage__status";
    status.setAttribute("data-view-lcp-status", "");
    status.textContent =
        "小候选已出现。更大的广告被排除，候选替换前不会上报。";
    heading.append(kicker, status);
    root.append(heading);

    const region = document.createElement("div");
    region.className = "demo-paint-stage__region demo-paint-stage__region--lcp";
    region.setAttribute("data-view-lcp-root", "");
    root.append(region);

    const candidates = document.createElement("div");
    candidates.className = "demo-paint-stage__candidates";
    region.append(candidates);

    const small = document.createElement("p");
    small.className = "demo-paint-block demo-paint-block--candidate";
    small.setAttribute("data-view-lcp-candidate", "small");
    small.style.width = "140px";
    small.style.height = "56px";
    small.textContent = "摘要";
    candidates.append(small);

    const advertising = document.createElement("aside");
    advertising.className = "demo-paint-stage__ad";
    advertising.setAttribute("data-view-advertising", "");
    const excluded = document.createElement("p");
    excluded.className = "demo-paint-block demo-paint-block--excluded";
    excluded.setAttribute("data-view-lcp-excluded", "");
    excluded.style.width = "320px";
    excluded.style.height = "180px";
    excluded.textContent = "更大的广告，默认不计入";
    advertising.append(excluded);
    region.append(advertising);

    observeViewLargestContentfulPaint({ root: region, timeout });

    let phase: ViewLargestContentfulPaintPhase = "small";
    const timer = window.setTimeout(() => {
        const large = document.createElement("p");
        large.className = "demo-paint-block demo-paint-block--candidate is-large";
        large.setAttribute("data-view-lcp-candidate", "large");
        large.style.width = "240px";
        large.style.height = "120px";
        large.textContent = "主内容已替换为更大的候选";
        candidates.append(large);
        phase = "replaced";
        status.textContent =
            "更大的合格内容已替换候选。广告仍然更大，但不会成为候选。";
    }, replacementDelay);

    return {
        root,
        get phase() {
            return phase;
        },
        dispose() {
            window.clearTimeout(timer);
            stopObserveViewLargestContentfulPaint();
            root.remove();
            phase = "idle";
        },
    };
}

export type KeyContentPaintPhase = "visual-only" | "key-ready" | "idle";

export interface KeyContentPaintScenario {
    root: HTMLElement;
    readonly phase: KeyContentPaintPhase;
    dispose: () => void;
}

/**
 * 先放一个更大的视觉区域，再延迟插入更小的任务关键内容。
 * Key Content Paint 只认 `data-key-content` 命名目标，不会把最大视觉块当成指标。
 */
export function runKeyContentPaintScenario(options?: {
    keyDelay?: number;
    keyContentName?: string;
    mount?: HTMLElement | null;
}): KeyContentPaintScenario {
    resetKeyContentPaint();
    const keyDelay = options?.keyDelay ?? 500;
    const keyContentName = options?.keyContentName ?? "product-price";

    const pageUrl = new URL(
        `#/scenario/key-content?t=${Date.now()}`,
        window.location.href,
    ).href;
    startNavigationAttempt();
    commitNavigationAttempt({
        pageName: "key-content",
        routePattern: "/scenario/key-content",
        pageUrl,
    });
    window.location.hash = "#/scenario/key-content";

    const root = document.createElement("section");
    root.className = "demo-paint-stage";
    root.setAttribute("data-key-content-demo", "");
    root.setAttribute("aria-label", "key content paint scenario");
    mountPaintStage(root, options?.mount);

    const heading = document.createElement("div");
    heading.className = "demo-paint-stage__header";
    const kicker = document.createElement("p");
    kicker.className = "demo-paint-stage__kicker";
    kicker.textContent = "KEY CONTENT STAGE";
    const status = document.createElement("p");
    status.className = "demo-paint-stage__status";
    status.setAttribute("data-key-content-status", "");
    status.textContent =
        "已展示更大的视觉区域。任务关键的价格尚未出现，因此还没有 Key Content Paint。";
    heading.append(kicker, status);
    root.append(heading);

    const region = document.createElement("div");
    region.className = "demo-paint-stage__region demo-paint-stage__region--key";
    region.setAttribute("data-key-content-root", "");
    root.append(region);

    const visual = document.createElement("div");
    visual.className = "demo-paint-block demo-paint-block--visual";
    visual.setAttribute("data-key-content-visual", "large");
    visual.style.width = "320px";
    visual.style.height = "160px";
    visual.textContent = "更大的商品主图（视觉最大，但不是任务关键）";
    region.append(visual);

    observeKeyContentPaint({ name: keyContentName, root: region });

    let phase: KeyContentPaintPhase = "visual-only";
    const timer = window.setTimeout(() => {
        const price = document.createElement("p");
        price.className = "demo-paint-block demo-paint-block--key";
        price.setAttribute("data-key-content", keyContentName);
        price.setAttribute("data-key-content-critical", "");
        price.style.width = "120px";
        price.style.height = "36px";
        price.textContent = "¥199";
        region.append(price);
        phase = "key-ready";
        status.textContent =
            "更小的价格已可见。Key Content Paint 针对 product-price，与最大视觉块无关。";
    }, keyDelay);

    return {
        root,
        get phase() {
            return phase;
        },
        dispose() {
            window.clearTimeout(timer);
            stopObserveKeyContentPaint(keyContentName);
            root.remove();
            phase = "idle";
        },
    };
}
