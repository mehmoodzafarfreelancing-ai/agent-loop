# agent-loop

A minimal LLM tool-calling agent, written to be read. Typed tools, a loop with a
step budget, tool errors handed back to the model instead of thrown, and an eval
that scores both correctness and how many steps it took.

About 700 lines. One dependency (Zod). Node 22+.

```bash
npm install
npm run demo     # replays a recorded run, no API key needed
```

```
  [replaying a recorded transcript, no model is being called]

  question: What did customers in Lahore spend in total?

  1. I need the Lahore orders before I can total them.
     → search_orders({"city":"Lahore"})
       {"count":7,"orders":[{"id":"ORD-1008", ...
  2. Seven orders. Summing their totals.
     → calculate({"expression":"280 + 900 + 120 + 180 + 840 + 450 + 60"})
       {"result":2830}

  answer: Customers in Lahore spent 2830 in total, across 7 orders.
  (2 steps, 2 tool calls)
```

With a key, the same thing runs live:

```bash
cp .env.example .env.local     # add GEMINI_API_KEY
npm run ask -- "which city has the highest total order value?"
npm run eval
```

## The loop

This is the entire idea:

> Ask the model. If it asked for tools, run them, append the results, ask again.
> Stop when it answers in words instead of tool calls, or when the step budget
> runs out.

Everything that makes agents hard lives in the guard rails around that.

### Tools are one definition, not three

A tool is a name, a description, a Zod schema, and a function. The schema
becomes the JSON Schema shown to the model, validates the arguments that come
back, and types the handler.

```ts
const searchOrders = defineTool({
  name: "search_orders",
  description: "Find orders matching any combination of filters. Use this first for any question about who bought what.",
  parameters: z.object({
    city: z.string().optional().describe("City name, case-insensitive"),
    status: z.enum(["shipped", "pending", "cancelled"]).optional(),
  }),
  handler: async (args) => { /* args is typed */ },
});
```

Written by hand, those three drift. When they drift, the model is being told
about a tool that no longer exists.

### Tool errors go back to the model, never up the stack

This is the most important decision in the repo.

A tool that throws kills the run. A tool that returns its error as text gives
the model a chance to read the message and try something else, which is what a
competent person would do with the same information.

```
✗ search_orders({"city": 42})
  Invalid arguments for search_orders. city: Expected string, received number.
```

The model reads that, fixes the argument, and carries on. Most "the agent got
stuck" bugs are really "the error never reached the model". Three cases are
handled the same way: unknown tool name (the reply lists the real ones),
arguments that fail validation (the reply names the field), and a handler that
throws.

### A step budget, and a real answer when it runs out

Without a cap, a confused agent loops until the bill arrives. With a naive cap,
it returns nothing after burning six calls, which is worse.

So when the budget is spent, the loop asks once more **with the tools withheld**
and the instruction to answer from what it has. Withholding matters. Leave the
tools attached and the model just calls another one.

### Independent calls run together

When a model issues two tool calls in one turn it has already decided they do
not depend on each other, so running them serially is only slower.

### One interface, several providers

Gemini wants `functionDeclarations` and `functionResponse` parts. OpenAI-shaped
APIs want `tools` and a `tool` role. Both are translated into one shape in
`src/provider.ts`, so the loop never learns which vendor it is talking to.

Supported: Gemini, Groq, OpenRouter. All three have usable free tiers.

## The calculator is not `eval()`

`src/tools/calculator.ts` is a hand-written recursive descent parser over a tiny
grammar.

The expression string comes from a language model, which means it comes from
whatever was in the model's context, which may be a web page someone else wrote.
Passing that to `eval()` or `new Function()` is remote code execution with extra
steps. "The model probably would not" is not a security control.

```ts
evaluateExpression("2 + 3 * 4")        // 14
evaluateExpression("2 ^ 3 ^ 2")        // 512, right-associative
evaluateExpression("0.1 + 0.2")        // 0.3, dust removed
evaluateExpression("process.exit(1)")  // throws: illegal character "p"
```

## Evaluation

```bash
npm run eval                 # all tasks
npm run eval -- city-total   # one task
```

Nine tasks over a bundled orders dataset. Every expected value in
[`evals/tasks.json`](evals/tasks.json) was computed from the data rather than
typed by hand, because an eval whose answer key is guessed measures the person
who wrote it.

Two things are scored, not one:

- **Correct.** Does the final answer contain the right value. Commas are
  stripped first, so `2,830` and `2830` both pass.
- **Within budget.** Did it get there in the expected number of steps. Correct in
  nine steps is a different result from correct in two, and only one of them is
  affordable to run at scale.

The task worth pointing at is `refusal`:

> "What was the total revenue in Dubai?"

There is no Dubai in the data. Passing means saying so. Confidently inventing a
number is the worst thing a tool-using agent can do, because it looks exactly
like the correct answers, and an eval that only measures accuracy on answerable
questions will never catch it.

## Tests

```bash
npm test        # 19 tests
npm run typecheck
```

The loop is tested against a scripted provider, so every path is exercised
without spending a token: single-turn answers, tool result reaching the model on
the next call, parallel calls, recovery after a tool error, hitting the step
limit, and tools being withheld on the forced final answer. The calculator has
its own set, including the injection attempts.

## Deliberately not included

- **No streaming.** It would make the loop harder to read for no gain in a CLI.
- **No memory or persistence.** Each run is independent. Conversation history is
  a different concern and a different repo.
- **No planner or reflection step.** Those help on long horizons and mostly add
  latency and cost on short ones. The step budget is the honest version of the
  same safety property.
- **No sub-agents.** One loop, one model, a flat list of tools.

## Layout

```
src/
  tool.ts               defineTool, schema conversion, runTool
  agent.ts              the loop
  provider.ts           Gemini, OpenAI-compatible, replay
  tools/index.ts        the orders toolset
  tools/calculator.ts   safe arithmetic
  eval.ts               scoring
data/orders.json        30 rows, the demo dataset
evals/tasks.json        9 tasks with computed answers
```
