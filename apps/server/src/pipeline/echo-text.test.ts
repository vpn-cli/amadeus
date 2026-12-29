import { describe, expect, it } from "vitest";
import {
  callerWords,
  canBeEchoOfWord,
  ECHO_TEXT_WINDOW_MS,
  isEchoText,
  isInEchoWindow,
} from "./echo-text.js";

const ORDER = "Order 1042 is in transit with BlueDart. It should arrive tomorrow by 6 PM.";
const LONG_NO_QUESTION =
  "Your order 451289 has shipped. It is with BlueDart. It should arrive tomorrow by 6 PM.";
const LONG = `${LONG_NO_QUESTION} Do you need more help?`;
const CONFIRM = "You want to cancel order 451289. Say yes to confirm.";
const RETURN_HEARD = "One moment. You can return a product within 10...";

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
    // The echoes of the second live call of 2026-12-29: a short reply, and a number word.
    ["Understood.", "Understood."],
    ["Understood", "Understood. Order 1042 is in transit."],
    ["1 moment. You can return a call.", RETURN_HEARD],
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
    // Short answers of the caller. "Yes." is no echo, also when the agent says only "Yes.".
    ["Stop.", "Understood."],
    ["Yes.", "Yes."],
    ["Okay.", "Okay. Order 1042 is in transit."],
    ["Has it.", ORDER],
    ["1042.", "1042."],
    ["Understood.", ORDER],
    ["In transit.", ORDER],
    ["Correct.", "Order 451289. Correct?"],
    ["Go ahead.", "To cancel it, say: Go ahead. Go ahead."],
    ["I confirm.", "Please say it. I confirm."],
    ["That's right.", "Order 451289. That's right."],
    ["Return it.", "Do you want to keep it? Return it?"],
    // The caller repeats a time or a number to examine it.
    ["Arrive tomorrow by 6 PM.", "It should arrive tomorrow by 6 PM."],
    ["Return a product within 10 days.", "You can return a product within 10 days."],
    // Limit: no text rule can find this echo of "...the next working day.".
    ["Thursdays", "An order before 2 PM leaves the next working day."],
  ])("%j after %j is a user turn", (user, agent) => {
    expect(isEchoText(user, agent)).toBe(false);
  });
});

describe("isEchoText in a call with a known echo", () => {
  const SHIPS = "Your order ships from the warehouse within one working day.";
  // The echo of the live call of 2026-12-29, 17:13. The STT wrote "No" for "Your".
  const HEARD = "No order sheets from the warehouse within 1";

  it.each([
    [HEARD, SHIPS],
    [`${HEARD}.`, `Thank you for the wait. ${SHIPS}`],
    ["Okay order ships from the warehouse within one working day", SHIPS],
  ])("%j after %j is an echo, and a user turn in a call with no echo", (user, agent) => {
    expect(isEchoText(user, agent, true)).toBe(true);
    expect(callerWords(user, agent, true)).toBe("");
    expect(isEchoText(user, agent)).toBe(false);
  });

  it.each([
    ["No.", SHIPS],
    ["No, 1042.", "Do you mean order 1024?"],
    ["No, order 1042.", "Do you mean order 1024?"],
    ["No order 1042", "Do you mean order 1024?"],
    ["Yes.", CONFIRM],
    ["No, do not cancel order 451289.", CONFIRM],
    ["Yes cancel order 451289", CONFIRM],
    // The caller corrects the agent with the words of the agent: a comma or a stop after the answer.
    ["No, order ships from the warehouse within 1 day", SHIPS],
    ["No. Order ships from the warehouse within 1 day.", SHIPS],
    // Another negation, a person, or a question is a sign of the caller, as before.
    ["No order never ships from the warehouse within 1", SHIPS],
    ["No my order ships from the warehouse within 1", SHIPS],
    ["No order ships from the warehouse within 1?", SHIPS],
    // Fewer than 6 shared words.
    ["No delivery failed", "Delivery failed."],
    ["Okay bye", "Goodbye."],
    ["No order ships from the warehouse", SHIPS],
    // The agent asked for an answer, and the STT wrote no comma after it.
    [
      "Yes cancel the order and refund the card",
      "Should I cancel the order and refund the card?",
    ],
    [
      "No change the delivery address to the office",
      "I can change the delivery address to the office. Is that right?",
    ],
    [
      "Yes cancel the order for the red shoes",
      "Say yes to cancel the order for the red shoes.",
    ],
    // The caller says the number of the agent again.
    ["No order 1042 is in transit with BlueDart", "Order 1024 is in transit with BlueDart."],
  ])("%j after %j is a user turn", (user, agent) => {
    expect(isEchoText(user, agent, true)).toBe(false);
  });
});

describe("callerWords", () => {
  it.each([
    // The mixed final of the live call.
    ["Say yes to the Yes.", CONFIRM, "Yes."],
    ["Say yes to confirm. Yes.", CONFIRM, "Yes."],
    ["You want to cancel order 451289 Say yes to the Yes.", CONFIRM, "Yes."],
    ["Say yes to confirm. No, do not cancel it.", CONFIRM, "No, do not cancel it."],
    ["It should arrive tomorrow by 6 PM. Which courier has it?", ORDER, "Which courier has it?"],
    ["Say yes to confirm. I want a refund.", CONFIRM, "I want a refund."],
    ["Order 1042 is in transit with. Tomorrow by 6 PM.", ORDER, "Tomorrow by 6 PM."],
    // The full final is an echo, also when its last sentence has an error.
    ["You want to cancel order 451289. Say yes to confirm.", CONFIRM, ""],
    ["Your order 451289 has shipped. It is with BlueDart. It should arrive by 6.", LONG_NO_QUESTION, ""],
  ])("%j after %j gives %j", (user, agent, expected) => {
    expect(callerWords(user, agent)).toBe(expected);
  });

  it.each([
    ["Yes.", CONFIRM],
    ["Yes. Cancel it.", CONFIRM],
    ["Yes, I want to cancel order 451289.", CONFIRM],
    ["Which courier has it? Tell me.", ORDER],
    ["Stop. It should arrive tomorrow by 6 PM.", ORDER],
    // A name of the agent and "I" start no new sentence.
    ["Order 1042 is in transit with BlueDart today", ORDER],
    // The words of the caller have no sign of a new sentence.
    ["Say yes to the yes.", CONFIRM],
    ["", CONFIRM],
  ])("%j after %j starts with no echo", (user, agent) => {
    expect(callerWords(user, agent)).toBeNull();
  });
});

describe("canBeEchoOfWord", () => {
  // "yes to confirm." has 15 characters of 50 ms. The echo of "yes" starts at the latest 1280 - 750 ms
  // after the end, or 1780 - 750 ms in a call with an echo.
  it.each([
    ["Yes.", CONFIRM, 530, false, true],
    ["Yes.", CONFIRM, 531, false, false],
    ["Yes.", CONFIRM, 1030, true, true],
    ["Yes.", CONFIRM, 1031, true, false],
    ["Yeah.", CONFIRM, 530, false, true],
    ["Oh, yes.", CONFIRM, 530, false, true],
    ["Confirm.", CONFIRM, 880, false, true],
    ["Yes.", "To cancel order 451289, say yes.", 1080, false, true],
    ["Yes.", "To cancel order 451289, say yes.", 1081, false, false],
    // The question of the refusal: the echo of "yes" is over before the caller can answer.
    ["Yes.", "Say yes if you want to cancel order 451289.", 0, true, false],
    ["Definitely.", CONFIRM, 0, true, false],
    ["Um.", CONFIRM, 0, true, false],
    ["", CONFIRM, 0, true, false],
  ])("%j after %j at %i ms, echo in the call %s: %s", (user, agent, startedAfterMs, hasEcho, expected) => {
    expect(canBeEchoOfWord(user, agent, startedAfterMs, hasEcho)).toBe(expected);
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
