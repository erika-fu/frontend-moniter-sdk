/**
 * Real-browser fault injection for durable telemetry delivery.
 *
 * Observed coverage only — not a browser guarantee. Absolute browser-to-
 * collector delivery is not promised; local persistence plus acknowledged,
 * deduplicated delivery is. See docs/durable-delivery-validation.md.
 */
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { createReportServer } from "../../server/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const iifePath = resolve(root, "dist/index.iife.js");
const fixtureHtml = readFileSync(
  resolve(root, "test/browser/fixture.html"),
  "utf8",
);

const fixtures: Array<{
  close: () => Promise<void>;
  directory?: string;
}> = [];

beforeAll(() => {
  readFileSync(iifePath);
});

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map(async ({ close, directory }) => {
      await close();
      if (directory) {
        try {
          rmSync(directory, { recursive: true, force: true });
        } catch {
          // SQLite may keep the Windows file handle briefly after close.
        }
      }
    }),
  );
});

async function waitFor<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const started = Date.now();
  let last: T | undefined;
  while (Date.now() - started < timeoutMs) {
    last = await read();
    if (predicate(last)) {
      return last;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for condition; last=${JSON.stringify(last)}`,
  );
}

async function startStack(
  appId: string,
  options: { init?: boolean } = {},
): Promise<{
  page: Page;
  browser: Browser;
  collectorBase: string;
  reportUrl: string;
  pageUrl: string;
}> {
  const shouldInit = options.init !== false;
  const directory = mkdtempSync(`${tmpdir()}/durable-browser-`);
  const collector = createReportServer({
    databasePath: `${directory}/monitoring.sqlite`,
    logger: () => undefined,
  });
  await new Promise<void>((resolveListen) => {
    collector.listen(0, "127.0.0.1", resolveListen);
  });
  const collectorPort = (collector.address() as AddressInfo).port;
  const collectorBase = `http://127.0.0.1:${collectorPort}`;
  const reportUrl = `${collectorBase}/api/v1/reportData`;

  const iife = readFileSync(iifePath);
  const staticServer = createHttpServer((request, response) => {
    if (request.url === "/sdk.iife.js") {
      response.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
      });
      response.end(iife);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(fixtureHtml);
  });
  await new Promise<void>((resolveListen) => {
    staticServer.listen(0, "127.0.0.1", resolveListen);
  });
  const pagePort = (staticServer.address() as AddressInfo).port;
  const pageUrl = `http://127.0.0.1:${pagePort}/`;

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(pageUrl);
  await page.waitForFunction(
    () => document.getElementById("status")?.textContent === "ready",
  );

  fixtures.push({
    directory,
    close: async () => {
      await page.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
      await new Promise<void>((resolveClose, rejectClose) => {
        staticServer.close((error) =>
          error ? rejectClose(error) : resolveClose(),
        );
      });
      await new Promise<void>((resolveClose, rejectClose) => {
        collector.close((error) =>
          error ? rejectClose(error) : resolveClose(),
        );
      });
    },
  });

  if (shouldInit) {
    await page.evaluate(
      ({ url, id }) => {
        window.__durableFixture.init(url, { appId: id });
      },
      { url: reportUrl, id: appId },
    );
  }

  return { page, browser, collectorBase, reportUrl, pageUrl };
}

/** CDP offline/throttle — blocks all network, including localhost navigation. */
async function setOffline(page: Page, offline: boolean): Promise<void> {
  const client = await page.context().newCDPSession(page);
  await client.send("Network.enable");
  await client.send("Network.emulateNetworkConditions", {
    offline,
    latency: offline ? 0 : 100,
    downloadThroughput: offline ? 0 : (500 * 1024) / 8,
    uploadThroughput: offline ? 0 : (500 * 1024) / 8,
  });
}

/** Block only collector POSTs so the fixture page can still reload. */
async function blockCollector(page: Page, reportUrl: string): Promise<void> {
  await page.route(reportUrl, async (route) => {
    await route.abort("connectionfailed");
  });
}

async function unblockCollector(page: Page, reportUrl: string): Promise<void> {
  await page.unroute(reportUrl);
}

describe("browser durable delivery (observed coverage)", () => {
  it(
    "recovers pending Outbox records after offline → reconnect under throttling",
    async () => {
      const appId = "browser-offline";
      const { page, collectorBase } = await startStack(appId);
      await setOffline(page, true);

      await page.evaluate(() => {
        window.__durableFixture.report({
          type: "error",
          subType: "js",
          msg: "offline-before-ack",
        });
        window.__durableFixture.flush();
      });

      const pendingWhileOffline = await waitFor(
        () => page.evaluate(() => window.__durableFixture.outboxCount()),
        (count) => count >= 1,
      );
      expect(pendingWhileOffline).toBeGreaterThanOrEqual(1);

      const healthOffline = await page.evaluate(() =>
        window.__durableFixture.health(),
      );
      expect(healthOffline.pendingRecords).toBeGreaterThanOrEqual(1);

      await setOffline(page, false);
      await page.evaluate(() => {
        window.dispatchEvent(new Event("online"));
        window.__durableFixture.flush();
      });

      await waitFor(
        () => page.evaluate(() => window.__durableFixture.health()),
        (health) => health.pendingRecords === 0,
      );

      const events = (await (
        await fetch(
          `${collectorBase}/api/v1/events?appId=${appId}&page=1&pageSize=10`,
        )
      ).json()) as {
        events: {
          total: number;
          items: Array<{ data: { msg?: string } }>;
        };
      };
      expect(events.events.total).toBeGreaterThanOrEqual(1);
      expect(
        events.events.items.some(
          (item) => item.data?.msg === "offline-before-ack",
        ),
      ).toBe(true);
    },
    30_000,
  );

  it(
    "resumes unacknowledged records after a full page reload",
    async () => {
      const appId = "browser-reload";
      const { page, collectorBase, reportUrl, pageUrl } =
        await startStack(appId);
      // Abort collector only — CDP offline would also block page reload.
      await blockCollector(page, reportUrl);

      await page.evaluate(() => {
        window.__durableFixture.report({
          type: "behavior",
          subType: "click",
          target: "reload-button",
        });
        window.__durableFixture.flush();
      });
      await waitFor(
        () => page.evaluate(() => window.__durableFixture.outboxCount()),
        (count) => count >= 1,
      );

      await page.goto(pageUrl);
      await page.waitForFunction(
        () => document.getElementById("status")?.textContent === "ready",
      );
      await unblockCollector(page, reportUrl);
      await page.evaluate(
        ({ url, id }) => {
          window.__durableFixture.init(url, { appId: id });
        },
        { url: reportUrl, id: appId },
      );

      await waitFor(
        () => page.evaluate(() => window.__durableFixture.health()),
        (health) => health.pendingRecords === 0,
      );

      const events = (await (
        await fetch(
          `${collectorBase}/api/v1/events?appId=${appId}&page=1&pageSize=10`,
        )
      ).json()) as { events: { total: number } };
      expect(events.events.total).toBeGreaterThanOrEqual(1);
    },
    30_000,
  );

  it(
    "keeps records pending after a simulated page-hide without treating handoff as acknowledgement",
    async () => {
      const appId = "browser-hidden";
      const { page, reportUrl } = await startStack(appId);
      await blockCollector(page, reportUrl);

      await page.evaluate(() => {
        window.__durableFixture.report({
          type: "performance",
          subType: "fetch",
          url: "https://api.example.test/hidden",
          status: 500,
          duration: 12,
        });
        window.__durableFixture.flush();
      });
      await waitFor(
        () => page.evaluate(() => window.__durableFixture.outboxCount()),
        (count) => count >= 1,
      );

      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });

      const health = await page.evaluate(() =>
        window.__durableFixture.health(),
      );
      // Handoff must not delete without acknowledgement.
      expect(health.pendingRecords).toBeGreaterThanOrEqual(1);
      const outbox = await page.evaluate(() =>
        window.__durableFixture.outboxCount(),
      );
      expect(outbox).toBeGreaterThanOrEqual(1);
    },
    30_000,
  );

  it(
    "falls back without throwing when IndexedDB is unavailable",
    async () => {
      const appId = "browser-storage";
      const { page, collectorBase, reportUrl } = await startStack(appId, {
        init: false,
      });

      await page.evaluate(() => {
        window.__durableFixture.breakIndexedDb();
      });
      await page.evaluate(
        ({ url, id }) => {
          window.__durableFixture.init(url, { appId: id });
          window.__durableFixture.report({
            type: "error",
            subType: "js",
            msg: "storage-unavailable",
          });
          window.__durableFixture.flush();
        },
        { url: reportUrl, id: appId },
      );

      const health = await waitFor(
        () => page.evaluate(() => window.__durableFixture.health()),
        (value) => value.degraded === true || value.persistenceFailures > 0,
      );
      expect(health.degraded || health.persistenceFailures > 0).toBe(true);

      await waitFor(
        async () =>
          (await (
            await fetch(
              `${collectorBase}/api/v1/events?appId=${appId}&page=1&pageSize=10`,
            )
          ).json()) as { events: { total: number } },
        (body) => body.events.total >= 1,
      );
    },
    30_000,
  );
});

declare global {
  interface Window {
    __durableFixture: {
      init: (url: string, options?: { appId?: string }) => void;
      report: (data: unknown) => boolean;
      flush: () => boolean;
      health: () => {
        pendingRecords: number;
        degraded: boolean;
        persistenceFailures: number;
      };
      outboxCount: () => Promise<number>;
      breakIndexedDb: () => void;
    };
  }
}
