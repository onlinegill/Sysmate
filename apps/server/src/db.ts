import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

// Postgres returns BIGINT as text. Sysmate's BIGINTs are millisecond times and counts.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

type Runner = pg.Pool | pg.PoolClient;
type Parameters = unknown[];

/** Turns `?` and `@name` placeholders into Postgres's numbered form. */
function compile(sql: string, parameters: Parameters): { text: string; values: unknown[] } {
  const named = parameters.length === 1 && typeof parameters[0] === "object" && parameters[0] !== null && !Array.isArray(parameters[0])
    ? (parameters[0] as Record<string, unknown>)
    : undefined;
  const values: unknown[] = [];
  const positions = new Map<string, number>();
  const text = sql.replace(/\?|@(\w+)/g, (_match, name: string | undefined) => {
    if (name === undefined) {
      values.push(parameters[values.length]);
      return `$${values.length}`;
    }
    if (!positions.has(name)) {
      values.push(named?.[name]);
      positions.set(name, values.length);
    }
    return `$${positions.get(name)}`;
  });
  return { text, values };
}

/** One SQL statement. Every call is a query, so callers must await it. */
class Statement {
  constructor(
    private readonly sql: string,
    private readonly runner: () => Runner,
  ) {}

  private query(parameters: Parameters) {
    const { text, values } = compile(this.sql, parameters);
    return this.runner().query(text, values);
  }

  async run(...parameters: Parameters): Promise<{ changes: number }> {
    return { changes: (await this.query(parameters)).rowCount ?? 0 };
  }

  async get(...parameters: Parameters): Promise<unknown> {
    return (await this.query(parameters)).rows[0];
  }

  async all(...parameters: Parameters): Promise<unknown[]> {
    return (await this.query(parameters)).rows;
  }
}

export class Db {
  private readonly pool: pg.Pool;
  private readonly transactionClient = new AsyncLocalStorage<pg.PoolClient>();

  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 });
    // An idle connection dropping must not take the server down. The next query reconnects.
    this.pool.on("error", () => undefined);
  }

  prepare(sql: string): Statement {
    return new Statement(sql, () => this.transactionClient.getStore() ?? this.pool);
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await this.transactionClient.run(client, work);
      await client.query("COMMIT");
      return result;
    } catch (failure) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw failure;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Runs each migration once, in a transaction, even if two servers start together. */
  async migrate(): Promise<void> {
    await this.transaction(async () => {
      await this.prepare("SELECT pg_advisory_xact_lock(7212026)").get();
      await this.prepare("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)").run();
      const row = (await this.prepare("SELECT MAX(version) AS version FROM schema_version").get()) as { version: number | null };
      const current = row.version ?? 0;
      if (current > migrations.length) throw new Error(`Database version ${current} is newer than this build`);
      for (const [offset, sql] of migrations.slice(current).entries()) {
        await this.prepare(sql).run();
        await this.prepare("INSERT INTO schema_version (version) VALUES (?)").run(current + offset + 1);
      }
    });
  }
}

/** Append only. Each entry runs once. */
const migrations = [
  `
  CREATE TABLE auth_sessions (
    token_hash TEXT PRIMARY KEY,
    csrf_token TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
  );
  CREATE TABLE login_throttle (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    failures BIGINT NOT NULL,
    locked_until BIGINT NOT NULL
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  `,
  `
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    model TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
    position BIGINT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    model TEXT,
    tool_calls TEXT NOT NULL DEFAULT '[]',
    tool_call_id TEXT,
    input_tokens BIGINT,
    output_tokens BIGINT,
    duration_ms BIGINT,
    created_at BIGINT NOT NULL,
    UNIQUE (chat_id, position)
  );
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
    tool_call_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX messages_by_chat ON messages (chat_id, position);
  CREATE INDEX approvals_by_chat ON approvals (chat_id, created_at);
  `,
  `
  CREATE TABLE bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    job_title TEXT NOT NULL,
    instructions TEXT NOT NULL,
    model TEXT,
    tools TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE team_members (
    team_id TEXT NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
    position BIGINT NOT NULL,
    PRIMARY KEY (team_id, bot_id)
  );
  ALTER TABLE chats ADD COLUMN bot_id TEXT REFERENCES bots (id) ON DELETE SET NULL;
  ALTER TABLE chats ADD COLUMN team_id TEXT REFERENCES teams (id) ON DELETE SET NULL;
  ALTER TABLE messages ADD COLUMN author TEXT;
  `,
  `
  CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at BIGINT NOT NULL);
  INSERT INTO profiles (id, name, created_at) VALUES ('personal', 'Personal', 0), ('work', 'Work', 1);
  ALTER TABLE chats ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'personal';
  ALTER TABLE bots ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'personal';
  ALTER TABLE teams ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'personal';
  CREATE TABLE routines (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    name TEXT NOT NULL,
    instruction TEXT NOT NULL,
    cron TEXT NOT NULL,
    time_zone TEXT NOT NULL,
    enabled BIGINT NOT NULL,
    bot_id TEXT REFERENCES bots (id) ON DELETE SET NULL,
    model TEXT,
    delivery TEXT NOT NULL,
    run_after TEXT REFERENCES routines (id) ON DELETE SET NULL,
    next_run BIGINT,
    last_run BIGINT,
    run_count BIGINT NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE routine_runs (
    id TEXT PRIMARY KEY,
    routine_id TEXT NOT NULL REFERENCES routines (id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    trigger TEXT NOT NULL,
    chat_id TEXT,
    summary TEXT,
    started_at BIGINT NOT NULL,
    finished_at BIGINT
  );
  CREATE INDEX routine_runs_by_routine ON routine_runs (routine_id, started_at DESC);
  CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE brief_items (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT,
    chat_id TEXT,
    created_at BIGINT NOT NULL,
    completed_at BIGINT
  );
  CREATE TABLE home_cards (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    title TEXT NOT NULL,
    style TEXT NOT NULL,
    text TEXT NOT NULL,
    rows TEXT NOT NULL,
    width TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  `,
  `
  ALTER TABLE chats ADD COLUMN folder TEXT;
  ALTER TABLE chats ADD COLUMN auto_edit BIGINT NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    updated_at BIGINT NOT NULL
  );
  `,
  `
  CREATE TABLE dashboards (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    title TEXT NOT NULL,
    widgets TEXT NOT NULL DEFAULT '[]',
    updated_at BIGINT NOT NULL
  );
  `,
  `
  CREATE TABLE browser_steps (
    tool_call_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    image TEXT,
    ok BOOLEAN NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX browser_steps_chat ON browser_steps (chat_id, created_at);
  `,
  `
  CREATE TABLE heartbeat_runs (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    ok BOOLEAN NOT NULL,
    summary TEXT NOT NULL,
    chat_id TEXT REFERENCES chats (id) ON DELETE SET NULL,
    created_at BIGINT NOT NULL
  );
  `,
  `
  CREATE TABLE chat_deletions (
    chat_id TEXT NOT NULL,
    title TEXT NOT NULL,
    messages INTEGER NOT NULL,
    reason TEXT NOT NULL,
    deleted_at BIGINT NOT NULL
  );
  `,
  `
  ALTER TABLE bots ADD COLUMN icon TEXT NOT NULL DEFAULT 'bot';
  ALTER TABLE bots ADD COLUMN color TEXT NOT NULL DEFAULT 'violet';
  `,
  `
  CREATE TABLE mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    transport TEXT NOT NULL,
    url TEXT,
    command TEXT,
    args TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  `,
  `
  ALTER TABLE bots ADD COLUMN always_allow INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE routines ADD COLUMN run_without_asking INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chats ADD COLUMN always_allow INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE approvals ADD COLUMN bot_id TEXT;
  `,
  `
  ALTER TABLE routines ADD COLUMN schedule_kind TEXT NOT NULL DEFAULT 'cron';
  ALTER TABLE routines ADD COLUMN run_at BIGINT;
  `,
  `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    bot_name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    chat_id TEXT,
    run_chat_id TEXT,
    status TEXT NOT NULL,
    result TEXT,
    error TEXT,
    created_at BIGINT NOT NULL,
    finished_at BIGINT
  );
  CREATE INDEX tasks_by_profile ON tasks (profile_id, created_at DESC);
  `,
  `
  CREATE TABLE goals (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    attention INTEGER NOT NULL DEFAULT 0,
    due_at BIGINT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX goals_by_profile ON goals (profile_id, status, updated_at DESC);
  CREATE TABLE goal_activity (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals (id) ON DELETE CASCADE,
    note TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX goal_activity_by_goal ON goal_activity (goal_id, created_at DESC);
  `,
  `
  CREATE TABLE permission_history (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    chat_id TEXT,
    bot_id TEXT,
    tool TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL,
    decided_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    decided_at BIGINT
  );
  CREATE INDEX permission_history_by_profile ON permission_history (profile_id, created_at DESC);
  CREATE TABLE discretion_rules (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    pattern TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX discretion_rules_by_profile ON discretion_rules (profile_id, chat_id);
  `,
  `
  CREATE TABLE watches (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    name TEXT NOT NULL,
    bot_id TEXT REFERENCES bots (id) ON DELETE SET NULL,
    model TEXT,
    condition_prompt TEXT NOT NULL,
    action_prompt TEXT NOT NULL,
    interval_minutes BIGINT NOT NULL,
    max_checks BIGINT NOT NULL,
    expires_at BIGINT,
    stop_on_fire INTEGER NOT NULL DEFAULT 1,
    run_without_asking INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run BIGINT,
    last_run BIGINT,
    run_count BIGINT NOT NULL DEFAULT 0,
    fired_count BIGINT NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX watches_by_profile ON watches (profile_id, enabled, next_run);
  CREATE TABLE watch_runs (
    id TEXT PRIMARY KEY,
    watch_id TEXT NOT NULL REFERENCES watches (id) ON DELETE CASCADE,
    outcome TEXT NOT NULL,
    summary TEXT,
    chat_id TEXT,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX watch_runs_by_watch ON watch_runs (watch_id, created_at DESC);
  CREATE TABLE hooks (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    name TEXT NOT NULL,
    event TEXT NOT NULL,
    bot_id TEXT REFERENCES bots (id) ON DELETE SET NULL,
    model TEXT,
    prompt TEXT NOT NULL,
    chat_id TEXT REFERENCES chats (id) ON DELETE CASCADE,
    run_without_asking INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    fire_count BIGINT NOT NULL DEFAULT 0,
    last_fired_at BIGINT,
    last_chat_id TEXT,
    last_error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX hooks_by_profile ON hooks (profile_id, event, enabled);
  `,
  `
  ALTER TABLE memories ADD COLUMN merged_into TEXT;
  CREATE TABLE consolidation_runs (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    scanned BIGINT NOT NULL DEFAULT 0,
    merged BIGINT NOT NULL DEFAULT 0,
    groups_merged BIGINT NOT NULL DEFAULT 0,
    detail TEXT NOT NULL DEFAULT '',
    error TEXT,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX consolidation_runs_by_profile ON consolidation_runs (profile_id, created_at DESC);
  `,
  `
  CREATE TABLE feed_items (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    read_at BIGINT
  );
  CREATE UNIQUE INDEX feed_items_by_source ON feed_items (profile_id, source);
  CREATE INDEX feed_items_by_profile ON feed_items (profile_id, created_at DESC);
  CREATE TABLE ideas (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    title TEXT NOT NULL,
    pitch TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'new',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX ideas_by_profile ON ideas (profile_id, state, created_at DESC);
  `,
  `
  CREATE TABLE media_items (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL,
    file_name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX media_items_by_profile ON media_items (profile_id, created_at DESC);
  `,
  `
  CREATE TABLE connectors (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    scopes TEXT NOT NULL,
    connected_at BIGINT NOT NULL,
    refreshed_at BIGINT NOT NULL
  );
  `,
  `
  CREATE TABLE script_tools (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    inputs TEXT NOT NULL,
    script TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX script_tools_by_profile ON script_tools (profile_id);
  `,
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL,
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    profiles TEXT NOT NULL DEFAULT '[]',
    disabled INTEGER NOT NULL DEFAULT 0,
    default_password TEXT,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE login_throttles (
    username TEXT PRIMARY KEY,
    failures BIGINT NOT NULL,
    locked_until BIGINT NOT NULL
  );
  ALTER TABLE auth_sessions ADD COLUMN user_id TEXT;
  ALTER TABLE auth_sessions ADD COLUMN selected_profile TEXT;
  `,
  `
  -- Hardening pass. Append-only: nothing here drops a column, and users.profiles stays
  -- authoritative so an older build keeps working against the same database.
  ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner', 'member'));
  CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (lower(email)) WHERE email IS NOT NULL;
  CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions (user_id);
  `,
  `
  -- Normalized user↔profile grants with real foreign keys. Backfilled from the
  -- users.profiles JSON inside this same transaction, so a failure rolls back whole thing.
  CREATE TABLE user_profiles (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, profile_id)
  );
  CREATE INDEX IF NOT EXISTS user_profiles_profile ON user_profiles (profile_id);
  INSERT INTO user_profiles (user_id, profile_id, created_at)
  SELECT u.id, p.value, u.created_at
  FROM users u
  CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(u.profiles::jsonb, '[]'::jsonb)) AS p(value)
  WHERE EXISTS (SELECT 1 FROM profiles pr WHERE pr.id = p.value)
  ON CONFLICT (user_id, profile_id) DO NOTHING;
  `,
  `
  -- Watches look at a page or a tool themselves, skip checks when nothing changed, act only
  -- when the answer turns, keep a short notebook, and can alert Telegram with a picture.
  ALTER TABLE watches ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'bot';
  ALTER TABLE watches ADD COLUMN source_target TEXT NOT NULL DEFAULT '';
  ALTER TABLE watches ADD COLUMN source_args TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE watches ADD COLUMN source_picture INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE watches ADD COLUMN source_signed_in INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE watches ADD COLUMN fire_when TEXT NOT NULL DEFAULT 'yes';
  ALTER TABLE watches ADD COLUMN check_model TEXT;
  ALTER TABLE watches ADD COLUMN notify_telegram INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE watches ADD COLUMN notebook TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE watches ADD COLUMN last_answer INTEGER;
  ALTER TABLE watches ADD COLUMN last_fingerprint TEXT;
  ALTER TABLE watch_runs ADD COLUMN image TEXT;
  `,
  `
  -- A watch can wait for an answer to hold for several checks before it fires, and each run
  -- keeps a short structured note about why it skipped, waited or fired.
  ALTER TABLE watches ADD COLUMN confirmations INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE watch_runs ADD COLUMN detail TEXT;
  `,
  `
  -- A watch can read one typed fact locally instead of asking a model. Opt-in per watch;
  -- 'model' keeps the existing behaviour when the local runtime is not installed.
  ALTER TABLE watches ADD COLUMN quick_recipe TEXT NOT NULL DEFAULT 'model';
  `,
  `
  ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_servers TEXT NOT NULL DEFAULT '[]';
  `,
  `
  ALTER TABLE bots ADD COLUMN IF NOT EXISTS signature TEXT NOT NULL DEFAULT '';
  `,
  `
  ALTER TABLE chats ADD COLUMN automated INTEGER NOT NULL DEFAULT 0;
  UPDATE chats SET automated = 1 WHERE id IN (SELECT chat_id FROM routine_runs WHERE chat_id IS NOT NULL);
  `,
];

export async function openDatabase(url: string): Promise<Db> {
  const db = new Db(url);
  await db.migrate();
  return db;
}
