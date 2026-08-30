import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { runAgent } from "./agent";
import type { Message, Provider, Reply } from "./provider";
import { defineTool, runTool, toolToSchema } from "./tool";
import { evaluateExpression } from "./tools/calculator";

/** Replays a fixed script and records what the loop sent it. */
class ScriptedProvider implements Provider {
  readonly name = "scripted";
  readonly model = "test";
  seen: Message[][] = [];
  private turn = 0;

  constructor(private readonly script: Reply[]) {}

  async complete(messages: Message[]): Promise<Reply> {
    this.seen.push(messages);
    return this.script[this.turn++] ?? { text: "done", calls: [] };
  }
}

const echo = defineTool({
  name: "echo",
  description: "Return the text you pass in.",
  parameters: z.object({ text: z.string().min(1) }),
  handler: ({ text }) => text.toUpperCase(),
});

const boom = defineTool({
  name: "boom",
  description: "Always throws.",
  parameters: z.object({}),
  handler: () => {
    throw new Error("detonated");
  },
});

describe("runTool", () => {
  it("runs a tool and stringifies the result", async () => {
    const r = await runTool([echo], { id: "1", name: "echo", args: { text: "hi" } });
    assert.equal(r.content, "HI");
    assert.equal(r.isError, false);
  });

  it("reports an unknown tool and lists what does exist", async () => {
    const r = await runTool([echo], { id: "1", name: "nope", args: {} });
    assert.equal(r.isError, true);
    // The model needs to be told what it *can* call, or it guesses again.
    assert.match(r.content, /echo/);
  });

  it("names the offending field when arguments fail validation", async () => {
    const r = await runTool([echo], { id: "1", name: "echo", args: { text: 42 } });
    assert.equal(r.isError, true);
    assert.match(r.content, /text/);
  });

  it("turns a thrown tool error into a result instead of propagating it", async () => {
    // The whole point: a throwing tool must not kill the run.
    const r = await runTool([boom], { id: "1", name: "boom", args: {} });
    assert.equal(r.isError, true);
    assert.match(r.content, /detonated/);
  });
});

describe("toolToSchema", () => {
  it("produces a provider-ready schema without the $schema key", () => {
    const schema = toolToSchema(echo);
    assert.equal(schema.name, "echo");
    assert.ok(!("$schema" in schema.parameters));
    assert.equal((schema.parameters as { type?: string }).type, "object");
  });
});

describe("runAgent", () => {
  it("returns immediately when the model answers without tools", async () => {
    const provider = new ScriptedProvider([{ text: "42", calls: [] }]);
    const run = await runAgent("q", { provider, tools: [echo] });
    assert.equal(run.answer, "42");
    assert.equal(run.steps.length, 0);
    assert.equal(run.hitStepLimit, false);
  });

  it("runs a tool, feeds the result back, and finishes", async () => {
    const provider = new ScriptedProvider([
      { text: "checking", calls: [{ id: "c1", name: "echo", args: { text: "hi" } }] },
      { text: "the answer is HI", calls: [] },
    ]);
    const run = await runAgent("q", { provider, tools: [echo] });

    assert.equal(run.answer, "the answer is HI");
    assert.equal(run.steps.length, 1);
    assert.equal(run.steps[0]!.results[0]!.content, "HI");

    // The tool result has to actually reach the model on the second call.
    const secondCall = provider.seen[1]!;
    assert.ok(secondCall.some((m) => m.role === "tool" && m.content === "HI"));
  });

  it("runs independent calls from one turn together", async () => {
    const provider = new ScriptedProvider([
      {
        text: "",
        calls: [
          { id: "a", name: "echo", args: { text: "one" } },
          { id: "b", name: "echo", args: { text: "two" } },
        ],
      },
      { text: "ONE and TWO", calls: [] },
    ]);
    const run = await runAgent("q", { provider, tools: [echo] });
    assert.deepEqual(
      run.steps[0]!.results.map((r) => r.content),
      ["ONE", "TWO"],
    );
  });

  it("keeps going after a tool error so the model can correct itself", async () => {
    const provider = new ScriptedProvider([
      { text: "", calls: [{ id: "c1", name: "echo", args: { text: 42 } }] },
      { text: "", calls: [{ id: "c2", name: "echo", args: { text: "fixed" } }] },
      { text: "recovered", calls: [] },
    ]);
    const run = await runAgent("q", { provider, tools: [echo] });

    assert.equal(run.answer, "recovered");
    assert.equal(run.steps[0]!.results[0]!.isError, true);
    assert.equal(run.steps[1]!.results[0]!.content, "FIXED");
  });

  it("stops at the step budget and still returns an answer", async () => {
    // A model that will never stop calling tools.
    const provider = new ScriptedProvider(
      Array.from({ length: 10 }, () => ({
        text: "again",
        calls: [{ id: "x", name: "echo", args: { text: "loop" } }],
      })),
    );
    const run = await runAgent("q", { provider, tools: [echo], maxSteps: 3 });

    assert.equal(run.steps.length, 3);
    assert.equal(run.hitStepLimit, true);
    assert.ok(run.answer.length > 0, "must still produce an answer, not nothing");
  });

  it("withholds tools on the final forced answer", async () => {
    const provider = new ScriptedProvider(
      Array.from({ length: 5 }, () => ({
        text: "again",
        calls: [{ id: "x", name: "echo", args: { text: "loop" } }],
      })),
    );
    await runAgent("q", { provider, tools: [echo], maxSteps: 2 });

    // Otherwise the "answer now" turn just calls another tool.
    const lastMessages = provider.seen.at(-1)!;
    assert.match(lastMessages.at(-1)!.content, /Step budget reached/);
  });
});

describe("evaluateExpression", () => {
  it("respects operator precedence", () => {
    assert.equal(evaluateExpression("2 + 3 * 4"), 14);
    assert.equal(evaluateExpression("(2 + 3) * 4"), 20);
  });

  it("sums a long list, which is the common real use", () => {
    assert.equal(evaluateExpression("280 + 900 + 120 + 180 + 840 + 450 + 60"), 2830);
  });

  it("treats ^ as right-associative", () => {
    assert.equal(evaluateExpression("2 ^ 3 ^ 2"), 512);
  });

  it("handles unary minus", () => {
    assert.equal(evaluateExpression("-5 + 3"), -2);
    assert.equal(evaluateExpression("10 * -2"), -20);
  });

  it("cleans up floating point dust", () => {
    assert.equal(evaluateExpression("0.1 + 0.2"), 0.3);
  });

  it("rejects anything that is not arithmetic", () => {
    // This string comes from a model, which got it from a web page. It must
    // never reach a JavaScript interpreter.
    assert.throws(() => evaluateExpression("process.exit(1)"), /illegal character/);
    assert.throws(() => evaluateExpression("1; rm -rf /"), /illegal character/);
    assert.throws(() => evaluateExpression("fetch('http://x')"), /illegal character/);
  });

  it("rejects malformed arithmetic", () => {
    assert.throws(() => evaluateExpression("2 +"), /unexpected end/);
    assert.throws(() => evaluateExpression("(2 + 3"), /missing closing/);
    assert.throws(() => evaluateExpression("2 3"), /unexpected token/);
    assert.throws(() => evaluateExpression(""), /empty expression/);
  });

  it("reports division by zero rather than returning Infinity", () => {
    assert.throws(() => evaluateExpression("1 / 0"), /division by zero/);
  });
});
