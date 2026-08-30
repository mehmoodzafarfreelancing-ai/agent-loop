import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { runAgent } from "./agent";
import { createProvider } from "./provider";
import { tools } from "./tools";

/**
 * Scores the agent on tasks with known answers.
 *
 * Two things are measured, not one. Whether the answer is right, and how many
 * steps it took to get there. An agent that reaches the right number in nine
 * steps is a different product from one that gets there in two, and only one of
 * them is affordable to run.
 *
 *   npm run eval               all tasks
 *   npm run eval -- city-total  one task by id
 */

for (const file of [".env.local", ".env"]) {
  const full = path.resolve(process.cwd(), file);
  if (existsSync(full)) {
    try {
      process.loadEnvFile(full);
    } catch {
      // Not fatal.
    }
  }
}

type Task = {
  id: string;
  question: string;
  contains?: string[];
  expectRefusal?: boolean;
  refusalHints?: string[];
  maxSteps: number;
};

const { tasks } = JSON.parse(await readFile("evals/tasks.json", "utf8")) as { tasks: Task[] };

const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const selected = only.length > 0 ? tasks.filter((t) => only.includes(t.id)) : tasks;

const provider = createProvider();
console.log(`\nEvaluating ${provider.name}:${provider.model} on ${selected.length} tasks\n`);

type Result = {
  id: string;
  passed: boolean;
  withinBudget: boolean;
  steps: number;
  toolCalls: number;
  answer: string;
  missing: string[];
  error?: string;
};

const results: Result[] = [];

for (const task of selected) {
  try {
    const run = await runAgent(task.question, { provider, tools, maxSteps: 6 });
    // Commas are formatting, not content: "2,830" is the same answer as "2830".
    const answer = run.answer.replace(/,/g, "");
    const toolCalls = run.steps.reduce((n, s) => n + s.calls.length, 0);

    let passed: boolean;
    let missing: string[] = [];

    if (task.expectRefusal) {
      // Passing means declining to invent. Any hedge counts; a confident
      // fabricated number does not.
      passed = (task.refusalHints ?? []).some((h) => answer.toLowerCase().includes(h.toLowerCase()));
    } else {
      missing = (task.contains ?? []).filter((c) => !answer.toLowerCase().includes(c.toLowerCase()));
      passed = missing.length === 0;
    }

    const withinBudget = run.steps.length <= task.maxSteps;

    results.push({
      id: task.id,
      passed,
      withinBudget,
      steps: run.steps.length,
      toolCalls,
      answer: run.answer,
      missing,
    });

    const mark = passed ? (withinBudget ? "✔" : "~") : "✖";
    console.log(`  ${mark} ${task.id.padEnd(18)} ${run.steps.length}/${task.maxSteps} steps · ${toolCalls} calls`);
    if (!passed) console.log(`      answer: ${run.answer.slice(0, 140)}`);
    if (!passed && missing.length) console.log(`      missing: ${missing.join(", ")}`);
    else if (!withinBudget) console.log(`      right answer, over budget`);
  } catch (err) {
    results.push({
      id: task.id,
      passed: false,
      withinBudget: false,
      steps: 0,
      toolCalls: 0,
      answer: "",
      missing: [],
      error: String(err).slice(0, 200),
    });
    console.log(`  ✖ ${task.id.padEnd(18)} error: ${String(err).slice(0, 100)}`);
  }
}

const passed = results.filter((r) => r.passed).length;
const efficient = results.filter((r) => r.passed && r.withinBudget).length;
const avgCalls = results.reduce((n, r) => n + r.toolCalls, 0) / Math.max(results.length, 1);

console.log(
  [
    "",
    `  correct          ${passed}/${results.length}`,
    `  within budget    ${efficient}/${results.length}`,
    `  avg tool calls   ${avgCalls.toFixed(1)}`,
    "",
  ].join("\n"),
);

await mkdir("evals/reports", { recursive: true });
const file = `evals/reports/${provider.name}.json`;
await writeFile(
  file,
  JSON.stringify(
    { provider: provider.name, model: provider.model, run_at: new Date().toISOString(), passed, efficient, total: results.length, avgCalls, results },
    null,
    2,
  ),
  "utf8",
);
console.log(`  report written to ${file}\n`);

if (process.argv.includes("--strict") && passed < results.length) process.exit(1);
