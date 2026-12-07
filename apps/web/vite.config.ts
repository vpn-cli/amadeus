import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const apiTarget = process.env.VITE_API_TARGET ?? "http://127.0.0.1:8787";

const VAD_ASSET_FILES = ["vad.worklet.bundle.min.js", "silero_vad_v5.onnx"] as const;
const ORT_WASM_FILES = [
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm",
] as const;

function resolveVadAssetPaths(): ReadonlyMap<string, string> {
  const require = createRequire(import.meta.url);
  const vadEntry = require.resolve("@ricky0123/vad-web");
  const vadDistDir = path.dirname(vadEntry);
  const vadRequire = createRequire(vadEntry);
  const ortDistDir = path.dirname(vadRequire.resolve("onnxruntime-web/wasm"));

  const assets = new Map<string, string>();
  for (const name of VAD_ASSET_FILES) {
    const fullPath = path.join(vadDistDir, name);
    if (existsSync(fullPath)) {
      assets.set(name, fullPath);
    }
  }
  for (const name of ORT_WASM_FILES) {
    const fullPath = path.join(ortDistDir, name);
    if (existsSync(fullPath)) {
      assets.set(name, fullPath);
    }
  }
  return assets;
}

function contentTypeForAsset(name: string): string {
  if (name.endsWith(".js") || name.endsWith(".mjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (name.endsWith(".wasm")) {
    return "application/wasm";
  }
  return "application/octet-stream";
}

function vadWebAssetsPlugin(): Plugin {
  const assets = resolveVadAssetPaths();
  const serveMiddleware = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): void => {
    const reqUrl = req.url?.split("?")[0] ?? "";
    if (!reqUrl.startsWith("/vad/")) {
      next();
      return;
    }
    const name = reqUrl.slice("/vad/".length);
    const fullPath = assets.get(name);
    if (!fullPath) {
      next();
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", contentTypeForAsset(name));
    res.end(readFileSync(fullPath));
  };

  return {
    name: "vad-web-local-assets",
    configureServer(server) {
      server.middlewares.use(serveMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveMiddleware);
    },
    generateBundle() {
      for (const [name, fullPath] of assets) {
        this.emitFile({
          type: "asset",
          fileName: `vad/${name}`,
          source: readFileSync(fullPath),
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), vadWebAssetsPlugin()],
  worker: {
    format: "es",
  },
  build: {
    target: "es2022",
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/sessions": {
        target: apiTarget,
        changeOrigin: true,
      },
      "/ws": {
        target: apiTarget,
        ws: true,
      },
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    proxy: {
      "/sessions": {
        target: apiTarget,
        changeOrigin: true,
      },
      "/ws": {
        target: apiTarget,
        ws: true,
      },
    },
  },
});
