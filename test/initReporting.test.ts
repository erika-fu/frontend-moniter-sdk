import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  init,
  observeClick,
  observePV,
  stopObserveBehavior,
} from "../src/index.js";
import frontendMonitor from "../src/index.js";
import {
  clearOutboxForTests,
  resetOutboxConnectionForTests,
} from "../src/outbox/store.js";
import {
  clearReportQueue,
  flushReportQueueAsync,
  resetDeliveryRuntimeForTests,
  resetReportConfig,
} from "../src/report.js";

describe("reporting after SDK initialization", () => {
  beforeEach(async () => {
    resetReportConfig();
    clearReportQueue();
    resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
    await clearOutboxForTests();
  });

  afterEach(async () => {
    stopObserveBehavior();
    vi.unstubAllGlobals();
    resetDeliveryRuntimeForTests();
    resetOutboxConnectionForTests();
    await clearOutboxForTests();
  });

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

  it("reports collected data with the initialized project identity", async () => {
    vi.stubGlobal("window", {
      location: { href: "https://demo.example.com/" },
      addEventListener: vi.fn(),
      document: { addEventListener: vi.fn(), visibilityState: "visible" },
      navigator: { userAgent: "vitest", language: "en-US" },
    });
    vi.stubGlobal("navigator", (window as Window).navigator);
    vi.stubGlobal("document", { referrer: "" });
    vi.stubGlobal("performance", { now: () => 42 });
    vi.stubGlobal("crypto", { randomUUID: () => "pv-id" });
    const fetchMock = stubAcceptingFetch();

    init({
      url: "/api/v1/reportData",
      projectName: "sdk-demo",
      appId: "vue-demo",
      userId: "demo-user",
      batchSize: 1,
    });
    observePV();
    await flushReportQueueAsync();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject(
      {
        protocolVersion: 1,
        id: expect.stringMatching(/^id-/),
        projectName: "sdk-demo",
        appId: "vue-demo",
        sessionId: expect.any(String),
        timestamp: expect.any(Number),
        release: "",
        userId: "demo-user",
        user: { id: "demo-user" },
        environment: {
          url: "https://demo.example.com/",
          userAgent: expect.any(String),
          language: expect.any(String),
        },
        data: [
          {
            type: "behavior",
            subType: "pv",
            pageUrl: "https://demo.example.com/",
            uuid: "pv-id",
          },
        ],
      },
    );
  });

  it("observes behavior and Vue errors without passing report options", () => {
    const onReport = vi.fn();
    const app = {
      config: {
        errorHandler: null as
          | ((
              error: unknown,
              instance: unknown,
              info: string,
            ) => unknown)
          | null,
      },
    };

    vi.stubGlobal("window", {
      location: { href: "https://demo.example.com/" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      performance: { now: () => 42 },
    });
    vi.stubGlobal("document", { referrer: "" });
    vi.stubGlobal("performance", { now: () => 42 });
    vi.stubGlobal("crypto", { randomUUID: () => "pv-id" });

    const unsubscribe = frontendMonitor.subscribe(onReport);
    frontendMonitor.init();
    frontendMonitor.behavior();
    frontendMonitor.install(app);
    app.config.errorHandler?.(
      new Error("demo: Vue component error"),
      null,
      "component event handler",
    );
    unsubscribe();

    expect(onReport).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: "behavior",
        subType: "pv",
      }),
    );
    expect(onReport).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: "error",
        subType: "vue",
        info: "component event handler",
      }),
    );
  });

  it("reports errors after a click path contains circular DOM references", async () => {
    const eventHandlers = new Map<string, (event: Event) => void>();
    const attributes: Record<string, string> = { "data-track": "vue-error" };
    const target = {
      tagName: "BUTTON",
      offsetWidth: 100,
      offsetHeight: 36,
      hasAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(attributes, name);
      },
      getAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(attributes, name)
          ? attributes[name]
          : null;
      },
    };
    const windowTarget: { self?: unknown } = {};
    windowTarget.self = windowTarget;
    const app = {
      config: {
        errorHandler: null as
          | ((
              error: unknown,
              instance: unknown,
              info: string,
            ) => unknown)
          | null,
      },
    };

    vi.stubGlobal("window", {
      location: { href: "https://demo.example.com/" },
      addEventListener: vi.fn(
        (type: string, handler: (event: Event) => void) => {
          eventHandlers.set(type, handler);
        },
      ),
      removeEventListener: vi.fn(),
      performance: { now: () => 42 },
      document: { addEventListener: vi.fn(), visibilityState: "visible" },
      navigator: { userAgent: "vitest", language: "en-US" },
    });
    vi.stubGlobal("navigator", (window as Window).navigator);
    vi.stubGlobal("performance", { now: () => 42 });
    const fetchMock = stubAcceptingFetch();

    frontendMonitor.init({
      url: "/api/v1/reportData",
      batchSize: 1,
    });
    observeClick({ clickAttributes: ["data-track"] });
    eventHandlers.get("click")?.({
      target,
      timeStamp: 24,
      composedPath: () => [target, windowTarget],
    } as unknown as MouseEvent);
    frontendMonitor.install(app);
    app.config.errorHandler?.(
      new Error("demo: Vue component error"),
      null,
      "native event handler",
    );
    await flushReportQueueAsync();

    const reports = fetchMock.mock.calls.flatMap((call) => {
      return JSON.parse(String(call[1]?.body)).data as unknown[];
    });
    expect(reports).toEqual([
      expect.objectContaining({
        type: "behavior",
        subType: "click",
        attributes: { "data-track": "vue-error" },
      }),
      expect.objectContaining({
        type: "error",
        subType: "vue",
      }),
    ]);
  });
});
