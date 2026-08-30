import { z } from "zod";

/**
 * A tool is a name, a description, a Zod schema, and a function.
 *
 * The schema does three jobs from one definition: it becomes the JSON Schema
 * the model is shown, it validates the arguments the model sends back, and it
 * types the handler. Writing those three by hand is how they drift, and when
 * they drift the model is being told about a tool that no longer exists.
 */

export type Tool<S extends z.ZodType = z.ZodType> = {
  name: string;
  /** The model picks tools by reading this. Say when to use it, not just what it does. */
  description: string;
  parameters: S;
  handler: (args: z.infer<S>) => Promise<unknown> | unknown;
};

export function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool<S> {
  return tool;
}

/** The shape every major provider expects for a function/tool declaration. */
export type ToolSchema = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export function toolToSchema(tool: Tool): ToolSchema {
  const json = z.toJSONSchema(tool.parameters, { io: "input" }) as Record<string, unknown>;
  // Providers reject the $schema key, and it carries no information the model
  // can use, so it is stripped rather than passed through.
  delete json["$schema"];
  return { name: tool.name, description: tool.description, parameters: json };
}

export type ToolCall = { id: string; name: string; args: unknown };

export type ToolResult = {
  id: string;
  name: string;
  /** Always a string: this goes back into the conversation as text. */
  content: string;
  isError: boolean;
};

/**
 * Run one tool call and always return a result, never throw.
 *
 * This is the single most important decision in the file. A tool that throws
 * kills the run. A tool that returns its error as text gives the model a chance
 * to read the message and try something else, which is usually what a competent
 * person would do with the same information. Most "the agent got stuck" bugs
 * are really "the error never reached the model".
 */
export async function runTool(tools: Tool[], call: ToolCall): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === call.name);

  if (!tool) {
    const available = tools.map((t) => t.name).join(", ");
    return {
      id: call.id,
      name: call.name,
      content: `No tool named "${call.name}". Available tools: ${available}.`,
      isError: true,
    };
  }

  const parsed = tool.parameters.safeParse(call.args);
  if (!parsed.success) {
    // Naming the offending fields is what lets the model self-correct on the
    // next turn instead of repeating the same malformed call.
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return {
      id: call.id,
      name: call.name,
      content: `Invalid arguments for ${call.name}. ${issues}`,
      isError: true,
    };
  }

  try {
    const output = await tool.handler(parsed.data);
    return {
      id: call.id,
      name: call.name,
      content: typeof output === "string" ? output : JSON.stringify(output),
      isError: false,
    };
  } catch (err) {
    return {
      id: call.id,
      name: call.name,
      content: `${call.name} failed: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }
}
