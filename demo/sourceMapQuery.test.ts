import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer, type ViteDevServer } from "vite";

const demoRoot = fileURLToPath(new URL(".", import.meta.url));
const configFile = fileURLToPath(new URL("./vite.config.ts", import.meta.url));

let server: ViteDevServer;
let origin: string;

beforeAll(async () => {
    server = await createServer({
        configFile,
        root: demoRoot,
        logLevel: "silent",
        server: {
            host: "127.0.0.1",
            port: 0,
            strictPort: false,
            hmr: false,
        },
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") {
        throw new Error("demo vite server did not bind a TCP port");
    }
    origin = `http://127.0.0.1:${address.port}`;
}, 30_000);

afterAll(async () => {
    await server?.close();
});

it("serves the source map for a TypeScript module requested as ?.map", async () => {
    const response = await fetch(`${origin}/src/scenarios.ts?.map`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const map = (await response.json()) as { version?: number; sources?: string[] };
    expect(map.version).toBe(3);
    expect(map.sources?.some((source) => source.includes("scenarios.ts"))).toBe(
        true,
    );
});

it("still serves the source map for the pathname form module.ts.map", async () => {
    const moduleResponse = await fetch(`${origin}/src/scenarios.ts`);
    expect(moduleResponse.status).toBe(200);
    const response = await fetch(`${origin}/src/scenarios.ts.map`);
    expect(response.status).toBe(200);
    const map = (await response.json()) as { version?: number };
    expect(map.version).toBe(3);
});
