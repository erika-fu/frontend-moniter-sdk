import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOutboxForTests,
  resetOutboxConnectionForTests,
} from "../src/outbox/store.js";
import {
  clearReportQueue,
  dispatchReport,
  flushReportQueue,
  flushReportQueueAsync,
  getReportConfig,
  lazyReportBatch,
  report,
  resetDeliveryRuntimeForTests,
  resetReportConfig,
  setConfig,
  subscribeReports,
} from "../src/report.js";

describe("reporting", () => {
  beforeEach(async () => {
    resetReportConfig();
    clearReportQueue();
    resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
    await clearOutboxForTests();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
    await clearOutboxForTests();
  });

  function stubWindow(overrides: Record<string, unknown> = {}) {
    vi.stubGlobal("window", {
      location: { href: "https://example.com/" },
      navigator: { sendBeacon: vi.fn(() => true), userAgent: "vitest", language: "en" },
      requestIdleCallback: (callback: () => void) => callback(),
      addEventListener: vi.fn(),
      document: { addEventListener: vi.fn(), visibilityState: "visible" },
      ...overrides,
    });
    vi.stubGlobal("navigator", (window as Window).navigator);
  }

  function stubAcceptingFetch() {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const envelope = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          status: "accepted",
          acceptedIds: [envelope.id],
        }),
        {
          status: 202,
          headers: { "Content-Type": "application/json" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("merges defined configuration values, including false and zero", () => {
    setConfig({
      url: "/monitor",
      projectName: "storefront",
      appId: "web",
      userId: "user-1",
      isImageUpload: true,
      batchSize: 8,
    });
    setConfig({
      isImageUpload: false,
      batchSize: 0,
      projectName: undefined,
    });

    expect(getReportConfig()).toEqual({
      url: "/monitor",
      projectName: "storefront",
      appId: "web",
      userId: "user-1",
      release: "",
      isImageUpload: false,
      batchSize: 0,
    });
  });

  it("wraps report data and prefers sendBeacon", () => {
    const sendBeacon = vi.fn<(url: string, data: string) => boolean>(
      () => true,
    );
    stubWindow({ navigator: { sendBeacon } });
    setConfig({
      url: "/monitor",
      projectName: "storefront",
      appId: "web",
      userId: "user-1",
    });

    expect(report({ type: "error" })).toBe(true);

    const [url, body] = sendBeacon.mock.calls[0] ?? [];
    expect(url).toBe("/monitor");
    expect(JSON.parse(String(body))).toMatchObject({
      id: expect.stringMatching(/^id-/),
      data: { type: "error" },
    });
  });

  it("uses an encoded image request when image upload is enabled", () => {
    const images: Array<{ src: string }> = [];
    vi.stubGlobal("window", { navigator: {} });
    vi.stubGlobal(
      "Image",
      class {
        private value = "";

        set src(src: string) {
          this.value = src;
          images.push(this);
        }

        get src(): string {
          return this.value;
        }
      },
    );
    setConfig({ url: "/monitor", isImageUpload: true });

    expect(report({ type: "performance" })).toBe(true);
    expect(images).toHaveLength(1);

    const requestUrl = new URL(images[0]!.src, "https://example.com");
    expect(JSON.parse(requestUrl.searchParams.get("data") ?? "")).toMatchObject({
      id: expect.stringMatching(/^id-/),
      data: { type: "performance" },
    });
  });

  it("reports and clears a batch as soon as batchSize is reached", async () => {
    stubWindow();
    const fetchMock = stubAcceptingFetch();
    setConfig({ url: "/api/v1/reportData", batchSize: 2 });

    lazyReportBatch({ sequence: 1 });
    expect(fetchMock).not.toHaveBeenCalled();

    lazyReportBatch({ sequence: 2 });
    await flushReportQueueAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).data,
    ).toEqual([{ sequence: 1 }, { sequence: 2 }]);

    lazyReportBatch({ sequence: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps Image-mode batches on the legacy image transport without using the Outbox", async () => {
    const images: Array<{ src: string }> = [];
    stubWindow();
    vi.stubGlobal(
      "Image",
      class {
        private value = "";

        set src(src: string) {
          this.value = src;
          images.push(this);
        }

        get src(): string {
          return this.value;
        }
      },
    );
    const fetchMock = stubAcceptingFetch();
    setConfig({ url: "/reportData", isImageUpload: true, batchSize: 1 });

    lazyReportBatch({ sequence: 1 });
    await flushReportQueueAsync();

    expect(images).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    const requestUrl = new URL(images[0]!.src, "https://example.com");
    expect(JSON.parse(requestUrl.searchParams.get("data") ?? "").data).toEqual([
      { sequence: 1 },
    ]);
  });

  it("dispatches collected data to local subscribers and callbacks", () => {
    const subscriber = vi.fn();
    const callback = vi.fn();
    const unsubscribe = subscribeReports(subscriber);

    dispatchReport({ type: "behavior", subType: "click" }, callback);
    unsubscribe();

    expect(subscriber).toHaveBeenCalledWith({
      type: "behavior",
      subType: "click",
    });
    expect(callback).toHaveBeenCalledWith({
      type: "behavior",
      subType: "click",
    });
  });

  it("isolates a throwing subscribe listener so later listeners and onReport still run", () => {
    const first = vi.fn(() => {
      throw new Error("subscriber boom");
    });
    const second = vi.fn();
    const onReport = vi.fn();
    const unsubscribeFirst = subscribeReports(first);
    const unsubscribeSecond = subscribeReports(second);

    expect(() =>
      dispatchReport({ type: "behavior", subType: "click" }, onReport),
    ).not.toThrow();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith({
      type: "behavior",
      subType: "click",
    });
    expect(onReport).toHaveBeenCalledWith({
      type: "behavior",
      subType: "click",
    });

    unsubscribeFirst();
    unsubscribeSecond();
  });

  it("isolates a throwing onReport callback without breaking batching or subscribe", async () => {
    stubWindow();
    const fetchMock = stubAcceptingFetch();
    setConfig({ url: "/api/v1/reportData", batchSize: 1 });
    const subscriber = vi.fn();
    const unsubscribe = subscribeReports(subscriber);
    const onReport = vi.fn(() => {
      throw new Error("onReport boom");
    });

    expect(() =>
      dispatchReport({ type: "error", subType: "js", msg: "x" }, onReport),
    ).not.toThrow();
    expect(subscriber).toHaveBeenCalledWith({
      type: "error",
      subType: "js",
      msg: "x",
    });
    expect(onReport).toHaveBeenCalledTimes(1);

    await flushReportQueueAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("keeps a batch in the Outbox when delivery is not acknowledged", async () => {
    stubWindow();
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async (_url, init) => {
        const envelope = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            status: "accepted",
            acceptedIds: [envelope.id],
          }),
          {
            status: 202,
            headers: { "Content-Type": "application/json" },
          },
        );
      });
    vi.stubGlobal("fetch", fetchMock);
    setConfig({ url: "/api/v1/reportData", batchSize: 2 });

    expect(lazyReportBatch({ sequence: 1 })).toBe(false);
    expect(lazyReportBatch({ sequence: 2 })).toBe(true);
    await flushReportQueueAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await flushReportQueueAsync({ ignoreBackoff: true });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).data).toEqual([
      { sequence: 1 },
      { sequence: 2 },
    ]);
  });

  it("flushes an incomplete batch explicitly", async () => {
    stubWindow();
    const fetchMock = stubAcceptingFetch();
    setConfig({ url: "/api/v1/reportData", batchSize: 5 });

    lazyReportBatch({ sequence: 1 });
    expect(flushReportQueue()).toBe(true);
    await flushReportQueueAsync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(flushReportQueue()).toBe(false);
  });
});
