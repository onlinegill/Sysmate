import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MediaItem, MediaKind, ServerEvent } from "@sysmate/contracts";
import type { ApiProviders } from "./api-providers.js";
import type { Db } from "./db.js";
import { UserError } from "./errors.js";
import { ModelError } from "./model-client.js";
import type { SettingsStore } from "./settings.js";

/** Sysmate keeps the newest clips and pictures per profile and throws the older files away. */
const KEPT_ITEMS = 60;
const MAX_LIST = 100;
const DEFAULT_LIST = 30;
const PROMPT_LENGTH = 400;
const SPEECH_LENGTH = 2000;
const IMAGE_PROMPT_LENGTH = 800;
/** Only these types are ever written, so a stored file is never something surprising. */
const AUDIO_TYPES: Record<string, string> = { "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg" };
const IMAGE_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const DEFAULT_SPEECH_MODEL = "kitten-tts-2-pico";
const DEFAULT_SPEECH_VOICE = "Anna";
const DEFAULT_IMAGE_MODEL = "gpt-image-1";

type Row = {
  id: string;
  profile_id: string;
  kind: MediaKind;
  mime: string;
  file_name: string;
  prompt: string;
  bytes: number;
  created_at: number;
};

const toMediaItem = (row: Row): MediaItem => ({
  id: row.id,
  kind: row.kind,
  mime: row.mime,
  prompt: row.prompt,
  bytes: row.bytes,
  createdAt: row.created_at,
  url: `/v1/media/${row.id}`,
});

/** A file name Sysmate made itself: a uuid and a short extension, nothing else. */
const isOwnFileName = (name: string): boolean => /^[0-9a-f-]+\.[a-z0-9]{2,4}$/.test(name);

const shorten = (value: string, maximum: number): string => (value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`);

/** Clips and pictures Sysmate generated, kept under the data dir and listed per profile. */
export class MediaStore {
  private readonly dir: string;

  constructor(private readonly db: Db, dataDir: string, private readonly publish: (event: ServerEvent) => void) {
    this.dir = join(dataDir, "media");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  /** Writes the bytes to disk first, so a row never points at a file that is not there. */
  async save(
    profileId: string,
    kind: MediaKind,
    mime: string,
    prompt: string,
    data: Buffer,
    now = Date.now(),
  ): Promise<MediaItem> {
    const types = kind === "audio" ? AUDIO_TYPES : IMAGE_TYPES;
    const extension = types[mime] ?? (kind === "audio" ? "mp3" : "png");
    const storedMime = types[mime] ? mime : (kind === "audio" ? "audio/mpeg" : "image/png");
    const id = randomUUID();
    const fileName = `${id}.${extension}`;
    writeFileSync(join(this.dir, fileName), data, { flag: "wx", mode: 0o600 });
    await this.db
      .prepare(
        `INSERT INTO media_items (id, profile_id, kind, mime, file_name, prompt, bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, profileId, kind, storedMime, fileName, shorten(prompt.trim(), PROMPT_LENGTH), data.byteLength, now);
    await this.prune(profileId);
    this.publish({ type: "media.created" });
    return (await this.find(id)) as MediaItem;
  }

  async list(profileId: string, limit = DEFAULT_LIST): Promise<MediaItem[]> {
    const wanted = Math.max(1, Math.min(MAX_LIST, Math.trunc(limit) || DEFAULT_LIST));
    const rows = (await this.db
      .prepare("SELECT * FROM media_items WHERE profile_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(profileId, wanted)) as Row[];
    return rows.map(toMediaItem);
  }

  async find(id: string, profileId?: string): Promise<MediaItem | undefined> {
    const row = (profileId
      ? await this.db.prepare("SELECT * FROM media_items WHERE id = ? AND profile_id = ?").get(id, profileId)
      : await this.db.prepare("SELECT * FROM media_items WHERE id = ?").get(id)) as Row | undefined;
    return row ? toMediaItem(row) : undefined;
  }

  /** Where the file is on disk. Only the download route needs this, and only for the profile in use. */
  async location(id: string, profileId: string): Promise<{ path: string; mime: string }> {
    const row = (await this.db.prepare("SELECT * FROM media_items WHERE id = ? AND profile_id = ?").get(id, profileId)) as Row | undefined;
    if (!row || !isOwnFileName(row.file_name)) throw new UserError("not_found", "That file is not here any more.");
    const path = join(this.dir, row.file_name);
    if (!existsSync(path)) throw new UserError("not_found", "That file is not here any more.");
    return { path, mime: row.mime };
  }

  async remove(id: string, profileId: string): Promise<void> {
    const row = (await this.db
      .prepare("SELECT * FROM media_items WHERE id = ? AND profile_id = ?")
      .get(id, profileId)) as Row | undefined;
    if (!row) throw new UserError("not_found", "That file is not in this profile.");
    await this.db.prepare("DELETE FROM media_items WHERE id = ?").run(id);
    this.unlink(row.file_name);
  }

  /** Keeps the newest files and drops the rest, so the media folder cannot grow for ever. */
  private async prune(profileId: string): Promise<void> {
    const stale = (await this.db
      .prepare(
        `SELECT file_name FROM media_items
         WHERE profile_id = ? AND id NOT IN (
           SELECT id FROM media_items WHERE profile_id = ? ORDER BY created_at DESC LIMIT ?
         )`,
      )
      .all(profileId, profileId, KEPT_ITEMS)) as { file_name: string }[];
    for (const row of stale) {
      await this.db.prepare("DELETE FROM media_items WHERE profile_id = ? AND file_name = ?").run(profileId, row.file_name);
      this.unlink(row.file_name);
    }
  }

  private unlink(name: string): void {
    if (!isOwnFileName(name)) return;
    try {
      rmSync(join(this.dir, name), { force: true });
    } catch {
      // A file we cannot remove is still gone from the list, which is what the owner sees.
    }
  }
}

/** Sysmate's own voice: text in, an audio clip out, saved so it plays anywhere. */
export class SpeechService {
  constructor(
    private readonly settings: SettingsStore,
    private readonly providers: ApiProviders,
    private readonly media: MediaStore,
  ) {}

  enabled(): boolean {
    return this.settings.all()["sysmate.voice.engine"] === "on";
  }

  async speak(profileId: string, text: unknown): Promise<MediaItem> {
    if (!this.enabled()) throw new UserError("unavailable", "Sysmate's own voice is switched off. Turn it on in Settings.");
    const wanted = typeof text === "string" ? text.trim() : "";
    if (!wanted) throw new UserError("invalid_params", "There is nothing to say.");
    const settings = this.settings.all();
    try {
      const audio = await this.providers.speech(
        settings["sysmate.voice.model"] || DEFAULT_SPEECH_MODEL,
        wanted.slice(0, SPEECH_LENGTH),
        settings["sysmate.voice.speech"] || DEFAULT_SPEECH_VOICE,
      );
      return await this.media.save(profileId, "audio", audio.mime, wanted, audio.data);
    } catch (error) {
      const detail = (error instanceof ModelError ? error.message : "The voice model server did not answer").replace(/[.。]+$/, "");
      const chosen = settings["sysmate.voice.model"] || DEFAULT_SPEECH_MODEL;
      const hint = chosen === DEFAULT_SPEECH_MODEL
        ? " Sysmate expects the kitten-tts-2-pico voice model at your model server's /audio/speech endpoint. Point SYSMATE_MODEL_BASE_URL at a server that serves it, or pick another Speech model in Settings."
        : " Check the Speech model in Settings → Voice.";
      throw new UserError("unavailable", `${detail}.${hint}`);
    }
  }
}

/** Sysmate's own pictures: a description in, an image out, saved so the owner can keep it. */
export class ImageService {
  constructor(
    private readonly settings: SettingsStore,
    private readonly providers: ApiProviders,
    private readonly media: MediaStore,
  ) {}

  enabled(): boolean {
    return this.settings.all()["sysmate.images.enabled"] === "on";
  }

  async draw(profileId: string, prompt: unknown): Promise<MediaItem> {
    if (!this.enabled()) throw new UserError("unavailable", "Picture making is switched off. Turn it on in Settings.");
    const wanted = typeof prompt === "string" ? prompt.trim() : "";
    if (!wanted) throw new UserError("invalid_params", "Describe the picture first.");
    try {
      const image = await this.providers.image(
        this.settings.all()["sysmate.images.model"] || DEFAULT_IMAGE_MODEL,
        wanted.slice(0, IMAGE_PROMPT_LENGTH),
      );
      return await this.media.save(profileId, "image", image.mime, wanted, image.data);
    } catch (error) {
      throw new UserError("unavailable", error instanceof ModelError ? error.message : "The picture server did not answer.");
    }
  }
}
