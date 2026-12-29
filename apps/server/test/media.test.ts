import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import {
  CSRF_HEADER,
  PERSONAL_PROFILE,
  type MediaItem,
  type Profile,
  type TaskInfo,
} from "@sysmate/contracts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDatabase, queryTestDatabase } from "./test-database.js";

const PORT = 19911;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PASSWORD = "synthetic-test-password-0123456789";

/** What the fake voice server hands back, and what the fake picture server is asked for. */
const AUDIO_BYTES = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-payload");
const IMAGE_BYTES = Buffer.from("\x89PNG\r\n\x1a\nfake-png-payload");

type ModelRequest = { messages: { role: string; content: string }[] };
type SpeechRequest = { model?: string; input?: string; voice?: string };
type ImageRequest = { model?: string; prompt?: string };

const pendingCsrf = async (): Promise<string> => {
  const response = await fetch(`${ORIGIN}/v1/auth/bootstrap`, { headers: { origin: ORIGIN } });
  return (await response.json() as { csrfToken: string }).csrfToken;
};
const sse = (response: ServerResponse, chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
};
const text = (content: string) => ({ choices: [{ delta: { content } }] });
const toolCall = (name: string, args: object) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name, arguments: JSON.stringify(args) } }] } }]
});

describe("Sysmate's own voice and pictures", () => {
  let root: string;
  let databaseUrl: string;
  let model: Server;
  let modelUrl: string;
  let requests: ModelRequest[];
  let spoken: SpeechRequest[];
  let drawn: ImageRequest[];
  let speechFails = false;
  /** What the model should ask for, in order, per conversation. */
  let plan: [string, object][];
  let app: FastifyInstance;
  let cookie = "";
  let csrf = "";

  const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(`${ORIGIN}/v1/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie, [CSRF_HEADER]: csrf },
      body: JSON.stringify({ method, params }),
    });
    return (await response.json()) as { result?: T; error?: { code: string; message: string } };
  };
  const unwrap = async <T>(call: Promise<{ result?: T; error?: { code: string; message: string } }>): Promise<T> => {
    const answer = await call;
    if (answer.error) throw new Error(`${answer.error.code}: ${answer.error.message}`);
    return answer.result as T;
  };
  const use = async (id: string) => unwrap<{ selected: boolean }>(rpc<{ selected: boolean }>("profile.select", { id }));
  const signIn = async () => {
    const login = await fetch(`${ORIGIN}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: await pendingCsrf() },
      body: JSON.stringify({ password: PASSWORD }),
    });
    return {
      cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
      csrf: ((await login.json()) as { csrfToken: string }).csrfToken,
    };
  };
  const bot = async (tools: string[] = []) =>
    unwrap<{ id: string; name: string }>(
      rpc<{ id: string; name: string }>("bot.save", { name: `Bot ${Math.random().toString(36).slice(2, 7)}`, instructions: "Work on your own.", tools, alwaysAllow: true }),
    );
  const list = async () => unwrap<MediaItem[]>(rpc<MediaItem[]>("media.list"));
  const speak = async (line: string) => unwrap<MediaItem>(rpc<MediaItem>("media.speak", { text: line }));
  const draw = async (wanted: string) => unwrap<MediaItem>(rpc<MediaItem>("media.draw", { prompt: wanted }));
  const setting = async (key: string, value: string) => await rpc("settings.set", { key, value });
  /** What the model was told after each tool it called. */
  const toolAnswers = () => requests.flatMap((request) => request.messages.filter((message) => message.role === "tool").map((message) => message.content));
  /** Waits for Sysmate to get around to something, and fails the test if it never does. */
  const until = async <T>(read: () => Promise<T>, ready: (value: T) => boolean) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const value = await read();
      if (ready(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return assert.fail("Sysmate never got to this in time");
  };
  const settled = async (id: string) => {
    const tasks = await until(async () => await unwrap<TaskInfo[]>(rpc<TaskInfo[]>("task.list")), (rows) => rows.some((row) => row.id === id && row.status !== "running"));
    return tasks.find((row) => row.id === id)!;
  };
  const rows = async (sql: string, ...values: unknown[]) => await queryTestDatabase(databaseUrl, sql, values);
  const file = async (url: string, signed = true) =>
    await fetch(`${ORIGIN}${url}`, { headers: signed ? { cookie } : {}, redirect: "manual" });

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "sysmate-media-"));
    databaseUrl = await createTestDatabase();
    writeFileSync(join(root, "password"), PASSWORD, { mode: 0o600 });
    model = createServer(async (request, response) => {
      if (request.url?.endsWith("/models")) {
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      let raw = "";
      for await (const chunk of request) raw += chunk;
      if (request.url?.endsWith("/audio/speech")) {
        if (speechFails) {
          response.writeHead(500, { "content-type": "text/plain" });
          response.end("voice unavailable");
          return;
        }
        spoken.push(JSON.parse(raw) as SpeechRequest);
        response.writeHead(200, { "content-type": "audio/mpeg" });
        response.end(AUDIO_BYTES);
        return;
      }
      if (request.url?.endsWith("/images/generations")) {
        drawn.push(JSON.parse(raw) as ImageRequest);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ b64_json: IMAGE_BYTES.toString("base64") }] }));
        return;
      }
      const body = JSON.parse(raw) as ModelRequest;
      requests.push(body);
      const done = body.messages.filter((message) => message.role === "tool").length;
      const next = plan[done];
      sse(response, next ? [toolCall(next[0], next[1])] : [text("Done")]);
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    app = await buildApp(loadConfig({
      SYSMATE_PORT: String(PORT),
      SYSMATE_DATA_DIR: join(root, "data"),
      SYSMATE_CONFIG_DIR: join(root, "config"),
      SYSMATE_WEB_DIR: join(root, "web"),
      SYSMATE_PASSWORD_FILE: join(root, "password"),
      SYSMATE_DATABASE_URL: databaseUrl,
      SYSMATE_MODEL_BASE_URL: modelUrl,
    }), { approvalTimeoutMs: 400, feedTickMs: 40, routineTickMs: 50, watchTickMs: 40, consolidationTickMs: 40, consolidationIntervalMs: 100 }) as FastifyInstance;
    await app.listen({ port: PORT, host: "127.0.0.1" });
    ({ cookie, csrf } = await signIn());
  });
  after(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(async () => {
    requests = [];
    spoken = [];
    drawn = [];
    plan = [];
    await rows("DELETE FROM media_items");
    await setting("sysmate.voice.engine", "off");
    await setting("sysmate.images.enabled", "off");
    await use(PERSONAL_PROFILE);
  });

  test("Sysmate keeps quiet and keeps still until the owner says yes", async () => {
    const quiet = await rpc<MediaItem>("media.speak", { text: "The cafe is open" });
    assert.equal(quiet.error?.code, "unavailable");
    const still = await rpc<MediaItem>("media.draw", { prompt: "A quiet cafe at dawn" });
    assert.equal(still.error?.code, "unavailable");
    assert.equal(spoken.length, 0);
    assert.equal(drawn.length, 0);
    assert.equal((await list()).length, 0);
  });

  test("a spoken clip is kept and can be played back", async () => {
    await setting("sysmate.voice.engine", "on");
    await setting("sysmate.voice.model", "test-tts");
    await setting("sysmate.voice.speech", "shimmer");

    const clip = await speak("Your 9am is moved to 9:30");
    assert.equal(clip.kind, "audio");
    assert.equal(clip.mime, "audio/mpeg");
    assert.equal(clip.prompt, "Your 9am is moved to 9:30");
    assert.equal(clip.bytes, AUDIO_BYTES.length);
    assert.match(clip.url, /^\/v1\/media\/[0-9a-f-]+$/);
    assert.deepEqual(spoken, [{ model: "test-tts", input: "Your 9am is moved to 9:30", voice: "shimmer", response_format: "mp3" }]);

    const played = await file(clip.url);
    assert.equal(played.status, 200);
    assert.equal(played.headers.get("content-type"), "audio/mpeg");
    assert.deepEqual(Buffer.from(await played.arrayBuffer()), AUDIO_BYTES);

    const kept = await list();
    assert.equal(kept.length, 1);
    assert.equal(kept[0]?.id, clip.id);

    const empty = await rpc<MediaItem>("media.speak", { text: "   " });
    assert.equal(empty.error?.code, "invalid_params");
  });

  test("a drawn picture is kept, played back, and can be thrown away", async () => {
    await setting("sysmate.images.enabled", "on");
    await setting("sysmate.images.model", "test-image");

    const picture = await draw("A quiet cafe at dawn, watercolour");
    assert.equal(picture.kind, "image");
    assert.equal(picture.mime, "image/png");
    assert.equal(picture.bytes, IMAGE_BYTES.length);
    assert.deepEqual(drawn, [{ model: "test-image", prompt: "A quiet cafe at dawn, watercolour", n: 1, response_format: "b64_json" }]);

    const shown = await file(picture.url);
    assert.equal(shown.status, 200);
    assert.equal(shown.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await shown.arrayBuffer()), IMAGE_BYTES);

    await unwrap<{ deleted: boolean }>(rpc<{ deleted: boolean }>("media.delete", { id: picture.id }));
    assert.equal((await list()).length, 0);
    assert.equal((await file(picture.url)).status, 404);
    assert.equal((await rpc("media.delete", { id: picture.id })).error?.code, "not_found");

    const blank = await rpc<MediaItem>("media.draw", { prompt: "" });
    assert.equal(blank.error?.code, "invalid_params");
  });

  test("what Sysmate made is not open to the world", async () => {
    await setting("sysmate.voice.engine", "on");
    const clip = await speak("Only the owner hears this");

    const stranger = await file(clip.url, false);
    assert.equal(stranger.status, 401);

    const missing = await file("/v1/media/00000000-0000-4000-8000-000000000000");
    assert.equal(missing.status, 404);

    const stored = await rows("SELECT file_name, mime, bytes FROM media_items WHERE id = $1", clip.id);
    const [only] = stored;
    assert.ok(only);
    assert.equal(only.mime, "audio/mpeg");
    assert.equal(Number(only.bytes), AUDIO_BYTES.length);
    assert.match(String(only.file_name), /^[0-9a-f-]+\.mp3$/);
  });

  test("a bot with the speak tool makes a clip on its own", async () => {
    await setting("sysmate.voice.engine", "on");
    const helper = await bot(["speak"]);
    plan = [["speak", { text: "The lunch rush is covered" }]];

    const started = await unwrap<TaskInfo>(rpc<TaskInfo>("task.create", { botId: helper.id, prompt: "Tell the owner about lunch" }));
    const finished = await settled(started.id);
    assert.equal(finished.status, "done");

    assert.equal(spoken.length, 1);
    assert.equal(spoken[0]?.input, "The lunch rush is covered");
    const kept = await list();
    assert.equal(kept.length, 1);
    assert.equal(kept[0]?.kind, "audio");
    assert.equal(kept[0]?.prompt, "The lunch rush is covered");
    assert.match(toolAnswers().join("\n"), /\/v1\/media\//);
  });

  test("what Sysmate made stays inside the profile that made it", async () => {
    await setting("sysmate.voice.engine", "on");
    await setting("sysmate.images.enabled", "on");
    const clip = await speak("Personal thing");
    const picture = await draw("Personal picture");

    const work = await unwrap<Profile>(rpc<Profile>("profile.create", { name: `Media Work ${Math.random().toString(36).slice(2, 7)}` }));
    await use(work.id);
    assert.equal((await list()).length, 0);
    assert.equal((await file(clip.url)).status, 404, "another profile cannot download what it did not make");
    assert.equal((await file(picture.url)).status, 404, "another profile cannot download what it did not make");
    assert.equal((await rpc("media.delete", { id: clip.id })).error?.code, "not_found");
    assert.equal((await rpc("media.delete", { id: picture.id })).error?.code, "not_found");

    await use(PERSONAL_PROFILE);
    assert.equal((await list()).length, 2);
    assert.equal((await file(clip.url)).status, 200, "the profile that made it can still play it");
  });

  test("a failed voice call names the Pico default and its endpoint", async () => {
    await setting("sysmate.voice.engine", "on");
    await setting("sysmate.voice.model", "");
    speechFails = true;
    try {
      const failed = await rpc<MediaItem>("media.speak", { text: "say hello" });
      assert.equal(failed.error?.code, "unavailable");
      assert.match(failed.error?.message ?? "", /kitten-tts-2-pico/);
      assert.match(failed.error?.message ?? "", /\/audio\/speech/);
    } finally {
      speechFails = false;
    }
  });
});
