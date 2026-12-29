import type { ProviderStatus } from "@sysmate/contracts";
import { UserError } from "./errors.js";
import { ModelClient, ModelError, type ModelEvent, type ModelMessage, type ToolDefinition } from "./model-client.js";
import type { SecretStore } from "./secrets.js";

const VENDORS = {
  openai: { label: "OpenAI API", baseUrl: "https://api.openai.com/v1" },
  grok: { label: "Grok", baseUrl: "https://api.x.ai/v1" },
  kimi: { label: "Kimi", baseUrl: "https://api.moonshot.ai/v1" },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com" },
  mistral: { label: "Mistral", baseUrl: "https://api.mistral.ai/v1" },
  groq: { label: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  together: { label: "Together AI", baseUrl: "https://api.together.xyz/v1" },
  fireworks: { label: "Fireworks", baseUrl: "https://api.fireworks.ai/inference/v1" },
  perplexity: { label: "Perplexity", baseUrl: "https://api.perplexity.ai" },
  cerebras: { label: "Cerebras", baseUrl: "https://api.cerebras.ai/v1" },
} as const;

type VendorId = keyof typeof VENDORS;
const MAX_KEY_LENGTH = 512;
const LOCAL_URL_SECRET = "model.localUrl";
const keyName = (id: string) => `provider.${id}.apiKey`;
const isVendor = (id: string): id is VendorId => Object.hasOwn(VENDORS, id);

/** The local model server plus keyed vendors. All go through Sysmate's tools and approvals. */
export class ApiProviders {
  private readonly local: ModelClient;
  private readonly clients = new Map<string, ModelClient>();

  constructor(
    private readonly defaultUrl: string,
    private readonly secrets: SecretStore,
    private readonly vendorUrl: (id: string) => string | undefined = () => undefined,
  ) {
    this.local = new ModelClient(() => this.localUrl(), () => secrets.get("model.apiKey"));
  }

  private localUrl(): string {
    return this.secrets.get(LOCAL_URL_SECRET) ?? this.defaultUrl;
  }

  private client(id: VendorId): ModelClient {
    let client = this.clients.get(id);
    if (!client) {
      client = new ModelClient(() => this.vendorUrl(id) ?? VENDORS[id].baseUrl, () => this.secrets.get(keyName(id)));
      this.clients.set(id, client);
    }
    return client;
  }

  statuses(): ProviderStatus[] {
    return [
      {
        id: "local", label: "Local model server", kind: "local", ready: true, baseUrl: this.localUrl(),
        hasKey: this.secrets.get("model.apiKey") !== undefined,
        model: this.localModel(),
      },
      ...Object.entries(VENDORS).map(([id, vendor]): ProviderStatus => ({
        id, label: vendor.label, kind: "api", ready: this.secrets.get(keyName(id)) !== undefined, baseUrl: vendor.baseUrl,
        model: this.providerModel(id as VendorId),
      })),
    ];
  }

  providerModel(id: VendorId): string | undefined {
    return this.secrets.get(`provider.${id}.model`);
  }

  setProviderModel(id: unknown, value: unknown): void {
    if (typeof id !== "string" || !isVendor(id)) throw new UserError("not_found", "That provider does not exist.");
    if (value === undefined || value === "") {
      this.secrets.delete(`provider.${id}.model`);
      return;
    }
    if (typeof value !== "string" || value.length > 200) {
      throw new UserError("invalid_params", "That model name is not valid.");
    }
    this.secrets.set(`provider.${id}.model`, value.trim());
  }

  async fetchProviderModels(id: unknown): Promise<string[]> {
    if (typeof id !== "string" || !isVendor(id)) throw new UserError("not_found", "That provider does not exist.");
    if (!this.secrets.get(keyName(id))) throw new UserError("unavailable", `Add a ${VENDORS[id].label} key in Settings first.`);
    return this.client(id).listModels().catch((failure: Error) => {
      const refused = /\b(401|403)\b/.test(failure.message);
      throw new UserError("unavailable", refused
        ? `${VENDORS[id].label} refused the API key. Check the key and try again.`
        : `Could not reach ${VENDORS[id].label}. Try again in a moment.`);
    });
  }

  /** Saves or clears the optional key for the local OpenAI-compatible endpoint. */
  setLocalKey(key: unknown): void {
    if (key === undefined || key === "") {
      this.secrets.delete("model.apiKey");
      return;
    }
    if (typeof key !== "string" || key.length > MAX_KEY_LENGTH || /\s/.test(key.trim())) {
      throw new UserError("invalid_params", "Enter a valid API key.");
    }
    this.secrets.set("model.apiKey", key.trim());
  }

  setLocalUrl(value: unknown): void {
    if (typeof value !== "string" || value.length > 512 || !/^https?:\/\/[^\s]+$/.test(value)) {
      throw new UserError("invalid_params", "Enter an http or https address.");
    }
    this.secrets.set(LOCAL_URL_SECRET, value.replace(/\/$/, ""));
  }

  saveKey(id: unknown, key: unknown): void {
    if (typeof id !== "string" || !isVendor(id)) throw new UserError("not_found", "That provider does not exist.");
    if (typeof key !== "string" || !key.trim() || key.length > MAX_KEY_LENGTH || /\s/.test(key.trim())) {
      throw new UserError("invalid_params", "Enter a valid API key.");
    }
    this.secrets.set(keyName(id), key.trim());
  }

  removeKey(id: unknown): void {
    if (typeof id !== "string" || !isVendor(id)) throw new UserError("not_found", "That provider does not exist.");
    this.secrets.delete(keyName(id));
  }

  /** Lists a vendor's models with its key. The error never includes the vendor's reply. */
  async test(id: unknown): Promise<{ models: number }> {
    if (typeof id !== "string" || !isVendor(id)) throw new UserError("not_found", "That provider does not exist.");
    const models = await this.client(id).listModels().catch(() => {
      throw new UserError("unavailable", `${VENDORS[id].label} did not accept this key.`);
    });
    return { models: models.length };
  }

  listLocal(): Promise<string[]> {
    return this.local.listModels();
  }

  private localModel(): string | undefined {
    return this.secrets.get("model.localModel");
  }

  /** Saves or clears the local model chosen via Fetch models. */
  setLocalModel(value: unknown): void {
    if (value === undefined || value === "") {
      this.secrets.delete("model.localModel");
      return;
    }
    if (typeof value !== "string" || value.length > 200) {
      throw new UserError("invalid_params", "That model name is not valid.");
    }
    this.secrets.set("model.localModel", value.trim());
  }

  /** Explicitly asks the local OpenAI-compatible endpoint for its models. */
  async fetchLocalModels(): Promise<string[]> {
    return this.local.listModels().catch((failure: Error) => {
      const refused = /\b(401|403)\b/.test(failure.message);
      throw new UserError("unavailable", refused
        ? `The model server at ${this.localUrl()} refused the API key. Check the key and try again.`
        : `Could not reach the model server at ${this.localUrl()}. Check the address, and that it ends in /v1.`);
    });
  }

  /** Discovered local models, plus the saved choice so it always shows in chat. */
  async listModels(): Promise<string[]> {
    const saved = this.localModel();
    const discovered: string[] = await this.local.listModels().catch(() => []);
    if (saved && !discovered.includes(saved)) return [...discovered, saved];
    return discovered;
  }

  /** Keyed vendors' models. One vendor being down must not hide the others. */
  async listVendors(): Promise<string[]> {
    const keyed = (Object.keys(VENDORS) as VendorId[]).filter((id) => this.secrets.get(keyName(id)));
    const lists = await Promise.all(
      keyed.map(async (id) => {
        const saved = this.providerModel(id);
        const discovered: string[] = await this.client(id).listModels().catch(() => []);
        const all = saved && !discovered.includes(saved) ? [saved, ...discovered] : discovered;
        const sorted = saved ? [saved, ...all.filter((m) => m !== saved)] : all;
        return sorted.map((model) => `${id}:${model}`);
      }),
    );
    return lists.flat();
  }

  /** Which client a model id belongs to, and the name to send it. Vendor models look like "openai:gpt-4o". */
  private target(model: string): { client: ModelClient; model: string } {
    const separator = model.indexOf(":");
    const prefix = separator >= 0 ? model.slice(0, separator) : (isVendor(model) ? model : "");
    if (isVendor(prefix)) {
      if (!this.secrets.get(keyName(prefix))) throw new ModelError(`Add a ${VENDORS[prefix].label} key in Settings first.`);
      const specificModel = separator >= 0 ? model.slice(separator + 1) : (this.providerModel(prefix) ?? "deepseek-chat");
      return { client: this.client(prefix), model: specificModel };
    }
    return { client: this.local, model };
  }

  stream(model: string, messages: ModelMessage[], tools: ToolDefinition[], signal: AbortSignal): AsyncGenerator<ModelEvent> {
    const target = this.target(model);
    return target.client.stream(target.model, messages, tools, signal);
  }

  /** Reads a line out loud, through the same servers the chat models come from. */
  async speech(model: string, input: string, voice: string): Promise<{ data: Buffer; mime: string }> {
    const target = this.target(model);
    return target.client.speech(target.model, input, voice);
  }

  /** Whether a model runs on the owner's own model server rather than a keyed vendor's. */
  isLocal(model: string): boolean {
    const separator = model.indexOf(":");
    return !isVendor(model.slice(0, Math.max(separator, 0)));
  }

  /** One short answer with no tools, through the same servers the chat models come from. */
  quick(model: string, system: string, prompt: string, image: Buffer | undefined, signal: AbortSignal): Promise<string> {
    const target = this.target(model);
    return target.client.quick(target.model, system, prompt, image, signal);
  }

  /** Draws a picture, through the same servers the chat models come from. */
  async image(model: string, prompt: string): Promise<{ data: Buffer; mime: string }> {
    const target = this.target(model);
    return target.client.image(target.model, prompt);
  }
}
