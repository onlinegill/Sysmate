import { randomUUID } from "node:crypto";
import type { Document } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

type Row = { id: string; profile_id: string; title: string; body: string; updated_at: number };
const toDocument = (row: Row): Document => ({ id: row.id, title: row.title, body: row.body, updatedAt: row.updated_at });

const MAX_TITLE = 160;
const MAX_BODY = 2_000_000;

export class DocumentsStore {
  constructor(private readonly db: Db) {}

  async list(profileId: string): Promise<Document[]> {
    const rows = await this.db.prepare("SELECT * FROM documents WHERE profile_id = ? ORDER BY updated_at DESC").all(profileId);
    return (rows as Row[]).map(toDocument);
  }

  /** A document of the profile in use. A document of another profile is not this one's to read. */
  async get(id: string, profileId: string): Promise<Document> {
    const row = await this.db
      .prepare("SELECT * FROM documents WHERE id = ? AND profile_id = ?")
      .get(id, profileId) as Row | undefined;
    if (!row) throw new UserError("not_found", "That document no longer exists.");
    return toDocument(row);
  }

  async save(input: Record<string, unknown>, profileId: string): Promise<Document> {
    const id = typeof input.id === "string" && input.id ? input.id : undefined;
    if (id) await this.get(id, profileId);
    const title = typeof input.title === "string" ? input.title.trim() : "";
    const body = typeof input.body === "string" ? input.body : "";
    if (!title || title.length > MAX_TITLE) throw new UserError("invalid_params", "Enter a title for the document.");
    if (body.length > MAX_BODY) throw new UserError("invalid_params", "That document is too large.");
    const saved = id ?? randomUUID();
    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO documents (id, profile_id, title, body, updated_at) VALUES (@id, @profile, @title, @body, @now)
         ON CONFLICT (id) DO UPDATE SET title = @title, body = @body, updated_at = @now`,
      )
      .run({ id: saved, profile: profileId, title, body, now });
    return this.get(saved, profileId);
  }

  async delete(id: string, profileId: string): Promise<void> {
    await this.get(id, profileId);
    await this.db.prepare("DELETE FROM documents WHERE id = ? AND profile_id = ?").run(id, profileId);
  }
}
