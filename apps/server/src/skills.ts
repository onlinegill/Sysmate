import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Skill } from "@sysmate/contracts";
import { bundledAddonsDir } from "./addons.js";
import { UserError } from "./errors.js";

const MAX_BODY = 50_000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The Humanizer skill ships with the server and shows in every profile without a copy on disk. */
const BUNDLED_SKILL = join(bundledAddonsDir(), "humanizer", "skill", "SKILL.md");

const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);

function parse(id: string, text: string): Skill {
  const head = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const field = (key: string) => new RegExp(`^${key}:\\s*(.*)$`, "m").exec(head?.[1] ?? "")?.[1]?.trim() ?? "";
  return { id, name: field("name") || id, description: field("description"), body: head ? text.slice(head[0].length) : text };
}

/** Skills are folders, so they can be edited in Files or dropped in by hand. */
export class SkillStore {
  constructor(private readonly root: (profileId: string) => string) {}

  private dir(profileId: string): string {
    const dir = join(this.root(profileId), "skills");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  list(profileId: string): Skill[] {
    const dir = this.dir(profileId);
    const skills = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && SLUG.test(entry.name))
      .flatMap((entry) => {
        try {
          return [parse(entry.name, readFileSync(join(dir, entry.name, "SKILL.md"), "utf8"))];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    // The bundled Humanizer skill is always offered, even before the owner adds a copy.
    if (!skills.some((skill) => skill.id === "humanizer")) {
      try {
        skills.push(parse("humanizer", readFileSync(BUNDLED_SKILL, "utf8")));
      } catch {
        // A missing bundled file simply leaves the skill out.
      }
    }
    return skills;
  }

  find(profileId: string, name: string): Skill | undefined {
    const wanted = name.toLowerCase();
    return this.list(profileId).find((skill) => skill.id === wanted || skill.name.toLowerCase() === wanted);
  }

  save(profileId: string, input: Record<string, unknown>): Skill {
    const { id, name, description, body } = input;
    if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\r\n]/.test(name)) throw new UserError("invalid_params", "Enter a skill name.");
    if (typeof description !== "string" || description.length > 300 || /[\r\n]/.test(description)) throw new UserError("invalid_params", "Keep the description to one short line.");
    if (typeof body !== "string" || !body.trim() || body.length > MAX_BODY) throw new UserError("invalid_params", "Write the skill's steps.");
    const slug = typeof id === "string" && id ? id : slugOf(name);
    if (!SLUG.test(slug)) throw new UserError("invalid_params", "Use letters or numbers in the name.");
    const folder = join(this.dir(profileId), slug);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, "SKILL.md"), `---\nname: ${name.trim()}\ndescription: ${description.trim()}\n---\n${body}`, { mode: 0o600 });
    return { id: slug, name: name.trim(), description: description.trim(), body };
  }

  delete(profileId: string, id: unknown): void {
    if (typeof id !== "string" || !SLUG.test(id)) throw new UserError("invalid_params", "That skill does not exist.");
    rmSync(join(this.dir(profileId), id), { recursive: true, force: true });
  }
}
