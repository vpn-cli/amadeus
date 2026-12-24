import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCallerRecordingsDir, resolvePersonasDir, takeCallerOptions } from "./cli-options.js";
import { DEFAULT_PERSONAS_DIR } from "./persona-loader.js";
import { DEFAULT_CALLER_RECORDINGS_DIR } from "./record-replay.js";

const CWD = path.resolve(os.tmpdir(), "amadeus-evals-cli-options");

describe("takeCallerOptions", () => {
  it("takes the 3 caller options out of the command line, and keeps the other arguments in sequence", () => {
    expect(
      takeCallerOptions([
        "run",
        "--personas=p",
        "--dir=d",
        "--caller-recordings=c",
        "--caller-model=m",
        "--report",
      ]),
    ).toEqual({
      personas: "p",
      callerRecordings: "c",
      callerModel: "m",
      problem: null,
      rest: ["run", "--dir=d", "--report"],
    });
  });

  it("gives null for each caller option that the command line does not give", () => {
    expect(takeCallerOptions(["run", "--recordings=r"])).toEqual({
      personas: null,
      callerRecordings: null,
      callerModel: null,
      problem: null,
      rest: ["run", "--recordings=r"],
    });
  });

  it.each([
    [["run", "--personas="], "The --personas option needs a path."],
    [["run", "--caller-recordings="], "The --caller-recordings option needs a path."],
    [["run", "--caller-model="], "The --caller-model option needs a model."],
  ])("gives a problem for %j", (argv, problem) => {
    const taken = takeCallerOptions(argv);

    expect(taken.problem).toBe(problem);
    expect(taken.rest).toEqual(["run"]);
  });

  it("gives the first problem", () => {
    expect(takeCallerOptions(["run", "--caller-model=", "--personas="]).problem).toBe(
      "The --caller-model option needs a model.",
    );
  });

  it("does not take an option with a different name", () => {
    expect(takeCallerOptions(["run", "--personas", "--caller-modelx=m"]).rest).toEqual([
      "run",
      "--personas",
      "--caller-modelx=m",
    ]);
  });
});

describe("resolvePersonasDir", () => {
  it("gives the --personas directory if it is given", () => {
    expect(resolvePersonasDir("p", CWD)).toBe(path.resolve(CWD, "p"));
  });

  it("gives an absolute --personas path with no change", () => {
    const absolute = path.resolve(CWD, "other", "personas");

    expect(resolvePersonasDir(absolute, path.resolve(CWD, "elsewhere"))).toBe(absolute);
  });

  it("gives DEFAULT_PERSONAS_DIR if --personas is not given", () => {
    expect(resolvePersonasDir(null, CWD)).toBe(DEFAULT_PERSONAS_DIR);
  });
});

describe("resolveCallerRecordingsDir", () => {
  it("gives the --caller-recordings directory if it is given", () => {
    expect(resolveCallerRecordingsDir("c", "r/recordings", CWD)).toBe(path.resolve(CWD, "c"));
  });

  it("gives the directory caller-recordings beside the recording directory if only --recordings is given", () => {
    expect(resolveCallerRecordingsDir(null, "r/recordings", CWD)).toBe(path.resolve(CWD, "r", "caller-recordings"));
  });

  it("gives DEFAULT_CALLER_RECORDINGS_DIR if neither is given", () => {
    expect(resolveCallerRecordingsDir(null, null, CWD)).toBe(DEFAULT_CALLER_RECORDINGS_DIR);
  });
});
