import { Buffer } from "node:buffer";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, type BuildAppOptions } from "../app.js";
import { contentTypeFor, indexWebClientDir } from "./web-client.js";

const IMMUTABLE = "public, max-age=31536000, immutable";
// The "\u00e9" is 2 bytes in UTF-8, so the size in bytes is not the length in characters.
const INDEX_HTML = "<!doctype html><title>Amadeus \u00e9</title><div id=\"root\"></div>\n";
const ASSET_JS = "console.log(1);\n";
const WASM_BYTES = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0x80]);
const ONNX_BYTES = Buffer.from([0x08, 0x07, 0xc3, 0x28]);

const ABUSE_ENV = [
  "WEB_CLIENT_DIR",
  "DATABASE_PATH",
  "ALLOWED_ORIGINS",
  "RATE_LIMIT_PER_MINUTE",
  "MAX_CONCURRENT_SESSIONS",
  "DAILY_CALL_LIMIT",
  "TRUSTED_PROXY_HOPS",
] as const;

describe("contentTypeFor", () => {
  it.each([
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
    ["a.JPEG", "image/jpeg"],
    ["a.webp", "image/webp"],
    ["a.gif", "image/gif"],
    ["a.ico", "image/x-icon"],
    ["a.woff", "font/woff"],
    ["a.woff2", "font/woff2"],
    ["a.wasm", "application/wasm"],
    ["model.onnx", "application/octet-stream"],
    ["LICENSE", "application/octet-stream"],
  ])("contentTypeFor(%s) is %s", (name, expected) => {
    expect(contentTypeFor(name)).toBe(expected);
  });
});

describe("the built web client", () => {
  const apps: FastifyInstance[] = [];
  const tmpDirs: string[] = [];

  beforeEach(() => {
    for (const name of ABUSE_ENV) {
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

  /** Makes <tmp>/web (the built web client) and <tmp>/secret.txt outside it. */
  function makeWebDir(): { readonly root: string; readonly web: string } {
    const root = mkdtempSync(path.join(os.tmpdir(), "amadeus-web-client-"));
    tmpDirs.push(root);
    const web = path.join(root, "web");
    mkdirSync(path.join(web, "assets"), { recursive: true });
    mkdirSync(path.join(web, "vad"), { recursive: true });
    mkdirSync(path.join(web, ".hidden"), { recursive: true });
    writeFileSync(path.join(web, "index.html"), INDEX_HTML, "utf8");
    writeFileSync(path.join(web, "assets", "index-abc123.js"), ASSET_JS, "utf8");
    writeFileSync(path.join(web, "vad", "ort.wasm"), WASM_BYTES);
    writeFileSync(path.join(web, "vad", "model.onnx"), ONNX_BYTES);
    writeFileSync(path.join(web, ".env"), "KEY_FOR_TEST=1\n", "utf8");
    writeFileSync(path.join(web, ".hidden", "x.txt"), "hidden\n", "utf8");
    writeFileSync(path.join(root, "secret.txt"), "outside\n", "utf8");
    return { root, web };
  }

  async function start(options: BuildAppOptions): Promise<FastifyInstance> {
    const app = await buildApp({ logger: false, voiceMode: "echo", ...options });
    apps.push(app);
    return app;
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
    expect(Buffer.compare(res.rawPayload, readFileSync(file))).toBe(0);
  }

  function expectNotFound(res: LightMyRequestResponse): void {
    expect(res.statusCode).toBe(404);
    expect(String(res.headers["content-type"])).toMatch(/^application\/json/);
    expect(res.json()).toMatchObject({ statusCode: 404 });
  }

  describe("indexWebClientDir", () => {
    it("gives URL paths with \"/\", sizes in bytes, types and cache rules", () => {
      const { web } = makeWebDir();
      const files = indexWebClientDir(web);
      expect([...files.keys()].sort()).toEqual([
        "/assets/index-abc123.js",
        "/index.html",
        "/vad/model.onnx",
        "/vad/ort.wasm",
      ]);
      const index = files.get("/index.html");
      expect(index).toMatchObject({
        urlPath: "/index.html",
        size: Buffer.byteLength(INDEX_HTML, "utf8"),
        contentType: "text/html; charset=utf-8",
        cacheControl: "no-cache",
      });
      expect(path.isAbsolute(index?.filePath ?? "")).toBe(true);
      expect(files.get("/assets/index-abc123.js")?.cacheControl).toBe(IMMUTABLE);
      expect(files.get("/vad/ort.wasm")?.cacheControl).toBe("no-cache");
      expect(files.get("/vad/ort.wasm")?.size).toBe(WASM_BYTES.length);
    });

    it("does not follow a symbolic link to a folder", () => {
      const { root, web } = makeWebDir();
      const outside = path.join(root, "outside");
      mkdirSync(outside);
      writeFileSync(path.join(outside, "linked.txt"), "linked\n", "utf8");
      // "junction" needs no special right on Windows. Other systems ignore the type.
      symlinkSync(outside, path.join(web, "link"), "junction");
      const files = indexWebClientDir(web);
      expect(files.has("/link/linked.txt")).toBe(false);
    });

    it("throws for an absent folder, for a file and for a folder with no index.html", () => {
      const { root, web } = makeWebDir();
      const absent = path.join(root, "absent");
      expect(() => indexWebClientDir(absent)).toThrow(/WEB_CLIENT_DIR.*absent/);
      expect(() => indexWebClientDir(path.join(root, "secret.txt"))).toThrow(/WEB_CLIENT_DIR/);
      // index.html only below a subfolder is not sufficient.
      rmSync(path.join(web, "index.html"));
      writeFileSync(path.join(web, "vad", "index.html"), INDEX_HTML, "utf8");
      expect(() => indexWebClientDir(web)).toThrow(/WEB_CLIENT_DIR.*index\.html/);
    });
  });

  describe("buildApp with webClientDir", () => {
    it("gives no static file when webClientDir is null", async () => {
      const app = await start({ webClientDir: null });
      expectNotFound(await app.inject({ method: "GET", url: "/" }));
      expectNotFound(await app.inject({ method: "GET", url: "/index.html" }));
    });

    it("gives no static file when WEB_CLIENT_DIR is empty and the option is not given", async () => {
      vi.stubEnv("WEB_CLIENT_DIR", "");
      const app = await start({});
      expectNotFound(await app.inject({ method: "GET", url: "/" }));
    });

    it("reads WEB_CLIENT_DIR from the environment when the option is not given", async () => {
      const { web } = makeWebDir();
      vi.stubEnv("WEB_CLIENT_DIR", web);
      const app = await start({});
      expectFile(
        await app.inject({ method: "GET", url: "/" }),
        path.join(web, "index.html"),
        "text/html; charset=utf-8",
        "no-cache",
      );
    });

    it("gives index.html for /, /index.html and /?processing=off", async () => {
      const { web } = makeWebDir();
      const app = await start({ webClientDir: web });
      for (const url of ["/", "/index.html", "/?processing=off"]) {
        expectFile(
          await app.inject({ method: "GET", url }),
          path.join(web, "index.html"),
          "text/html; charset=utf-8",
          "no-cache",
        );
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
      expectFile(
        await app.inject({ method: "GET", url: "/vad/model.onnx" }),
        path.join(web, "vad", "model.onnx"),
        "application/octet-stream",
        "no-cache",
      );
    });

    it("decodes the percent codes of the path", async () => {
      const { web } = makeWebDir();
      writeFileSync(path.join(web, "a b.txt"), "space\n", "utf8");
      const app = await start({ webClientDir: web });
      expectFile(
        await app.inject({ method: "GET", url: "/a%20b.txt" }),
        path.join(web, "a b.txt"),
        "text/plain; charset=utf-8",
        "no-cache",
      );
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
        "/assets/..%2f..%2fsecret.txt",
        "/%2e%2e%2f%2e%2e%2fsecret.txt",
        "/..\\secret.txt",
        "/assets",
        "/assets/",
        "/nope.js",
      ];
      for (const url of urls) {
        const res = await app.inject({ method: "GET", url });
        expect({ url, status: res.statusCode }).toEqual({ url, status: 404 });
        expectNotFound(res);
        expect(res.body).not.toContain("outside");
        expect(res.body).not.toContain("KEY_FOR_TEST");
      }
    });

    it("gives 404 for a file that was added to the folder after the start", async () => {
      const { web } = makeWebDir();
      const app = await start({ webClientDir: web });
      writeFileSync(path.join(web, "late.js"), ASSET_JS, "utf8");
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
      expectNotFound(await app.inject({ method: "POST", url: "/" }));
    });

    it("keeps the API routes when the folder has a file healthz", async () => {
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
      writeFileSync(path.join(noIndex, "app.js"), ASSET_JS, "utf8");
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
  });
});
