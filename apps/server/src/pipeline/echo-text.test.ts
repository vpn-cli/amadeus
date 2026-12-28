import { describe, expect, it } from "vitest";
import { ECHO_TEXT_WINDOW_MS, isEchoText, isInEchoWindow } from "./echo-text.js";

const ORDER = "Order 1042 is in transit with BlueDart. It should arrive tomorrow by 6 PM.";
const LONG_NO_QUESTION =
  "Your order 451289 has shipped. It is with BlueDart. It should arrive tomorrow by 6 PM.";
const LONG = `${LONG_NO_QUESTION} Do you need more help?`;
const CONFIRM = "You want to cancel order 451289. Say yes to confirm.";

describe("isEchoText", () => {
  it.each([
    // The 2 echoes of the live call of 2026-12-29.
    ["I have no information.", "I don't have that information."],
    ["Bye.", "Goodbye."],
    // The same words, one sentence of a reply, small errors of the STT.
    ["I don't have that information.", "I don\u2019t have that information."],
    ["It should arrive tomorrow by 6 PM.", ORDER],
    ["it should arrive tomorrow by 6", ORDER],
    ["Order 1042 is in transit with blue dart", ORDER],
    ["You want to cancel order 451289", CONFIRM],
    ["Say yes to confirm.", CONFIRM],
    ["It should arrive.", "It should arrive..."],
    ["Good bye", "Goodbye."],
    // 2 of 4 sentences.
    ["It should arrive tomorrow by 6 PM. Do you need more help?", LONG],
    // The TTS says the digits of an order ID in groups, and the STT writes them in groups.
    ["Your order 4 5 1 2 8 9 has shipped.", LONG],
    ["Your order 451 289 has shipped.", LONG],
    ["It should arrive tomorrow by 6:00 PM.", LONG],
    ["Goodbye!", "Bye!"],
  ])("%j after %j is an echo", (user, agent) => {
    expect(isEchoText(user, agent)).toBe(true);
  });

  it.each([
    // One or two shared words.
    ["Yes.", CONFIRM],
    ["Yes, confirm.", CONFIRM],
    ["Order 1042.", "Do you mean order 1042?"],
    ["Tomorrow?", ORDER],
    ["BlueDart?", "BlueDart has it."],
    // An answer or a request with words of the agent.
    ["Cancel order 451289.", CONFIRM],
    ["Yes, I want to cancel order 451289.", CONFIRM],
    ["I mean order 1042.", "Do you mean order 1042?"],
    ["No, order 1089.", "Do you mean order 1042?"],
    ["Order 1089 is in transit?", "Order 1042 is in transit."],
    ["What information do you have?", "I don't have that information."],
    ["When will it arrive?", "It should arrive tomorrow by 6 PM."],
    ["Will it arrive tomorrow by 6 PM or later in the week?", ORDER],
    // The caller answers with nearly all the words of the agent.
    ["I want to cancel order 451289.", CONFIRM],
    ["Yes to confirm.", CONFIRM],
    ["I want a refund.", "Do you want a refund?"],
    ["It should not arrive tomorrow.", "It should arrive tomorrow."],
    ["Should it arrive tomorrow by 6 PM?", LONG_NO_QUESTION],
    // The caller speaks directly before or after the echo.
    ["Wait! Your order has shipped.", "Your order has shipped."],
    ["Your order has shipped today", "Your order has shipped."],
    ["Stop. It should arrive tomorrow by 6 PM.", ORDER],
    // A goodbye of the caller.
    ["Bye.", "It should arrive tomorrow by 6 PM."],
    ["Bye.", "You are welcome. Goodbye."],
    ["Okay bye.", "Goodbye."],
    ["Thanks, bye.", "Goodbye."],
    ["", "Goodbye."],
    ["Bye.", ""],
  ])("%j after %j is a user turn", (user, agent) => {
    expect(isEchoText(user, agent)).toBe(false);
  });
});

describe("isInEchoWindow", () => {
  it("is true from the start of the agent audio to 1500 ms after its end", () => {
    expect(ECHO_TEXT_WINDOW_MS).toBe(1500);
    expect(isInEchoWindow(9_000, 10_000)).toBe(true);
    expect(isInEchoWindow(11_500, 10_000)).toBe(true);
    expect(isInEchoWindow(11_501, 10_000)).toBe(false);
  });
});
