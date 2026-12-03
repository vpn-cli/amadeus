import { describe, expect, it } from "vitest";
import {
  cutSpokenToCaption,
  extractKnownIdsFromToolResult,
  formatIdForSpeech,
  toSpokenForm,
} from "./spoken-form.js";

describe("spoken-form normalizer (DESIGN §7.1 G17)", () => {
  it("formats short and long IDs with digit spacing and 3-char grouping", () => {
    expect(formatIdForSpeech("1042")).toBe("1 0 4 2");
    expect(formatIdForSpeech("451289")).toBe("4 5 1, 2 8 9");
    expect(formatIdForSpeech("1234567")).toBe("1 2 3, 4 5 6, 7");
  });

  it("rewrites order/# digits and known IDs without touching times, years, or amounts", () => {
    const res = toSpokenForm(
      "Your order 1042 ships at 3:45 PM in 2026 for $42.50 or $1,250.00.",
      [],
    );
    expect(res.spoken).toBe(
      "Your order 1 0 4 2 ships at 3:45 PM in 2026 for $42.50 or $1,250.00.",
    );

    const hashRes = toSpokenForm("Ticket #451289 updated.", []);
    expect(hashRes.spoken).toBe("Ticket #4 5 1, 2 8 9 updated.");

    const knownRes = toSpokenForm("Reference A982 is ready, 2 items.", [
      "A982",
    ]);
    expect(knownRes.spoken).toBe("Reference A 9 8 2 is ready, 2 items.");
  });

  it("moves barge-in cuts inside an ID span before the ID and trims before it", () => {
    const res = toSpokenForm("Your order 1042 has shipped.");
    // "Your order 1 " = 13 spoken chars lands inside "1 0 4 2" (span 11..18)
    expect(cutSpokenToCaption(res, 13)).toBe("Your order");
    // Cutting at exact end of "1 0 4 2" (index 18, followed by space) keeps the full ID
    expect(cutSpokenToCaption(res, 18)).toBe("Your order 1042");
    // Cutting past the ID maps back cleanly to caption indices
    expect(cutSpokenToCaption(res, 23)).toBe("Your order 1042 has");
    // Cutting inside "#451289" removes partial "#" prefix too
    const hashRes = toSpokenForm("Order #451289 ready.");
    expect(cutSpokenToCaption(hashRes, 11)).toBe("Order");
  });

  it("extracts ID fields recursively from tool results", () => {
    expect(
      extractKnownIdsFromToolResult({
        order_id: "1042",
        items: [{ id: "88" }, { count: 3, trackingId: "TRK9" }],
      }),
    ).toEqual(["1042", "88", "TRK9"]);
  });
});
