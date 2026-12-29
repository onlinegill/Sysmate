import type { SettingsStore } from "./settings.js";
import { UserError } from "./errors.js";

const KEY = "sysmate.tools.profiles";

/**
 * Which profiles an add-on ("addon:<id>") or MCP server ("mcp:<id>") may be used in, as the owner
 * chose in Settings. Something with no choice saved keeps its own default.
 */
export class ToolProfiles {
  constructor(
    private readonly settings: SettingsStore,
    private readonly profileIds: () => string[],
  ) {}

  private saved(): Record<string, unknown> {
    try {
      const parsed = JSON.parse(this.settings.all()[KEY]) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  /** The profiles this is available in. `fallback` is its default; none means every profile. */
  for(key: string, fallback?: string[]): string[] {
    const saved = this.saved();
    const chosen = Object.hasOwn(saved, key) && Array.isArray(saved[key]) ? (saved[key] as unknown[]) : fallback;
    const all = this.profileIds();
    return chosen ? all.filter((id) => chosen.includes(id)) : all;
  }

  /** With a choice in force, a caller with no profile gets nothing. */
  allows(key: string, profileId: string | undefined, fallback?: string[]): boolean {
    if (fallback === undefined && !Object.hasOwn(this.saved(), key)) return true;
    return profileId !== undefined && this.for(key, fallback).includes(profileId);
  }

  async set(key: string, profiles: unknown): Promise<void> {
    const all = this.profileIds();
    if (!Array.isArray(profiles) || !profiles.every((id) => typeof id === "string" && all.includes(id))) {
      throw new UserError("invalid_params", "Pick from your own profiles.");
    }
    await this.settings.set(KEY, JSON.stringify({ ...this.saved(), [key]: [...new Set(profiles)] }));
  }

  async forget(key: string): Promise<void> {
    const { [key]: gone, ...rest } = this.saved();
    if (gone !== undefined) await this.settings.set(KEY, JSON.stringify(rest));
  }
}
