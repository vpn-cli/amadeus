import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { encodePcm16Wav } from "@amadeus/audio";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";

const SECRET_MARKER = "SECRET-CALLREC-MARKER-7f1c";
const RECORD_PATHS = ["/record", "/record/mic.wav", "/record/agent.wav"] as const;

const apps: FastifyInstance[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) {
    await app.close();
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function ramp(length: number, seed: number): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = ((seed * 131 + i * 17) % 60000) - 30000;
  }
  return out;
}

interface RecordFiles {
  readonly base: string;
  readonly dir: string;
  readonly id: string;
  readonly mic: Uint8Array;
  readonly agent: Uint8Array;
  readonly json: Uint8Array;
}

/** Makes `<base>/rec` with the 3 files of one session. Writes no file if `withJson` is false for the JSON file. */
async function makeRecord(options: { readonly withJson?: boolean } = {}): Promise<RecordFiles> {
  const base = await mkdtemp(path.join(os.tmpdir(), "callrec-routes-"));
  dirs.push(base);
  const dir = path.join(base, "rec");
  await mkdir(dir, { recursive: true });
  const id = randomUUID();
  const mic = encodePcm16Wav(ramp(1600, 1), 16000);
  const agent = encodePcm16Wav(ramp(2400, 2), 24000);
  const json = new TextEncoder().encode(
    JSON.stringify(
      {
        version: 1,
        session_id: id,
        status: "complete",
        stop_reason: null,
        end_reason: "user_end_call",
        mic: { file: `${id}.mic.wav`, sample_rate: 16000, channels: 1, bytes: 3200, duration_ms: 100 },
        agent: { file: `${id}.agent.wav`, sample_rate: 24000, channels: 1, bytes: 4800, duration_ms: 100 },
        turns: [
          {
            turn_id: 1,
            mic: { start_ms: 0, end_ms: 100 },
            agent: { start_ms: 0, end_ms: 100 },
            played_ms: 60,
            interrupted: true,
          },
        ],
      },
      null,
      2,
    ) + "\n",
  );
  await writeFile(path.join(dir, `${id}.mic.wav`), mic);
  await writeFile(path.join(dir, `${id}.agent.wav`), agent);
  if (options.withJson !== false) {
    await writeFile(path.join(dir, `${id}.json`), json);
  }
  return { base, dir, id, mic, agent, json };
}

async function makeApp(callRecord?: { readonly enabled: boolean; readonly dir: string }) {
  const app = await buildApp({
    logger: false,
    ...(callRecord !== undefined ? { callRecord } : {}),
  });
  apps.push(app);
  return app;
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) {
    out[name] = (await readFile(path.join(dir, name))).toString("base64");
  }
  return out;
}

describe("call record routes", () => {
  it("gives the manifest and the two WAV files of a session", async () => {
    const rec = await makeRecord();
    const app = await makeApp({ enabled: true, dir: rec.dir });

    const manifest = await app.inject({ method: "GET", url: `/sessions/${rec.id}/record` });
    expect(manifest.statusCode).toBe(200);
    expect(String(manifest.headers["content-type"])).toMatch(/^application\/json/);
    expect(new Uint8Array(manifest.rawPayload)).toEqual(rec.json);
    expect(manifest.json()).toEqual(JSON.parse(new TextDecoder().decode(rec.json)));

    const mic = await app.inject({ method: "GET", url: `/sessions/${rec.id}/record/mic.wav` });
    expect(mic.statusCode).toBe(200);
    expect(String(mic.headers["content-type"])).toMatch(/^audio\/wav/);
    expect(new Uint8Array(mic.rawPayload)).toEqual(rec.mic);

    const agent = await app.inject({ method: "GET", url: `/sessions/${rec.id}/record/agent.wav` });
    expect(agent.statusCode).toBe(200);
    expect(String(agent.headers["content-type"])).toMatch(/^audio\/wav/);
    expect(new Uint8Array(agent.rawPayload)).toEqual(rec.agent);

    // With no callRecord option, buildApp reads CALL_RECORD and CALL_RECORD_DIR when it is called.
    vi.stubEnv("CALL_RECORD", "on");
    vi.stubEnv("CALL_RECORD_DIR", rec.dir);
    const fromEnv = await makeApp();
    const viaEnv = await fromEnv.inject({ method: "GET", url: `/sessions/${rec.id}/record/mic.wav` });
    expect(viaEnv.statusCode).toBe(200);
    expect(new Uint8Array(viaEnv.rawPayload)).toEqual(rec.mic);
  });

  it("gives 400 for a malformed session ID", async () => {
    const rec = await makeRecord();
    const app = await makeApp({ enabled: true, dir: rec.dir });
    const ids = [
      "not-a-uuid",
      "..%2F..%2Fpackage.json",
      "12345",
      `${rec.id}-x`,
      rec.id.slice(0, -1),
    ];
    for (const id of ids) {
      for (const p of RECORD_PATHS) {
        const res = await app.inject({ method: "GET", url: `/sessions/${id}${p}` });
        expect(res.statusCode, `GET /sessions/${id}${p}`).toBe(400);
        expect(res.json()).toEqual({ error: "bad_request", message: "Malformed session id" });
      }
    }
  });

  it("gives 404 for an unknown session ID", async () => {
    const rec = await makeRecord();
    const app = await makeApp({ enabled: true, dir: rec.dir });
    const unknown = randomUUID();
    for (const p of RECORD_PATHS) {
      const res = await app.inject({ method: "GET", url: `/sessions/${unknown}${p}` });
      expect(res.statusCode, `GET /sessions/<unknown>${p}`).toBe(404);
      expect(res.json()).toEqual({ error: "not_found", message: "Call record not found" });
    }

    // A session that has an ID from POST /sessions but no call has no record.
    const created = await app.inject({ method: "POST", url: "/sessions", payload: {} });
    expect(created.statusCode).toBe(201);
    const noCall = (created.json() as { session_id: string }).session_id;
    for (const p of RECORD_PATHS) {
      const res = await app.inject({ method: "GET", url: `/sessions/${noCall}${p}` });
      expect(res.statusCode, `GET /sessions/<no call>${p}`).toBe(404);
    }
  });

  it("gives 404 for a different file name and never reads outside the record folder", async () => {
    const rec = await makeRecord();
    const secretId = "11111111-1111-4111-8111-111111111111";
    // Files with the marker text in the parent of the record folder.
    for (const name of [
      "secret.wav",
      "secret.json",
      "secret.mic.wav",
      `${secretId}.mic.wav`,
      `${secretId}.agent.wav`,
      `${secretId}.json`,
    ]) {
      await writeFile(path.join(rec.base, name), `RIFF${SECRET_MARKER}`);
    }
    const app = await makeApp({ enabled: true, dir: rec.dir });

    const exact404 = [
      `/sessions/${rec.id}/record/..%2Fsecret.wav`,
      `/sessions/${rec.id}/record/${rec.id}.json`,
      `/sessions/${rec.id}/record/${rec.id}.mic.wav`,
      `/sessions/${rec.id}/record/%2e%2e%2fsecret.wav`,
      `/sessions/${rec.id}/record/..%5Csecret.wav`,
      `/sessions/${rec.id}/record/..%2F${secretId}.mic.wav`,
      `/sessions/${rec.id}/record/${encodeURIComponent(path.join(rec.base, "secret.wav"))}`,
      `/sessions/${rec.id}/record/mic.wav.tmp`,
      `/sessions/${rec.id}/record/secret.wav`,
    ];
    for (const url of exact404) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, `GET ${url}`).toBe(404);
      expect(res.body).not.toContain(SECRET_MARKER);
    }

    const refused = [
      `/sessions/${rec.id}/record/../secret.wav`,
      `/sessions/..%2Fsecret/record`,
      `/sessions/..%2Fsecret/record/mic.wav`,
      `/sessions/%2e%2e%2fsecret/record/mic.wav`,
      `/sessions/..%5Csecret/record/mic.wav`,
      `/sessions/..%2F${secretId}/record`,
      `/sessions/..%2F${secretId}/record/mic.wav`,
      `/sessions/..%5C${secretId}/record/agent.wav`,
      `/sessions/${encodeURIComponent(path.join(rec.base, secretId))}/record/mic.wav`,
      `/sessions/${encodeURIComponent(path.join(rec.base, "secret"))}/record`,
      `/sessions/${rec.id}%2F..%2F..%2Fsecret/record/mic.wav`,
      `/sessions/../secret/record/mic.wav`,
    ];
    for (const url of refused) {
      const res = await app.inject({ method: "GET", url });
      expect([400, 404], `GET ${url} gave ${res.statusCode}`).toContain(res.statusCode);
      expect(res.body).not.toContain(SECRET_MARKER);
    }
  });

  it("gives 404 for the WAV files while the JSON file does not exist", async () => {
    const rec = await makeRecord({ withJson: false });
    const app = await makeApp({ enabled: true, dir: rec.dir });
    for (const p of RECORD_PATHS) {
      const res = await app.inject({ method: "GET", url: `/sessions/${rec.id}${p}` });
      expect(res.statusCode, `GET /sessions/<id>${p}`).toBe(404);
      expect(res.json()).toEqual({ error: "not_found", message: "Call record not found" });
    }
  });

  it("gives 404 when the record is off", async () => {
    const rec = await makeRecord();
    const off = await makeApp({ enabled: false, dir: rec.dir });
    for (const p of RECORD_PATHS) {
      const res = await off.inject({ method: "GET", url: `/sessions/${rec.id}${p}` });
      expect(res.statusCode, `GET /sessions/<id>${p}`).toBe(404);
      expect(new Uint8Array(res.rawPayload)).not.toEqual(rec.mic);
      expect(new Uint8Array(res.rawPayload)).not.toEqual(rec.agent);
      expect(new Uint8Array(res.rawPayload)).not.toEqual(rec.json);
    }

    // The default (an empty CALL_RECORD) and CALL_RECORD=off give no route.
    for (const value of ["", "off"]) {
      vi.stubEnv("CALL_RECORD", value);
      vi.stubEnv("CALL_RECORD_DIR", rec.dir);
      const app = await makeApp();
      for (const p of RECORD_PATHS) {
        const res = await app.inject({ method: "GET", url: `/sessions/${rec.id}${p}` });
        expect(res.statusCode, `CALL_RECORD=${value}: GET /sessions/<id>${p}`).toBe(404);
      }
    }
  });

  it("has no route that writes", async () => {
    const rec = await makeRecord();
    const app = await makeApp({ enabled: true, dir: rec.dir });
    const before = await snapshot(rec.dir);
    for (const method of ["DELETE", "PUT", "POST", "PATCH"] as const) {
      for (const p of RECORD_PATHS) {
        const res = await app.inject({
          method,
          url: `/sessions/${rec.id}${p}`,
          payload: { x: 1 },
        });
        expect(res.statusCode, `${method} /sessions/<id>${p}`).toBeGreaterThanOrEqual(400);
        expect(res.statusCode, `${method} /sessions/<id>${p}`).toBeLessThan(500);
      }
    }
    expect(await snapshot(rec.dir)).toEqual(before);
  });
});
