import {
  isSettingKey,
  settingDefinitions,
  type SettingKey,
  type Settings,
} from "@sysmate/contracts";
import type { Db } from "./db.js";

/** Reads come from memory, and every write goes straight to the database. */
export class SettingsStore {
  private readonly values = new Map<SettingKey, string>();

  constructor(private readonly db: Db) {}

  async load(): Promise<void> {
    const rows = (await this.db.prepare("SELECT key, value FROM settings").all()) as { key: string; value: string }[];
    for (const row of rows) {
      if (isSettingKey(row.key)) this.values.set(row.key, JSON.parse(row.value) as string);
    }
  }

  all(): Settings {
    const settings = Object.fromEntries(
      Object.entries(settingDefinitions).map(([key, definition]) => [key, definition.default]),
    ) as Settings;
    for (const [key, value] of this.values) settings[key] = value;
    return settings;
  }

  async set(key: SettingKey, value: string, now = Date.now()): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
    this.values.set(key, value);
  }
}
