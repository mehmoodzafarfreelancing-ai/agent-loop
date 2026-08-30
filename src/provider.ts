import type { ToolCall, ToolSchema } from "./tool";

/**
 * One interface, several providers.
 *
 * Every provider speaks a slightly different dialect of tool calling. Gemini
 * wants `functionDeclarations` and `functionResponse` parts. OpenAI-compatible
 * APIs want `tools` and a `tool` role. Translating both into one shape here
 * means the agent loop never learns which vendor it is talking to, and swapping
 * providers is a config change.
 */

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; calls?: ToolCall[] }
  | { role: "tool"; content: string; toolCallId: string; name: string };

export type Reply = { text: string; calls: ToolCall[] };

export interface Provider {
  readonly name: string;
  readonly model: string;
  complete(messages: Message[], tools: ToolSchema[]): Promise<Reply>;
}

const env = (k: string) => {
  const v = process.env[k]?.trim();
  return v && v.length > 0 ? v : undefined;
};

/** Google AI Studio. The most generous free tier at the time of writing. */
export class GeminiProvider implements Provider {
  readonly name = "gemini";
  readonly model = env("GEMINI_MODEL") ?? "gemini-2.0-flash";

  async complete(messages: Message[], tools: ToolSchema[]): Promise<Reply> {
    const system = messages.find((m) => m.role === "system");

    const contents = messages
      .filter((m) => m.role !== "system")
      .map((m) => {
        if (m.role === "tool") {
          return {
            role: "user",
            parts: [{ functionResponse: { name: m.name, response: { result: m.content } } }],
          };
        }
        if (m.role === "assistant") {
          const parts: Record<string, unknown>[] = [];
          if (m.content) parts.push({ text: m.content });
          for (const c of m.calls ?? []) parts.push({ functionCall: { name: c.name, args: c.args } });
          return { role: "model", parts: parts.length ? parts : [{ text: "" }] };
        }
        return { role: "user", parts: [{ text: m.content }] };
      });

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${env("GEMINI_API_KEY")}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(system ? { systemInstruction: { parts: [{ text: system.content }] } } : {}),
          contents,
          ...(tools.length
            ? { tools: [{ functionDeclarations: tools }], toolConfig: { functionCallingConfig: { mode: "AUTO" } } }
            : {}),
          generationConfig: { temperature: 0 },
        }),
        signal: AbortSignal.timeout(60_000),
      },
    );

    if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);

    type Res = {
      candidates?: { content?: { parts?: { text?: string; functionCall?: { name: string; args: unknown } }[] } }[];
    };
    const parts = ((await res.json()) as Res).candidates?.[0]?.content?.parts ?? [];

    return {
      text: parts.map((p) => p.text ?? "").join(""),
      calls: parts
        .filter((p) => p.functionCall)
        .map((p, i) => ({ id: `call_${i}`, name: p.functionCall!.name, args: p.functionCall!.args })),
    };
  }
}

/** Covers Groq and OpenRouter, which both speak the OpenAI chat dialect. */
export class OpenAiCompatibleProvider implements Provider {
  constructor(
    readonly name: string,
    readonly model: string,
    private readonly endpoint: string,
    private readonly apiKey: string | undefined,
  ) {}

  async complete(messages: Message[], tools: ToolSchema[]): Promise<Reply> {
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        messages: messages.map((m) => {
          if (m.role === "tool") {
            return { role: "tool", content: m.content, tool_call_id: m.toolCallId };
          }
          if (m.role === "assistant" && m.calls?.length) {
            return {
              role: "assistant",
              content: m.content || null,
              tool_calls: m.calls.map((c) => ({
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.args) },
              })),
            };
          }
          return { role: m.role, content: m.content };
        }),
        ...(tools.length
          ? { tools: tools.map((t) => ({ type: "function", function: t })), tool_choice: "auto" }
          : {}),
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!res.ok) throw new Error(`${this.name} ${res.status}: ${(await res.text()).slice(0, 300)}`);

    type Res = {
      choices?: {
        message?: {
          content?: string | null;
          tool_calls?: { id: string; function: { name: string; arguments: string } }[];
        };
      }[];
    };
    const message = ((await res.json()) as Res).choices?.[0]?.message;

    return {
      text: message?.content ?? "",
      calls: (message?.tool_calls ?? []).map((c) => ({
        id: c.id,
        name: c.function.name,
        // Arguments arrive as a JSON *string*. A model that emits malformed JSON
        // here would otherwise crash the loop, so it is passed through as-is and
        // the tool's Zod schema rejects it with a message the model can read.
        args: safeParse(c.function.arguments),
      })),
    };
  }
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return { __unparsable: raw };
  }
}

/**
 * Replays a recorded run. Used by `npm run demo` so the repo does something
 * visible with no API key.
 *
 * This is a recording, not a model. It is labelled as one everywhere it is
 * used, because a canned demo presented as a live one is a lie.
 */
export class ReplayProvider implements Provider {
  readonly name = "replay";
  readonly model = "recorded-transcript";
  private turn = 0;

  constructor(private readonly script: Reply[]) {}

  async complete(): Promise<Reply> {
    const reply = this.script[this.turn++];
    if (!reply) throw new Error("replay script ran out of turns");
    return reply;
  }
}

export function createProvider(): Provider {
  const forced = env("LLM_PROVIDER");

  if (forced === "gemini" || (!forced && env("GEMINI_API_KEY"))) return new GeminiProvider();

  if (forced === "groq" || (!forced && env("GROQ_API_KEY"))) {
    return new OpenAiCompatibleProvider(
      "groq",
      env("GROQ_MODEL") ?? "llama-3.3-70b-versatile",
      "https://api.groq.com/openai/v1/chat/completions",
      env("GROQ_API_KEY"),
    );
  }

  if (forced === "openrouter" || (!forced && env("OPENROUTER_API_KEY"))) {
    return new OpenAiCompatibleProvider(
      "openrouter",
      env("OPENROUTER_MODEL") ?? "meta-llama/llama-3.3-70b-instruct:free",
      "https://openrouter.ai/api/v1/chat/completions",
      env("OPENROUTER_API_KEY"),
    );
  }

  throw new Error(
    "No LLM provider configured. Set GEMINI_API_KEY (or GROQ_API_KEY / OPENROUTER_API_KEY) in .env.local, " +
      "or run `npm run demo` to replay a recorded transcript with no key.",
  );
}
