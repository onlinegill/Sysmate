import { randomUUID } from "node:crypto";
import type { Dashboard, DashboardWidget } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

type Row = { id: string; profile_id: string; title: string; widgets: string; updated_at: number };
const toDashboard = (row: Row): Dashboard => ({
  id: row.id, title: row.title, widgets: JSON.parse(row.widgets) as DashboardWidget[], updatedAt: row.updated_at,
});

const MAX_TITLE = 160;
const MAX_WIDGETS = 50;
const MAX_TEXT = 20_000;
const MAX_ROWS = 100;

const isWidget = (value: unknown): value is DashboardWidget => {
  if (typeof value !== "object" || value === null) return false;
  const widget = value as Record<string, unknown>;
  if (typeof widget.id !== "string" || !widget.id) return false;
  if (widget.kind !== "text" && widget.kind !== "list") return false;
  if (widget.title !== undefined && typeof widget.title !== "string") return false;
  if (widget.text !== undefined && typeof widget.text !== "string") return false;
  if (widget.rows !== undefined && (!Array.isArray(widget.rows) || !widget.rows.every((row) => typeof row === "string"))) return false;
  return true;
};

export class DashboardsStore {
  constructor(private readonly db: Db) {}

  async list(profileId: string): Promise<Dashboard[]> {
    const rows = await this.db.prepare("SELECT * FROM dashboards WHERE profile_id = ? ORDER BY updated_at DESC").all(profileId);
    return (rows as Row[]).map(toDashboard);
  }

  /** A dashboard of the profile in use. One of another profile is not this one's to read. */
  async get(id: string, profileId: string): Promise<Dashboard> {
    const row = await this.db
      .prepare("SELECT * FROM dashboards WHERE id = ? AND profile_id = ?")
      .get(id, profileId) as Row | undefined;
    if (!row) throw new UserError("not_found", "That dashboard no longer exists.");
    return toDashboard(row);
  }

  async save(input: Record<string, unknown>, profileId: string): Promise<Dashboard> {
    const id = typeof input.id === "string" && input.id ? input.id : undefined;
    if (id) await this.get(id, profileId);
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title || title.length > MAX_TITLE) throw new UserError("invalid_params", "Enter a title for the dashboard.");
    const widgets = Array.isArray(input.widgets) ? input.widgets : [];
    if (widgets.length > MAX_WIDGETS || !widgets.every(isWidget)) throw new UserError("invalid_params", "The widgets are not valid.");
    for (const widget of widgets) {
      if ((widget.text?.length ?? 0) > MAX_TEXT) throw new UserError("invalid_params", "A widget is too large.");
      if ((widget.rows?.length ?? 0) > MAX_ROWS) throw new UserError("invalid_params", "A list widget has too many rows.");
    }
    const saved = id ?? randomUUID();
    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO dashboards (id, profile_id, title, widgets, updated_at) VALUES (@id, @profile, @title, @widgets, @now)
         ON CONFLICT (id) DO UPDATE SET title = @title, widgets = @widgets, updated_at = @now`,
      )
      .run({ id: saved, profile: profileId, title, widgets: JSON.stringify(widgets), now });
    return this.get(saved, profileId);
  }

  async delete(id: string, profileId: string): Promise<void> {
    await this.get(id, profileId);
    await this.db.prepare("DELETE FROM dashboards WHERE id = ? AND profile_id = ?").run(id, profileId);
  }
}
