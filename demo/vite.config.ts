import vue from "@vitejs/plugin-vue";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * Devtools probe `module.ts?.map` (the query is `.map`) as well as
 * `module.ts.map`. Vite 5 only recognizes the pathname form. The query form
 * is sent through esbuild, which reads the trailing `.map` as a loader and
 * the dev server answers with the error overlay.
 */
function serveSourceMapQuery(): Plugin {
    return {
        name: "serve-source-map-query",
        configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
                if (req.method !== "GET" || !req.url) {
                    next();
                    return;
                }
                const moduleUrl = moduleUrlForSourceMapQuery(req.url);
                if (!moduleUrl) {
                    next();
                    return;
                }
                try {
                    const result = await server.transformRequest(moduleUrl);
                    if (!result?.map) {
                        res.statusCode = 404;
                        res.end();
                        return;
                    }
                    res.statusCode = 200;
                    res.setHeader("Content-Type", "application/json");
                    res.setHeader("Cache-Control", "no-cache");
                    res.end(JSON.stringify(result.map));
                } catch {
                    if (!res.headersSent) {
                        res.statusCode = 404;
                        res.end();
                    }
                }
            });
        },
    };
}

function moduleUrlForSourceMapQuery(url: string): string | undefined {
    const withoutHash = url.split("#", 1)[0] ?? url;
    if (!withoutHash.endsWith(".map")) {
        return undefined;
    }
    const pathname = withoutHash.split("?", 1)[0] ?? withoutHash;
    if (pathname.endsWith(".map")) {
        return undefined;
    }
    return withoutHash.slice(0, -".map".length).replace(/[?&]$/, "");
}

export default defineConfig({
    plugins: [vue(), serveSourceMapQuery()],
    build: {
        sourcemap: true,
    },
    server: {
        fs: {
            allow: [repositoryRoot],
        },
    },
});
