import { randomUUID } from "node:crypto";
import { MAX_INSTRUCTIONS_LENGTH, MAX_TEAM_MEMBERS, type Bot, type Team } from "@sysmate/contracts";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";

type BotRow = {
  id: string; profile_id: string; name: string; job_title: string; signature: string; instructions: string; model: string | null;
  tools: string; icon: string; color: string; always_allow: number; created_at: number; updated_at: number;
};
type TeamRow = { id: string; name: string; description: string; created_at: number; updated_at: number };

const MAX_NAME = 96;
const MAX_SIGNATURE = 2000;
const MODEL_NAME = /^[\w.:/-]{1,128}$/;
const ICONS = ["nova", "orbit", "forge", "pulse", "circuit", "it-support", "news-editor", "bot", "spark", "cpu", "globe", "chat", "file", "search", "book", "bell", "terminal", "users", "chart", "check", "shield"];
const COLORS = ["violet", "blue", "teal", "green", "amber", "orange", "red", "pink", "cyan", "indigo", "slate"];

const toBot = (row: BotRow): Bot => ({
  id: row.id, profileId: row.profile_id, name: row.name, jobTitle: row.job_title, signature: row.signature ?? "", instructions: row.instructions,
  model: row.model, tools: JSON.parse(row.tools) as string[], icon: row.icon, color: row.color, alwaysAllow: row.always_allow === 1,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

const shortText = (value: unknown, maximum: number, label: string) => {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > maximum) {
    throw new UserError("invalid_params", `${label} is too long.`);
  }
  return value.trim();
};

const requiredName = (value: unknown) => {
  const name = shortText(value, MAX_NAME, "The name");
  if (!name) throw new UserError("invalid_params", "Enter a name.");
  return name;
};

export class BotStore {
  constructor(
    private readonly db: Db,
    private readonly isTool: (name: string, profileId: string) => boolean,
  ) {}

  async bots(profileId: string): Promise<Bot[]> {
    const rows = await this.db.prepare("SELECT * FROM bots WHERE profile_id = ? ORDER BY lower(name)").all(profileId);
    return (rows as BotRow[]).map(toBot);
  }

  async bot(id: string): Promise<Bot | undefined> {
    const row = await this.db.prepare("SELECT * FROM bots WHERE id = ?").get(id) as BotRow | undefined;
    return row && toBot(row);
  }

  /** A bot of the profile in use. A bot of another profile is not this one's to change. */
  private async ownBot(id: string, profileId: string): Promise<Bot | undefined> {
    const row = await this.db.prepare("SELECT * FROM bots WHERE id = ? AND profile_id = ?").get(id, profileId) as BotRow | undefined;
    return row && toBot(row);
  }

  async saveBot(input: Record<string, unknown>, profileId: string, now = Date.now()): Promise<Bot> {
    const name = requiredName(input.name);
    const jobTitle = shortText(input.jobTitle, MAX_NAME, "The job title");
    const signature = shortText(input.signature, MAX_SIGNATURE, "The signature");
    const instructions = shortText(input.instructions, MAX_INSTRUCTIONS_LENGTH, "The instructions");
    const model = input.model ? String(input.model) : null;
    if (model && !MODEL_NAME.test(model)) throw new UserError("invalid_params", "That model name is not valid.");
    const tools = Array.isArray(input.tools) ? input.tools : [];
    if (!tools.every((tool) => typeof tool === "string" && this.isTool(tool, profileId))) {
      throw new UserError("invalid_params", "That tool does not exist.");
    }
    const icon = typeof input.icon === "string" && ICONS.includes(input.icon) ? input.icon : "nova";
    const color = typeof input.color === "string" && COLORS.includes(input.color) ? input.color : "violet";

    const alwaysAllow = input.alwaysAllow === true ? 1 : 0;

    const id = typeof input.id === "string" ? input.id : undefined;
    const previous = id ? await this.ownBot(id, profileId) : undefined;
    if (id && !previous) throw new UserError("not_found", "That bot is not in this profile.");
    const saved = id ?? randomUUID();
    await this.db
      .prepare(
        `INSERT INTO bots (id, name, job_title, signature, instructions, model, tools, icon, color, always_allow, created_at, updated_at, profile_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, job_title = excluded.job_title,
           signature = excluded.signature, instructions = excluded.instructions, model = excluded.model, tools = excluded.tools,
           icon = excluded.icon, color = excluded.color, always_allow = excluded.always_allow,
           updated_at = excluded.updated_at`,
      )
      .run(saved, name, jobTitle, signature, instructions, model, JSON.stringify(tools), icon, color, alwaysAllow, now, now, profileId);
    // Keep the bot's conversations on the bot's model: chats that were on the old model
    // (or followed the bot with no model of their own) move to the new one.
    if (previous && previous.model !== model) {
      if (previous.model === null) {
        await this.db.prepare("UPDATE chats SET model = ?, updated_at = ? WHERE bot_id = ? AND model IS NULL").run(model, now, saved);
      } else {
        await this.db.prepare("UPDATE chats SET model = ?, updated_at = ? WHERE bot_id = ? AND model = ?").run(model, now, saved, previous.model);
      }
    }
    return await this.bot(saved) as Bot;
  }

  async setAlwaysAllow(id: string, value: boolean): Promise<Bot> {
    if ((await this.db.prepare("UPDATE bots SET always_allow = ? WHERE id = ?").run(value ? 1 : 0, id)).changes === 0) {
      throw new UserError("not_found", "That bot no longer exists.");
    }
    return await this.bot(id) as Bot;
  }

  async duplicateBot(id: string, profileId: string): Promise<Bot> {
    const bot = await this.ownBot(id, profileId);
    if (!bot) throw new UserError("not_found", "That bot is not in this profile.");
    return await this.saveBot({ ...bot, id: undefined, name: `${bot.name} copy`.slice(0, MAX_NAME) }, profileId);
  }

  async deleteBot(id: string, profileId: string): Promise<void> {
    if ((await this.db.prepare("DELETE FROM bots WHERE id = ? AND profile_id = ?").run(id, profileId)).changes === 0) {
      throw new UserError("not_found", "That bot is not in this profile.");
    }
  }

  async teams(profileId: string): Promise<Team[]> {
    const rows = await this.db.prepare("SELECT * FROM teams WHERE profile_id = ? ORDER BY lower(name)").all(profileId) as TeamRow[];
    return Promise.all(rows.map((row) => this.withMembers(row)));
  }

  async team(id: string): Promise<Team | undefined> {
    const row = await this.db.prepare("SELECT * FROM teams WHERE id = ?").get(id) as TeamRow | undefined;
    return row && await this.withMembers(row);
  }

  /** A team of the profile in use. A team of another profile is not this one's to change. */
  private async ownTeam(id: string, profileId: string): Promise<Team | undefined> {
    const row = await this.db.prepare("SELECT * FROM teams WHERE id = ? AND profile_id = ?").get(id, profileId) as TeamRow | undefined;
    return row && await this.withMembers(row);
  }

  private async withMembers(row: TeamRow): Promise<Team> {
    const members = await this.db
      .prepare("SELECT bot_id FROM team_members WHERE team_id = ? ORDER BY position")
      .all(row.id) as { bot_id: string }[];
    return {
      id: row.id, name: row.name, description: row.description,
      botIds: members.map((member) => member.bot_id), createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  async saveTeam(input: Record<string, unknown>, profileId: string, now = Date.now()): Promise<Team> {
    const name = requiredName(input.name);
    const description = shortText(input.description, 500, "The description");
    const botIds = Array.isArray(input.botIds) ? [...new Set(input.botIds)] : [];
    if (botIds.length > MAX_TEAM_MEMBERS) {
      throw new UserError("limit", `A team can have up to ${MAX_TEAM_MEMBERS} bots.`);
    }
    for (const id of botIds) {
      if (typeof id !== "string" || !await this.ownBot(id, profileId)) {
        throw new UserError("not_found", "One of those bots is not in this profile.");
      }
    }
    const id = typeof input.id === "string" ? input.id : undefined;
    if (id && !await this.ownTeam(id, profileId)) throw new UserError("not_found", "That team is not in this profile.");
    const saved = id ?? randomUUID();
    await this.db.transaction(async () => {
      await this.db
        .prepare(
          `INSERT INTO teams (id, name, description, created_at, updated_at, profile_id) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name, description = excluded.description,
             updated_at = excluded.updated_at`,
        )
        .run(saved, name, description, now, now, profileId);
      await this.db.prepare("DELETE FROM team_members WHERE team_id = ?").run(saved);
      for (const [position, botId] of botIds.entries()) {
        await this.db.prepare("INSERT INTO team_members (team_id, bot_id, position) VALUES (?, ?, ?)").run(saved, botId, position);
      }
    });
    return await this.team(saved) as Team;
  }

  async deleteTeam(id: string, profileId: string): Promise<void> {
    if ((await this.db.prepare("DELETE FROM teams WHERE id = ? AND profile_id = ?").run(id, profileId)).changes === 0) {
      throw new UserError("not_found", "That team is not in this profile.");
    }
  }
}
