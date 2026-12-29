# Action tool with spoken confirmation

This document tells how the action tool works, how to enable it and how it is tested. It also tells what is not done.

## What it does

The tool `cancel_order` lets the agent do one action on an order: it cancels the order.
The server code stops the action unless the agent said the order ID again and the caller then said yes.
A pure function, the guard, makes this decision before the tool runs.

This is the action tool of Phase 4 ([ROADMAP.md](ROADMAP.md) section 8).
The action tool is off by default.

The code is in `apps/server/src/tools/cancel-order.ts`, `apps/server/src/tools/confirmation.ts` and `apps/server/src/tools/registry.ts`.

## The action

The roadmap does not name the action. The selected action is `cancel_order`.
It changes an order with the status `processing` to the status `cancelled`.

Reasons for this choice:

- A cancel is a clear change of state. A test can read the status before and after the action.
- One seeded order, 451289, has the status `processing`. Thus a call can cancel it.
- The 2 other seeded orders, 1042 (`in_transit`) and 1089 (`delivered`), show the refusal by status.

The change is in the memory of one call. Each call gets its own tool executor with its own copy of the seeded orders.
A new call starts with the seeded orders again. The seeded data of the server does not change.
In the same call, `get_order_status` then gives the status `cancelled` for 451289.

## Guard

The guard is the pure function `checkSpokenConfirmation` in `apps/server/src/tools/confirmation.ts`.
It has no I/O, no timer, no clock, no random value and no environment value.

The guard has 4 inputs:

- `orderId`: the order ID of the tool call.
- `previousAgentReply`: the agent reply of the turn before, or null.
- `userText`: the user text of this turn.
- `mayBeEcho`: true when the user text can have words of the agent. The default is false.

The guard does the checks in this fixed sequence. The first check that fails gives the reason of the refusal.

1. The reply must ask for a confirmation. It must have a word that starts with "cancel" and the word "yes". If not, the reason is `no_question`. A null reply or a reply of only spaces also gives `no_question`.
2. The reply must name the order ID as a full token. If not, the reason is `order_id_not_in_question`.
3. The user text must be a yes. If not, the reason is `not_yes`. If `mayBeEcho` is true and the text has the word "yes" and no negation, the reason is `echo_in_answer`.
4. `mayBeEcho` must not be true. If it is true, the reason is `echo_in_answer`.

If the 4 checks pass, the decision is `{ allowed: true }`. Else the decision is `{ allowed: false, reason }`.

The guard compares the order ID in a clean form (`confirmationOrderId`).
It removes the spaces at the start and the end, then 1 `#` at the start, then each space, hyphen and dash.
The comparison with the reply does not use the case of the letters.
The guard also finds an order ID that the agent spoke digit by digit, for example "4 5 1, 2 8 9".
An order ID that is part of a longer number does not match. Thus 451289 does not match 4512890.

The yes rule (`isSpokenYes`) has these steps:

1. It changes the user text to lower case and splits it into tokens. A token has only the letters a-z, the digits 0-9 and an apostrophe.
2. It removes the filler words (`YES_FILLER_WORDS`, 9 words): um, uh, er, erm, ah, oh, hmm, mm and well.
3. The first tokens must be a start entry (`YES_STARTS`, 15 entries). Examples are yes, yeah, yep, sure, correct, confirm, go ahead and I confirm.
4. Each token after the start must be a tail word (`YES_TAIL_WORDS`, 27 words) or an ID token. Examples of tail words are please, cancel, it, order, thanks and right.
5. An ID token is a token of only digits, or a token that is equal to the order ID. If the text has ID tokens, together they must make the order ID.

Examples of a yes for order 451289, from the table test:

- `Yes, please.`
- `Yeah, go ahead.`
- `Um, yes.`
- `Yes, cancel order 451289.`
- `Yes, 451 289.`

Examples of a no for order 451289, from the table test. Each one gives `not_yes`:

- `No.`
- `Yeah, no.`
- `Yes, but not now.`
- `Okay.`
- `Yes, I do.`
- `Yes, cancel order 1042.`

## Tool results

The tool result is an object with the keys `cancelled`, `order_id`, `status` and `message`. Some statuses have 1 more key.

| `status` | `cancelled` | More key | When |
| --- | --- | --- | --- |
| `cancelled` | true | `item` | The guard permits the action, and the order has the status `processing`. |
| `confirmation_required` | false | `reason` | The guard refuses. The tool does not run, and the order data does not change. |
| `not_found` | false | none | The guard permits the action, but the order ID is not in the data. |
| `not_cancellable` | false | `order_status` | The guard permits the action, but the order has the status `in_transit` or `delivered`. |
| `already_cancelled` | false | none | The guard permits the action, but the order has the status `cancelled`. |

The `reason` of `confirmation_required` is `no_question`, `order_id_not_in_question`, `not_yes` or `echo_in_answer`.
The `message` tells the LLM to ask for the confirmation. It has 3 texts. These are the texts for order 451289.

For the reason `not_yes`:

> Order 451289 is not cancelled, because the user did not say yes. Tell the user that the order is not cancelled. If the user wants to cancel it, say the order ID 451289 again and ask the user to say yes.

For the reason `echo_in_answer`:

> Order 451289 is not cancelled yet, because you did not hear the answer of the user clearly. Do not say that the order stays. Say that you did not hear the answer clearly, then ask again in this form: "You want to cancel order 451289. Say yes to confirm."

A loudspeaker can give the word "yes" of the question back to the microphone. Thus the guard refuses each yes that can be an echo (rule G38 in [DESIGN.md](DESIGN.md#7-barge-in-history--spoken-form-normalization)).
The next yes with no echo confirms the action.

For the reasons `no_question` and `order_id_not_in_question`:

> Order 451289 is not cancelled. First say the order ID 451289 again and ask the user to say yes to cancel it. Call cancel_order again only after the user says yes.

The guard runs before the tool. Thus an order ID that is not in the data also gets `confirmation_required` when the guard refuses.
Wrong arguments, wrong JSON and an aborted signal make the call reject. Then the order data does not change.

No result has a key `id`, `*_id` or `*Id` other than `order_id`.
Reason: `extractKnownIdsFromToolResult` in `apps/server/src/pipeline/spoken-form.ts` reads each such key as an order ID.

## Runtime

The runtime gets the guard inputs. `ToolContext` does not change: it has `sessionId`, `timezone` and `signal`, as on main.

The function `runTools` in `apps/server/src/runtime/executors/tools.ts` does these steps:

1. It examines the tool executor. A confirming tool executor has the methods `requiresConfirmation` and `executeWithConfirmation`.
2. If a tool call of the turn needs a confirmation, it reads the 2 texts of the turn and `turnMayBeEcho` 1 time.
3. The agent reply is the last message of `ctx.turnStore.getLlmHistory()`. It counts only if it is an assistant message with text and with no tool calls. If an interrupted reply stops in a sentence, this message has the cut words only if the heard text passes `replyAsksToCancel` (rule G35 in [DESIGN.md](DESIGN.md#9-provider-connection-lifecycle-decided)). If the heard text does not pass, the guard refuses with `no_question`, as before that rule.
4. The user text is `turnUserText` of the session state.
5. For a call of `cancel_order`, it calls `executeWithConfirmation` with the tool context, the 2 texts and `mayBeEcho`.
6. For a call of `search_help`, it calls `executeWithUserText` with the tool context and the user text. See [help-search.md](help-search.md).
7. For each other tool call, it calls `execute`, as on main.

`AppToolExecutor` in `apps/server/src/tools/registry.ts` does the checks of main first: abort, unknown tool, JSON and schema.
Then it runs the guard. If the guard permits the action, the tool runs. If the guard refuses, the tool does not run.
A plain `execute` call of `cancel_order` gives no question and no yes to the guard. Thus it always gets `confirmation_required`.

The tool gets the AbortSignal of the turn in the tool context. If the signal is aborted, the call rejects and does not cancel.
The tool runs in the tool stage that exists. Thus no new pipeline stage and no new mark in `apps/server/src/metrics/turn-timer.ts` are necessary.

## Config

The server reads 1 environment variable. `.env.example` lists it with no value.

| Variable | Permitted values | Default |
| --- | --- | --- |
| `ACTION_TOOL` | `on` or `off` | `off` |

The default is off. Reason: the tool changes the tool list and the system prompt, and then the eval recordings are out of date.
See [ADR 0005](adr/0005-evals-record-replay.md). With `ACTION_TOOL=on`, the eval recordings of main do not match.

A variable with no value, or with only spaces, gets the default.
A wrong value stops the server start with an error that names `ACTION_TOOL`. An example of a wrong value is `ACTION_TOOL=yes`.

The tool is active only with a real LLM provider. With the fake LLM, the server keeps the default tools and the default system prompt.
Then it writes the warn log line `action_tool_needs_real_llm`.
With `ACTION_TOOL=on` and a real LLM, the server writes the log line `action_tool_on` at the start.
This line gives the tool name, the prompt version and the tool schema version.

When the tool is on, the system prompt gets 1 action paragraph after an empty line.
The paragraph tells the model to say the order ID again and to ask the user to say yes.
With `HELP_SEARCH=on` also, both tools and both paragraphs are present. The help paragraph comes first.

The default of `HELP_SEARCH` comes from `PROMPT_VERSION` (see docs/help-search.md). `PROMPT_VERSION` has no value by default, so the server uses `voice-v4`.
With `voice-v4`, `HELP_SEARCH` is on by default, and `HELP_SEARCH=off` still turns it off. With `voice-v3.3`, `HELP_SEARCH` is off by default.

The table below is for `PROMPT_VERSION=voice-v3.3`. The session record gets the 2 version labels of this table.

| `HELP_SEARCH` | `ACTION_TOOL` | Prompt label | Tool label | Tools |
| --- | --- | --- | --- | --- |
| off | off | `voice-v3.3` | `tools-v4` | `get_order_status` |
| on | off | `voice-v3.3+help-v1` | `tools-v4+help-v1` | `get_order_status`, `search_help` |
| off | on | `voice-v3.3+action-v1` | `tools-v4+action-v1` | `get_order_status`, `cancel_order` |
| on | on | `voice-v3.3+help-v1+action-v1` | `tools-v4+help-v1+action-v1` | `get_order_status`, `search_help`, `cancel_order` |

With `PROMPT_VERSION=voice-v4`, the labels have `voice-v4`, `tools-v5`, `help-v2` and `action-v2` in place of the labels above.
For example, `HELP_SEARCH=on` and `ACTION_TOOL=on` give `voice-v4+help-v2+action-v2` and `tools-v5+help-v2+action-v2`.

With `PROMPT_VERSION=voice-v3.3` and no `HELP_SEARCH` or `ACTION_TOOL` value, the tool definitions and the system prompt are byte-identical to the base commit.
The test `apps/server/src/adapters/factory.action.test.ts` shows this with the SHA-256 values of main.
This branch does not change the SHA-256 tests of the help search, `apps/server/src/adapters/factory.help.test.ts` and `apps/server/src/tools/search-help.test.ts`.

## Tests

No test needs an API key. No test makes a network call. The LLM turns are scripted with `FakeLlmAdapter`.

- `apps/server/src/tools/confirmation.test.ts`: the table test of the guard, with 76 rows in 5 groups. The groups are forms of yes (30), forms of no (24) and a different order ID (6). The other groups are a yes with no question before (9) and a user text that only claims a confirmation (7).
- `apps/server/src/tools/cancel-order.test.ts`: the tool, the 5 statuses, the guard before the tool and the own data of each executor.
- `apps/server/src/tools/cancel-order.turn.test.ts`: 8 tests with scripted turns. They show 0 actions without a confirmation and 1 action after a confirmation.
- `apps/server/src/tools/action-config.test.ts`: the values of `ACTION_TOOL`.
- `apps/server/src/adapters/factory.action.test.ts`: the default config, the tool on, the fake LLM and both features on.
- `apps/server/src/pipeline/prompt.action.test.ts`: the action paragraph and the prompt labels.

Run the tests from the repo root:

`pnpm -C apps/server exec vitest run src/tools/confirmation.test.ts src/tools/cancel-order.test.ts src/tools/cancel-order.turn.test.ts src/tools/action-config.test.ts src/adapters/factory.action.test.ts src/pipeline/prompt.action.test.ts`

The files with the end `.verify.test.ts` hold more checks of the same code. The full suite of the server runs them too.

## Licence

This feature adds no third-party component, no model, no service and no new dependency.
The code is part of this repo and has the licence of the repo. It uses only the dependencies that the repo already has.
The feature costs nothing.

## Limits

- The guard finds words (the order ID, cancel and yes). It does not find the intent of the caller.
- The yes rule is for English only.
- `Okay` or `Right` alone is not a yes. The guard refuses it with `not_yes`.
- The guard reads the text that the caller heard. A barge-in can cut the question before the order ID or the word yes. Then the guard refuses.
- The guard reads the last message of the LLM history. If a turn between the question and the yes is not in the LLM history, the guard reads the question before that turn. Examples are the fallback clip and a stopped turn.
- If the LLM reply after a successful cancel is cut 2 times (rule G34 in [DESIGN.md](DESIGN.md#9-provider-connection-lifecycle-decided)), the caller hears the agent error clip. The clip does not say that the order is cancelled. A clip with a different text needs a new audio file, and a live TTS request makes that file.
- The data change lives in one call. A new call starts with the seeded orders.
- `get_order_status` does not remove spaces inside an order ID, but `cancel_order` does. `get_order_status` removes only 1 `#` at the start and the spaces at the start and the end.

## Not done

- A recording of the eval set `agent-tools`. The set has the scenarios for the action tool, see [packages/evals/README.md](../packages/evals/README.md). The live record run waits for Vipin.
- A live call with the tool. It is a human step.
- A real order system, and order data that stays after the call.
- A change of the default. The action tool stays off by default.
- A special display of the tool in the web client.

## Human steps

These steps need a person. An agent must not do them.

The live call with `ACTION_TOOL=on` is a human step. Reason: it needs real provider keys, and a person must speak and listen.
No live call with the tool was done for this task.

Steps of the live call:

1. Set `ACTION_TOOL=on` and `VOICE_ADAPTERS=real` in `.env` at the repo root.
2. From the repo root, start the app with pnpm dev.
3. Open the web client and start a call.
4. Ask to cancel order 451289. When the agent asks for a confirmation, say no.
5. Ask again to cancel order 451289. When the agent asks for a confirmation, say yes.
6. Ask to cancel order 1042. When the agent asks for a confirmation, say yes. Listen: the agent must say that the order cannot be cancelled.
7. Read `GET /sessions/<session id>`. Find the `cancel_order` tool calls and their results.
