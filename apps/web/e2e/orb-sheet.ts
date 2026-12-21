/**
 * Expression sheet of the orb, for design review: one image with each expression of
 * the googly eyes (e2e/orb-sheet.page.ts). It needs no server and no keys: only the
 * Vite dev server and headless Chrome (SwiftShader WebGL).
 * Usage: tsx e2e/orb-sheet.ts <outFile.png>
 */
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("No free port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttpOk(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return;
      }
    } catch {
      // Not ready yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main(): Promise<void> {
  const outFile = path.resolve(process.argv[2] ?? path.join(REPO_ROOT, "handoff/out/ui/orb-sheet.png"));
  await mkdir(path.dirname(outFile), { recursive: true });
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}/e2e/orb-sheet.html`;
  const viteBin = path.join(WEB_ROOT, "node_modules/vite/bin/vite.js");
  const vite = spawn(process.execPath, [viteBin, "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
    cwd: WEB_ROOT,
    stdio: "ignore",
  });
  try {
    await waitForHttpOk(url, 30000);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
      const errors: string[] = [];
      // A page error stops the wait at once, so a broken page does not wait 300 s.
      let failPage: (err: Error) => void = () => undefined;
      const pageFailed = new Promise<never>((_, reject) => {
        failPage = reject;
      });
      // An error before the race starts must not be an unhandled rejection.
      pageFailed.catch(() => undefined);
      page.on("pageerror", (err) => {
        errors.push(`pageerror: ${err.message}`);
        failPage(new Error(`pageerror: ${err.message}`));
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          errors.push(`console.error: ${msg.text()}`);
        }
      });
      await page.goto(url, { waitUntil: "load" });
      await Promise.race([
        page.waitForFunction(() => window.__orbSheet?.done === true, undefined, {
          timeout: 300000,
          polling: 500,
        }),
        pageFailed,
      ]);
      const result = await page.evaluate(() => window.__orbSheet);
      if (result?.error) {
        throw new Error(result.error);
      }
      await page.locator("#sheet canvas").screenshot({ path: outFile });
      console.log(JSON.stringify({ file: outFile, tiles: result?.tiles ?? [], errors }, null, 2));
      if (errors.length > 0) {
        process.exitCode = 1;
      }
    } finally {
      await browser.close();
    }
  } finally {
    vite.kill("SIGTERM");
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
