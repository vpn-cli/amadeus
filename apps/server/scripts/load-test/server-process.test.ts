// Locked test of subtask S4 (run 20261224-0930-loadtest). The verifier wrote it before the code.
// It tests the pure parts only. It starts no process and no server.
import { describe, expect, it } from "vitest";
import { SERVER_ENV_FIXED, affinityCommands, buildServerEnv, parseAffinityReadback } from "./server-process.js";

describe("SERVER_ENV_FIXED", () => {
  it("has exactly the 18 fixed server variables", () => {
    expect(SERVER_ENV_FIXED).toEqual({
      VOICE_MODE: "agent",
      VOICE_ADAPTERS: "fake",
      VAD_PROVIDER: "silero",
      STT_PROVIDER: "fake",
      LLM_PROVIDER: "fake",
      TTS_PROVIDER: "fake",
      TTS_VOICE: "",
      HOST: "127.0.0.1",
      LOG_LEVEL: "warn",
      OTEL_TRACES_EXPORTER: "none",
      ALLOWED_ORIGINS: "",
      RATE_LIMIT_PER_MINUTE: "",
      MAX_CONCURRENT_SESSIONS: "",
      DAILY_CALL_LIMIT: "",
      TRUSTED_PROXY_HOPS: "",
      SHUTDOWN_DRAIN_MS: "",
      SESSION_CONNECT_TTL_MS: "",
      SESSION_DATA_TTL_MS: "",
    });
    expect(Object.keys(SERVER_ENV_FIXED)).toHaveLength(18);
  });
});

describe("buildServerEnv", () => {
  const env = buildServerEnv(
    {
      PATH: "x",
      GROQ_API_KEY: "k",
      GROQ_API_KEY_2: "k2",
      DEEPGRAM_API_KEY: "d",
      GITHUB_TOKEN: "t",
      db_password: "p",
      My_Secret_Value: "s",
      VOICE_ADAPTERS: "real",
      FOO: undefined,
    },
    4321,
    "C:/tmp/load.db",
  );

  it("keeps the other variables and sets the fixed values, the port and the database path", () => {
    expect(env.PATH).toBe("x");
    expect(env.VOICE_ADAPTERS).toBe("fake");
    expect(env.VAD_PROVIDER).toBe("silero");
    expect(env.VOICE_MODE).toBe("agent");
    expect(env.PORT).toBe("4321");
    expect(env.DATABASE_PATH).toBe("C:/tmp/load.db");
    for (const [key, value] of Object.entries(SERVER_ENV_FIXED)) expect(env[key], key).toBe(value);
  });

  it("removes each key, token, secret and password, and each variable with no value", () => {
    for (const key of ["GROQ_API_KEY", "GROQ_API_KEY_2", "DEEPGRAM_API_KEY", "GITHUB_TOKEN", "db_password", "My_Secret_Value", "FOO"]) {
      expect(Object.keys(env), key).not.toContain(key);
    }
  });
});

describe("affinityCommands", () => {
  it("gives one PowerShell command on win32", () => {
    expect(affinityCommands("win32", 1234, 0)).toEqual([
      {
        file: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$p = Get-Process -Id 1234; $p.ProcessorAffinity = [IntPtr]1; (Get-Process -Id 1234).ProcessorAffinity.ToInt64()",
        ],
      },
    ]);
    const third = affinityCommands("win32", 1234, 3);
    expect(third?.[0]?.args.at(-1)).toBe(
      "$p = Get-Process -Id 1234; $p.ProcessorAffinity = [IntPtr]8; (Get-Process -Id 1234).ProcessorAffinity.ToInt64()",
    );
    expect(affinityCommands("win32", 99, 30)?.[0]?.args.at(-1)).toContain("[IntPtr]1073741824");
  });

  it("gives 2 taskset commands on linux", () => {
    expect(affinityCommands("linux", 1234, 2)).toEqual([
      { file: "taskset", args: ["-a", "-cp", "2", "1234"] },
      { file: "taskset", args: ["-cp", "1234"] },
    ]);
  });

  it("gives null on other platforms", () => {
    expect(affinityCommands("darwin", 1234, 0)).toBeNull();
  });

  it("throws a RangeError for a processor index out of range", () => {
    for (const cpuIndex of [-1, 31, 1.5]) expect(() => affinityCommands("win32", 1234, cpuIndex), String(cpuIndex)).toThrow(RangeError);
  });
});

describe("parseAffinityReadback", () => {
  it("reads the mask on win32", () => {
    expect(parseAffinityReadback("win32", "1\r\n", 0)).toBe(true);
    expect(parseAffinityReadback("win32", "65535\r\n", 0)).toBe(false);
    expect(parseAffinityReadback("win32", "8", 3)).toBe(true);
  });

  it("reads the affinity list on linux", () => {
    expect(parseAffinityReadback("linux", "pid 1234's current affinity list: 2\n", 2)).toBe(true);
    expect(parseAffinityReadback("linux", "pid 1234's current affinity list: 0-15\n", 2)).toBe(false);
  });

  it("gives false on other platforms", () => {
    expect(parseAffinityReadback("darwin", "", 0)).toBe(false);
  });
});
