import { randomUUID } from "node:crypto";
import type { BriefItem, HomeCard } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

type ItemRow = {
  id: string; kind: BriefItem["kind"]; title: string; detail: string | null; chat_id: string | null;
  created_at: number; completed_at: number | null;
};
type CardRow = { id: string; title: string; style: HomeCard["style"]; text: string; rows: string; width: HomeCard["width"]; created_at: number };

const toItem = (row: ItemRow): BriefItem => ({
  id: row.id, kind: row.kind, title: row.title, detail: row.detail, chatId: row.chat_id,
  createdAt: row.created_at, completedAt: row.completed_at,
});
const toCard = (row: CardRow): HomeCard => ({
  id: row.id, title: row.title, style: row.style, text: row.text, rows: JSON.parse(row.rows) as string[],
  width: row.width, createdAt: row.created_at,
});

const RECENT_UPDATES = 10;
/** Brief rows kept per profile; brief() reads open todos plus the newest few updates. */
const KEPT_ITEMS = 200;

export class HomeStore {
  constructor(private readonly db: Db) {}

  /** Open to-dos and recent updates. Completed to-dos leave the brief. */
  async brief(profileId: string): Promise<BriefItem[]> {
    const rows = await this.db
      .prepare(
        `SELECT * FROM brief_items WHERE profile_id = @profile AND kind = 'todo' AND completed_at IS NULL
         UNION ALL
         SELECT * FROM (SELECT * FROM brief_items WHERE profile_id = @profile AND kind = 'update'
                        ORDER BY created_at DESC LIMIT @limit) AS updates
         ORDER BY created_at DESC`,
      )
      .all({ profile: profileId, limit: RECENT_UPDATES });
    return (rows as ItemRow[]).map(toItem);
  }

  private async add(profileId: string, kind: BriefItem["kind"], title: string, detail: string | null, chatId: string | null): Promise<void> {
    await this.db
      .prepare("INSERT INTO brief_items (id, profile_id, kind, title, detail, chat_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), profileId, kind, title, detail, chatId, Date.now());
    // Completed todos and old updates would otherwise accumulate; keep a bounded tail per profile.
    await this.db
      .prepare(
        `DELETE FROM brief_items WHERE profile_id = ? AND id NOT IN
          (SELECT id FROM brief_items WHERE profile_id = ? ORDER BY created_at DESC LIMIT ${KEPT_ITEMS})`,
      )
      .run(profileId, profileId);
  }

  async addTodo(profileId: string, title: unknown): Promise<void> {
    if (typeof title !== "string" || !title.trim() || title.length > 200) throw new UserError("invalid_params", "Enter a to-do of up to 200 characters.");
    await this.add(profileId, "todo", title.trim(), null, null);
  }

  async addUpdate(profileId: string, title: string, detail: string | null, chatId: string | null): Promise<void> {
    await this.add(profileId, "update", title, detail, chatId);
  }

  // The by-id writes are fenced by profile like the memory store's: another profile's
  // row is not there to change, so a filtered-out write matches what not-found looks like.
  async completeTodo(id: string, profileId: string): Promise<void> {
    await this.db.prepare("UPDATE brief_items SET completed_at = ? WHERE id = ? AND kind = 'todo' AND profile_id = ?").run(Date.now(), id, profileId);
  }

  async dismiss(id: string, profileId: string): Promise<void> {
    await this.db.prepare("DELETE FROM brief_items WHERE id = ? AND profile_id = ?").run(id, profileId);
  }

  async cards(profileId: string): Promise<HomeCard[]> {
    const rows = await this.db.prepare("SELECT * FROM home_cards WHERE profile_id = ? ORDER BY created_at DESC").all(profileId);
    return (rows as CardRow[]).map(toCard);
  }

  async saveCard(profileId: string, input: Record<string, unknown>): Promise<void> {
    const { id, title, text, rows, style, width } = input;
    if (typeof title !== "string" || !title.trim() || title.length > 120) throw new UserError("invalid_params", "Enter a card title.");
    if (typeof text !== "string" || text.length > 4000) throw new UserError("invalid_params", "That card is too long.");
    const list = Array.isArray(rows) ? rows.filter((row): row is string => typeof row === "string" && row.length <= 200).slice(0, 20) : [];
    const values = {
      title: title.trim(), text, rows: JSON.stringify(list),
      style: style === "list" ? "list" : "text", width: width === "wide" ? "wide" : "regular",
    };
    if (typeof id === "string") {
      await this.db.prepare("UPDATE home_cards SET title = @title, text = @text, rows = @rows, style = @style, width = @width WHERE id = @id AND profile_id = @profile").run({ ...values, id, profile: profileId });
    } else {
      await this.db
        .prepare("INSERT INTO home_cards (id, profile_id, title, style, text, rows, width, created_at) VALUES (@id, @profile, @title, @style, @text, @rows, @width, @now)")
        .run({ ...values, id: randomUUID(), profile: profileId, now: Date.now() });
    }
  }

  async deleteCard(id: string, profileId: string): Promise<void> {
    await this.db.prepare("DELETE FROM home_cards WHERE id = ? AND profile_id = ?").run(id, profileId);
  }
}
