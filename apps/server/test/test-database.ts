import { randomBytes } from "node:crypto";
import pg from "pg";

const adminUrl = () => {
  const url = process.env.SYSMATE_TEST_ADMIN_URL;
  if (!url) throw new Error("Run tests through scripts/with-test-postgres.sh");
  return url;
};

export async function queryTestDatabase(url: string, sql: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(sql, values)).rows;
  } finally {
    await client.end();
  }
}

/** A fresh database, so test files can run side by side. */
export async function createTestDatabase(): Promise<string> {
  const name = `sysmate_test_${randomBytes(6).toString("hex")}`;
  await queryTestDatabase(adminUrl(), `CREATE DATABASE ${name}`);
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

export async function resetTestDatabase(url: string): Promise<void> {
  await queryTestDatabase(url, "DROP SCHEMA public CASCADE; CREATE SCHEMA public");
}

/** Locks one row for a while, the way a busy database would make every write to it wait. */
export async function holdTestRow(url: string, table: "routines" | "watches", id: string, ms: number): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
    await new Promise((resolve) => setTimeout(resolve, ms));
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}
