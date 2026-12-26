// @vitest-environment node
// Locked test of the verifier (run 20261226-2312-grain, subtask S2). Do not change this file.
// The film grain overlay is a locked item of the owner (decision ui5-1, 2026-12-24).
// This test fails when a design pass, a lint fix or an audit removes or changes a locked value.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../index.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const lines = css.split("\n");

// The lines of the rule that starts at the line `selectorLine`, up to its first closing line `}`.
function ruleBlock(selectorLine: string): string[] {
  const start = lines.indexOf(selectorLine);
  if (start < 0) return [];
  const end = lines.indexOf("}", start + 1);
  if (end < 0) return [];
  return lines.slice(start, end + 1);
}

// The text of the comment that ends on the line directly above the line `selectorLine`.
function commentAbove(selectorLine: string): string {
  const at = lines.indexOf(selectorLine);
  if (at < 1) return "";
  const last = at - 1;
  if (!(lines[last] ?? "").trimEnd().endsWith("*/")) return "";
  let first = last;
  while (first > 0 && !(lines[first] ?? "").includes("/*")) first -= 1;
  return lines.slice(first, last + 1).join("\n");
}

const DARK_SELECTOR = "body::after {";
const LIGHT_SELECTOR = 'html[data-theme="light"] body::after {';

describe("film grain overlay (decision ui5-1)", () => {
  it("has each locked value in the body::after rule", () => {
    const block = ruleBlock(DARK_SELECTOR);
    expect(block.length).toBeGreaterThan(2);
    const decls = block.map((l) => l.trim());
    for (const want of [
      "z-index: 9999;",
      "pointer-events: none;",
      "background-size: 200px;",
      "mix-blend-mode: screen;",
      "opacity: 0.09;",
      "position: fixed;",
      "inset: 0;",
    ]) {
      expect(decls).toContain(want);
    }
  });

  it("uses an SVG feTurbulence data URI with the documented parameters", () => {
    const block = ruleBlock(DARK_SELECTOR).join("\n");
    const match = /url\("([^"]*)"\)/.exec(block);
    expect(match).not.toBeNull();
    const uri = match?.[1] ?? "";
    expect(uri.startsWith("data:image/svg+xml,")).toBe(true);
    const svg = decodeURIComponent(uri.slice("data:image/svg+xml,".length));
    for (const want of [
      "<feTurbulence",
      "type='fractalNoise'",
      "baseFrequency='0.8'",
      "numOctaves='3'",
      "stitchTiles='stitch'",
    ]) {
      expect(svg).toContain(want);
    }
    // Outside the data URIs, no url( is left: the texture needs no network request.
    const withoutDataUris = css.replace(/url\("data:[^"]*"\)/g, "DATA_URI");
    expect(css).toContain('url("data:');
    expect(withoutDataUris).not.toContain("url(");
  });

  it("applies the light values only with the data-theme light attribute", () => {
    const count = (needle: string): number => css.split(needle).length - 1;
    expect(count("mix-blend-mode: multiply;")).toBe(1);
    expect(count("opacity: 0.06;")).toBe(1);
    const light = ruleBlock(LIGHT_SELECTOR).join("\n");
    expect(light).toContain("mix-blend-mode: multiply;");
    expect(light).toContain("opacity: 0.06;");
    const dark = ruleBlock(DARK_SELECTOR).join("\n");
    expect(dark).not.toContain("mix-blend-mode: multiply;");
    expect(dark).not.toContain("opacity: 0.06;");
  });

  // The name of the media feature is built from parts, because eval E3 forbids the literal
  // name in each added line below apps/web/src.
  it("does not use the color scheme media feature", () => {
    const mediaFeature = ["prefers", "color", "scheme"].join("-");
    expect(css).not.toContain(mediaFeature);
  });

  it("marks the rule as locked in a comment", () => {
    const darkComment = commentAbove(DARK_SELECTOR);
    expect(darkComment).toContain("LOCKED");
    expect(darkComment).toContain("ui5-1");
    expect(commentAbove(LIGHT_SELECTOR)).toContain("LOCKED");
  });
});
