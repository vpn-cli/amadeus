import { Buffer } from "node:buffer";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, type BuildAppOptions } from "../app.js";
import { loadWebClientDir } from "../config.js";
import { contentTypeFor, indexWebClientDir } from "./web-client.js";

// Repo root: 3 levels above apps/server/src, so 4 levels above apps/server/src/static.
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

const ENV_NAMES = [
  "WEB_CLIENT_DIR",
  "DATABASE_PATH",
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
  "TRUSTED_PROXY_HOPS",
] as const;

// index.html has a character of 2 bytes in UTF-8, so its size in bytes is not its length in characters.
const INDEX_HTML =
  '<!doctype html><html><head><title>Amadeus \u00e9</title></head><body><div id="root"></div><script type="module" src="/assets/index-abc123.js"></script></body></html>\n';
const ASSET_JS = 'console.log("amadeus");\n';
const WASM_BYTES = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x80]);
const ONNX_BYTES = Buffer.from([0x08, 0x07, 0x12, 0x00, 0xc3, 0x28]);

const IMMUTABLE = "public, max-age=31536000, immutable";

describe("verify S1: loadWebClientDir", () => {
  it("gives null when WEB_CLIENT_DIR is not set, is empty or has only spaces", () => {
    expect(loadWebClientDir({})).toBeNull();
    expect(loadWebClientDir({ WEB_CLIENT_DIR: "" })).toBeNull();
    expect(loadWebClientDir({ WEB_CLIENT_DIR: "   " })).toBeNull();
  });

  it("gives an absolute path as it is", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "amadeus-verify-s1-abs-"));
    try {
      expect(loadWebClientDir({ WEB_CLIENT_DIR: dir })).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a relative path from the repo root", () => {
    expect(loadWebClientDir({ WEB_CLIENT_DIR: "apps/web/dist" })).toBe(
      path.resolve(REPO_ROOT, "apps/web/dist"),
    );
  });
});

describe("verify S1: contentTypeFor", () => {
  const table: ReadonlyArray<readonly [string, string]> = [
    ["index.html", "text/html; charset=utf-8"],
    ["INDEX.HTML", "text/html; charset=utf-8"],
    ["a.js", "text/javascript; charset=utf-8"],
    ["a.mjs", "text/javascript; charset=utf-8"],
    ["a.css", "text/css; charset=utf-8"],
    ["a.json", "application/json; charset=utf-8"],
    ["a.js.map", "application/json; charset=utf-8"],
    ["a.txt", "text/plain; charset=utf-8"],
    ["a.svg", "image/svg+xml"],
    ["a.png", "image/png"],
    ["a.jpg", "image/jpeg"],
    ["a.jpeg", "image/jpeg"],
    ["a.webp", "image/webp"],
    ["a.gif", "image/gif"],
    ["a.ico", "image/x-icon"],
    ["a.woff", "font/woff"],
    ["a.woff2", "font/woff2"],
    ["a.wasm", "application/wasm"],
    ["model.onnx", "application/octet-stream"],
    ["LICENSE", "application/octet-stream"],
  ];

  it("has 20 names in the table", () => {
    expect(table).toHaveLength(20);
  });

  it.each(table)("contentTypeFor(%s) is %s", (name, expected) => {
    expect(contentTypeFor(name)).toBe(expected);
  });
});

describe("verify S1: the built web client from WEB_CLIENT_DIR", () => {
  const apps: FastifyInstance[] = [];
  const tmpDirs: string[] = [];

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      vi.stubEnv(name, "");
    }
  });

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      await app.close();
    }
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
  });

  /** Makes <tmp>/web with the files of a built web client, and <tmp>/secret.txt outside it. */
  function makeWebDir(): { readonly root: string; readonly web: string } {
    const root = mkdtempSync(path.join(os.tmpdir(), "amadeus-verify-s1-"));
    tmpDirs.push(root);
    const web = path.join(root, "web");
    mkdirSync(path.join(web, "assets"), { recursive: true });
    mkdirSync(path.join(web, "vad"), { recursive: true });
    mkdirSync(path.join(web, ".hidden"), { recursive: true });
    writeFileSync(path.join(web, "index.html"), INDEX_HTML, "utf8");
    writeFileSync(path.join(web, "assets", "index-abc123.js"), ASSET_JS, "utf8");
    writeFileSync(path.join(web, "vad", "ort.wasm"), WASM_BYTES);
    writeFileSync(path.join(web, "vad", "model.onnx"), ONNX_BYTES);
    writeFileSync(path.join(web, ".env"), "SECRET_FOR_TEST=1\n", "utf8");
    writeFileSync(path.join(web, ".hidden", "x.txt"), "hidden\n", "utf8");
    writeFileSync(path.join(root, "secret.txt"), "outside\n", "utf8");
    return { root, web };
  }

  async function start(options: BuildAppOptions): Promise<FastifyInstance> {
    const app = await buildApp({ logger: false, voiceMode: "echo", ...options });
    apps.push(app);
    return app;
  }

  function bytesOf(file: string): Buffer {
    return readFileSync(file);
  }

  function expectFile(
    res: LightMyRequestResponse,
    file: string,
    contentType: string,
    cacheControl: string,
  ): void {
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe(contentType);
    expect(res.headers["cache-control"]).toBe(cacheControl);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(res.headers["content-length"])).toBe(String(statSync(file).size));
    expect(Buffer.compare(res.rawPayload, bytesOf(file))).toBe(0);
  }

  function expectNotFound(res: LightMyRequestResponse): void {
    expect(res.statusCode).toBe(404);
    expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
  }

  it("indexWebClientDir gives URL paths with \"/\", the sizes and the cache rules", () => {
    const { web } = makeWebDir();
    const files = indexWebClientDir(web);
    expect([...files.keys()].sort()).toEqual([
      "/assets/index-abc123.js",
      "/index.html",
      "/vad/model.onnx",
      "/vad/ort.wasm",
    ]);
    const index = files.get("/index.html");
    expect(index?.urlPath).toBe("/index.html");
    expect(index?.size).toBe(Buffer.byteLength(INDEX_HTML, "utf8"));
    expect(index?.contentType).toBe("text/html; charset=utf-8");
    expect(index?.cacheControl).toBe("no-cache");
    expect(path.isAbsolute(index?.filePath ?? "")).toBe(true);
    expect(files.get("/assets/index-abc123.js")?.cacheControl).toBe(IMMUTABLE);
    expect(files.get("/vad/ort.wasm")?.size).toBe(WASM_BYTES.length);
    expect(files.get("/vad/ort.wasm")?.cacheControl).toBe("no-cache");
  });

  it("indexWebClientDir throws for an absent folder and for a folder with no index.html", () => {
    const { root } = makeWebDir();
    const absent = path.join(root, "absent");
    expect(() => indexWebClientDir(absent)).toThrow(/WEB_CLIENT_DIR/);
    const empty = path.join(root, "empty");
    mkdirSync(empty);
    writeFileSync(path.join(empty, "other.html"), "<p></p>", "utf8");
    let message = "";
    try {
      indexWebClientDir(empty);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("WEB_CLIENT_DIR");
    expect(message).toContain("index.html");
  });

  it("gives no static file when webClientDir is null", async () => {
    const app = await start({ webClientDir: null });
    expect((await app.inject({ method: "GET", url: "/" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/index.html" })).statusCode).toBe(404);
  });

  it("gives no static file when WEB_CLIENT_DIR is empty and the option is not given", async () => {
    vi.stubEnv("WEB_CLIENT_DIR", "");
    const app = await start({});
    expect((await app.inject({ method: "GET", url: "/" })).statusCode).toBe(404);
  });

  it("gives index.html for GET /, GET /index.html and GET /?processing=off", async () => {
    const { web } = makeWebDir();
    const app = await start({ webClientDir: web });
    const index = path.join(web, "index.html");
    for (const url of ["/", "/index.html", "/?processing=off"]) {
      const res = await app.inject({ method: "GET", url });
      expectFile(res, index, "text/html; charset=utf-8", "no-cache");
    }
  });

  it("gives the files below assets/ and vad/ with their types and cache rules", async () => {
    const { web } = makeWebDir();
    const app = await start({ webClientDir: web });
    expectFile(
      await app.inject({ method: "GET", url: "/assets/index-abc123.js" }),
      path.join(web, "assets", "index-abc123.js"),
      "text/javascript; charset=utf-8",
      IMMUTABLE,
    );
    expectFile(
      await app.inject({ method: "GET", url: "/vad/ort.wasm" }),
      path.join(web, "vad", "ort.wasm"),
      "application/wasm",
      "no-cache",
    );
    const onnx = await app.inject({ method: "GET", url: "/vad/model.onnx" });
    expect(onnx.statusCode).toBe(200);
    expect(onnx.headers["content-type"]).toBe("application/octet-stream");
  });

  it("gives 404 (JSON) for hidden files, files outside the folder, a folder and an unknown file", async () => {
    const { web } = makeWebDir();
    const app = await start({ webClientDir: web });
    const urls = [
      "/.env",
      "/.hidden/x.txt",
      "/secret.txt",
      "/../secret.txt",
      "/..%2fsecret.txt",
      "/%2e%2e/secret.txt",
      "/assets/../../secret.txt",
      "/assets",
      "/nope.js",
    ];
    expect(urls).toHaveLength(9);
    for (const url of urls) {
      const res = await app.inject({ method: "GET", url });
      expect({ url, status: res.statusCode }).toEqual({ url, status: 404 });
      expectNotFound(res);
      expect(res.body).not.toContain("outside");
      expect(res.body).not.toContain("SECRET_FOR_TEST");
    }
  });

  it("gives 404 for a file that was added to the folder after the start", async () => {
    const { web } = makeWebDir();
    const app = await start({ webClientDir: web });
    writeFileSync(path.join(web, "late.js"), "console.log(2);\n", "utf8");
    expectNotFound(await app.inject({ method: "GET", url: "/late.js" }));
  });

  it("answers HEAD / with the size and no body, and POST / with 404", async () => {
    const { web } = makeWebDir();
    const app = await start({ webClientDir: web });
    const head = await app.inject({ method: "HEAD", url: "/" });
    expect(head.statusCode).toBe(200);
    expect(String(head.headers["content-length"])).toBe(
      String(statSync(path.join(web, "index.html")).size),
    );
    expect(head.rawPayload.length).toBe(0);
    const post = await app.inject({ method: "POST", url: "/" });
    expect(post.statusCode).toBe(404);
  });

  it("keeps the API routes when the web client is on and the folder has a file healthz", async () => {
    const { web } = makeWebDir();
    writeFileSync(path.join(web, "healthz"), "not the API\n", "utf8");
    const app = await start({ webClientDir: web });

    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true });

    const ready = await app.inject({ method: "GET", url: "/readyz" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({ ready: true });

    const created = await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { "content-type": "application/json" },
      payload: "{}",
    });
    expect(created.statusCode).toBe(201);
    expect(typeof (created.json() as { session_id?: unknown }).session_id).toBe("string");

    const bad = await app.inject({ method: "GET", url: "/sessions/not-a-uuid" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: "bad_request" });
  });

  it("does not apply the abuse guard to the static files", async () => {
    const { web } = makeWebDir();
    const app = await start({
      webClientDir: web,
      abuse: { allowedOrigins: ["https://a.example"], rateLimitPerMinute: 1 },
    });
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({
        method: "GET",
        url: "/",
        headers: { origin: "https://evil.example" },
      });
      expect(res.statusCode).toBe(200);
    }
    const post = () =>
      app.inject({
        method: "POST",
        url: "/sessions",
        headers: { "content-type": "application/json", origin: "https://a.example" },
        payload: "{}",
      });
    expect((await post()).statusCode).toBe(201);
    expect((await post()).statusCode).toBe(429);
  });

  it("rejects buildApp for a folder that does not exist and for a folder with no index.html", async () => {
    const { root } = makeWebDir();
    await expect(
      buildApp({ logger: false, voiceMode: "echo", webClientDir: path.join(root, "absent") }),
    ).rejects.toThrow(/WEB_CLIENT_DIR/);

    const noIndex = path.join(root, "no-index");
    mkdirSync(noIndex);
    writeFileSync(path.join(noIndex, "app.js"), "console.log(3);\n", "utf8");
    const rejection = await buildApp({
      logger: false,
      voiceMode: "echo",
      webClientDir: noIndex,
    }).then(
      (app) => {
        apps.push(app);
        return null;
      },
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toContain("WEB_CLIENT_DIR");
    expect((rejection as Error).message).toContain("index.html");
  });

  it("reads WEB_CLIENT_DIR from the environment when the option is not given", async () => {
    const { web } = makeWebDir();
    vi.stubEnv("WEB_CLIENT_DIR", web);
    const app = await start({});
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(Buffer.compare(res.rawPayload, bytesOf(path.join(web, "index.html")))).toBe(0);
  });
});
