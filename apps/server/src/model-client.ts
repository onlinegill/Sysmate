import type { ToolCall } from "@sysmate/contracts";

export type ModelMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: WireToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type ToolDefinition = {
  type: "function";
  function: { name: string; description: string; parameters: object };
};

type WireToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type ModelEvent =
  | { type: "text"; text: string }
  | { type: "done"; toolCalls: ToolCall[]; inputTokens: number | null; outputTokens: number | null };

export class ModelError extends Error {}

/** The data URL for a screenshot. PNG and JPEG are both used, so sniff the format instead of assuming. */
export const imageDataUrl = (image: Buffer): string => {
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const mime = image.length >= 8 && image.subarray(0, 8).equals(pngMagic) ? "image/png" : "image/jpeg";
  return `data:${mime};base64,${image.toString("base64")}`;
};

type StreamChunk = {
  choices?: {
    delta?: {
      content?: string | null;
      tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
};

export class ModelClient {
  constructor(
    private readonly baseUrl: () => string,
    private readonly apiKey: () => string | undefined,
  ) {}

  private headers(): Record<string, string> {
    const key = this.apiKey();
    return { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) };
  }

  async listModels(): Promise<string[]> {
    const response = await fetch(`${this.baseUrl()}/models`, {
      headers: this.headers(),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new ModelError(`The model server did not list its models (${response.status}).`);
    const body = (await response.json()) as { data?: { id?: unknown }[] };
    return (body.data ?? []).flatMap((model) => (typeof model.id === "string" ? [model.id] : []));
  }

  async *stream(
    model: string,
    messages: ModelMessage[],
    tools: ToolDefinition[],
    signal: AbortSignal,
  ): AsyncGenerator<ModelEvent> {
    const response = await fetch(`${this.baseUrl()}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      redirect: "error",
      signal,
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(tools.length ? { tools } : {}),
      }),
    });
    if (!response.ok || !response.body) {
      throw new ModelError(`The model server answered with status ${response.status}.`);
    }

    const calls = new Map<number, ToolCall>();
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;

    for await (const data of serverSentData(response.body)) {
      if (data === "[DONE]") break;
      const chunk = JSON.parse(data) as StreamChunk;
      if (chunk.usage) {
        inputTokens = chunk.usage.prompt_tokens ?? null;
        outputTokens = chunk.usage.completion_tokens ?? null;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.content) yield { type: "text", text: delta.content };
      for (const part of delta?.tool_calls ?? []) {
        const call = calls.get(part.index) ?? { id: "", name: "", arguments: "" };
        call.id = part.id ?? call.id;
        call.name += part.function?.name ?? "";
        call.arguments += part.function?.arguments ?? "";
        calls.set(part.index, call);
      }
    }
    yield { type: "done", toolCalls: [...calls.values()], inputTokens, outputTokens };
  }

  /** Reads a line out loud. Returns the audio bytes and the type the server sent them as. */
  async speech(model: string, input: string, voice: string): Promise<{ data: Buffer; mime: string }> {
    const response = await fetch(`${this.baseUrl()}/audio/speech`, {
      method: "POST",
      headers: this.headers(),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({ model, input, voice, response_format: "mp3" }),
    });
    if (!response.ok) throw new ModelError(`The voice server answered with status ${response.status}.`);
    const data = Buffer.from(await response.arrayBuffer());
    if (!data.length) throw new ModelError("The voice server sent no audio.");
    return { data, mime: response.headers.get("content-type") ?? "audio/mpeg" };
  }

  /**
   * One short answer with no tools and no chat, optionally about a picture. Streamed and
   * collected, since some local servers only stream.
   */
  async quick(model: string, system: string, prompt: string, image: Buffer | undefined, signal: AbortSignal): Promise<string> {
    const content = image
      ? [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: imageDataUrl(image) } }]
      : prompt;
    const response = await fetch(`${this.baseUrl()}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      redirect: "error",
      signal,
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: system }, { role: "user", content }],
        stream: true,
        temperature: 0,
        max_tokens: 400,
      }),
    });
    if (!response.ok || !response.body) throw new ModelError(`The model server answered with status ${response.status}.`);
    let text = "";
    for await (const data of serverSentData(response.body)) {
      if (data === "[DONE]") break;
      text += (JSON.parse(data) as StreamChunk).choices?.[0]?.delta?.content ?? "";
    }
    return text;
  }

  /** Draws a picture. Returns the first image the server sent. */
  async image(model: string, prompt: string): Promise<{ data: Buffer; mime: string }> {
    const response = await fetch(`${this.baseUrl()}/images/generations`, {
      method: "POST",
      headers: this.headers(),
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({ model, prompt, n: 1, response_format: "b64_json" }),
    });
    if (!response.ok) throw new ModelError(`The picture server answered with status ${response.status}.`);
    const body = (await response.json()) as { data?: { b64_json?: unknown }[] };
    const encoded = body.data?.[0]?.b64_json;
    if (typeof encoded !== "string" || !encoded) throw new ModelError("The picture server sent no image.");
    return { data: Buffer.from(encoded, "base64"), mime: "image/png" };
  }
}

async function* serverSentData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
  }
}

export const toWireToolCall = (call: ToolCall): WireToolCall => ({
  id: call.id,
  type: "function",
  function: { name: call.name, arguments: call.arguments },
});
