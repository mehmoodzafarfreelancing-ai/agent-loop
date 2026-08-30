import type { Provider, Message } from "./provider";
import { runTool, toolToSchema, type Tool, type ToolCall } from "./tool";

/**
 * The agent loop.
 *
 * Ask the model. If it asked for tools, run them, append the results, ask
 * again. Stop when it answers in words instead of tool calls, or when the step
 * budget runs out.
 *
 * That is genuinely the whole idea. Everything that makes agents hard lives in
 * the three guard rails around it: a step budget, tool errors returned rather
 * than thrown, and a transcript you can read afterwards.
 */

export type AgentOptions = {
  provider: Provider;
  tools: Tool[];
  system?: string;
  /** Hard cap on model calls. Without one, a confused agent loops until the bill arrives. */
  maxSteps?: number;
  /** Called after each step. Useful for a live log, not required. */
  onStep?: (step: AgentStep) => void;
};

export type AgentStep = {
  index: number;
  thought: string;
  calls: ToolCall[];
  results: { name: string; content: string; isError: boolean }[];
};

export type AgentRun = {
  answer: string;
  steps: AgentStep[];
  messages: Message[];
  /** True when the budget ran out before the model gave a final answer. */
  hitStepLimit: boolean;
};

const DEFAULT_SYSTEM = `You are a careful assistant that answers questions using the tools provided.

Rules:
- Use a tool whenever the answer depends on data you were not given. Do not guess.
- You may call several tools in one turn when they do not depend on each other.
- If a tool returns an error, read it and correct the call. Do not repeat the same failing call.
- When you have enough information, answer in plain text. State the number or fact directly.
- If the tools cannot answer the question, say so plainly rather than inventing an answer.`;

export async function runAgent(question: string, opts: AgentOptions): Promise<AgentRun> {
  const maxSteps = opts.maxSteps ?? 6;
  const schemas = opts.tools.map(toolToSchema);

  const messages: Message[] = [
    { role: "system", content: opts.system ?? DEFAULT_SYSTEM },
    { role: "user", content: question },
  ];

  const steps: AgentStep[] = [];

  for (let index = 0; index < maxSteps; index++) {
    const reply = await opts.provider.complete(messages, schemas);

    // No tool calls means the model is answering. That is the exit condition.
    if (reply.calls.length === 0) {
      messages.push({ role: "assistant", content: reply.text });
      return { answer: reply.text.trim(), steps, messages, hitStepLimit: false };
    }

    messages.push({ role: "assistant", content: reply.text, calls: reply.calls });

    // Independent calls run together. The model decided they do not depend on
    // each other by issuing them in one turn, so serialising would only be slower.
    const results = await Promise.all(opts.tools.length ? reply.calls.map((c) => runTool(opts.tools, c)) : []);

    for (const result of results) {
      messages.push({
        role: "tool",
        content: result.content,
        toolCallId: result.id,
        name: result.name,
      });
    }

    const step: AgentStep = {
      index,
      thought: reply.text.trim(),
      calls: reply.calls,
      results: results.map((r) => ({ name: r.name, content: r.content, isError: r.isError })),
    };
    steps.push(step);
    opts.onStep?.(step);
  }

  // Budget exhausted. Ask once more with tools withheld, so the run ends with
  // the model's best answer from what it gathered rather than with nothing.
  const final = await opts.provider.complete(
    [...messages, { role: "user", content: "Step budget reached. Answer now using only what you have gathered." }],
    [],
  );

  return { answer: final.text.trim(), steps, messages, hitStepLimit: true };
}
