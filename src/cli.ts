import { existsSync } from "node:fs";
import path from "node:path";
import { runAgent } from "./agent";
import { createProvider, ReplayProvider, type Provider, type Reply } from "./provider";
import { tools } from "./tools";

/**
 *   npm run ask -- "your question"      needs an API key
 *   npm run demo                        replays a recording, no key needed
 */

for (const file of [".env.local", ".env"]) {
  const full = path.resolve(process.cwd(), file);
  if (existsSync(full)) {
    try {
      process.loadEnvFile(full);
    } catch {
      // Unreadable env file is not worth failing the run over.
    }
  }
}

/**
 * A recorded run of the demo question against Gemini.
 *
 * This is a transcript, not a model. It exists so the repo does something
 * visible with no API key, and it is labelled as a recording everywhere it is
 * printed, because a canned demo presented as a live one is a lie.
 */
const RECORDED: Reply[] = [
  {
    text: "I need the Lahore orders before I can total them.",
    calls: [{ id: "c1", name: "search_orders", args: { city: "Lahore" } }],
  },
  {
    text: "Seven orders. Summing their totals.",
    calls: [
      {
        id: "c2",
        name: "calculate",
        args: { expression: "280 + 900 + 120 + 180 + 840 + 450 + 60" },
      },
    ],
  },
  {
    text: "Customers in Lahore spent 2830 in total, across 7 orders.",
    calls: [],
  },
];

const question = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!question) {
  console.error('\n  usage: npm run ask -- "how much did customers in Lahore spend?"\n');
  process.exit(1);
}

let provider: Provider;
const replaying = process.env["LLM_PROVIDER"] === "replay";

if (replaying) {
  provider = new ReplayProvider(RECORDED);
  console.log("\n  [replaying a recorded transcript, no model is being called]");
} else {
  provider = createProvider();
}

console.log(`\n  provider: ${provider.name}:${provider.model}`);
console.log(`  question: ${question}\n`);

const run = await runAgent(question, {
  provider,
  tools,
  maxSteps: 6,
  onStep: (step) => {
    if (step.thought) console.log(`  ${step.index + 1}. ${step.thought}`);
    for (let i = 0; i < step.calls.length; i++) {
      const call = step.calls[i]!;
      const result = step.results[i];
      const mark = result?.isError ? "✗" : "→";
      console.log(`     ${mark} ${call.name}(${JSON.stringify(call.args)})`);
      console.log(`       ${(result?.content ?? "").slice(0, 150).replace(/\s+/g, " ")}`);
    }
  },
});

console.log(`\n  answer: ${run.answer}`);
console.log(
  `  (${run.steps.length} step${run.steps.length === 1 ? "" : "s"}, ` +
    `${run.steps.reduce((n, s) => n + s.calls.length, 0)} tool calls` +
    `${run.hitStepLimit ? ", hit the step limit" : ""})\n`,
);
