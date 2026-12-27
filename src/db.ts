import pg, { type PoolClient } from "pg";
import { readFile, readdir } from "node:fs/promises";

export const databaseUrl = () =>
  process.env.DATABASE_URL ?? "postgresql://parts@127.0.0.1:54329/parts";
export const redisUrl = () =>
  process.env.REDIS_URL ?? "redis://127.0.0.1:56379";
export const createPool = (connectionString = databaseUrl()) =>
  new pg.Pool({
    connectionString,
    max: 16,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
export type Pool = ReturnType<typeof createPool>;

export async function transaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  begin = "BEGIN",
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query(begin);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export type Revision = { epoch: string; catalogue: string; stock: string };
export async function revision(db: Pool | PoolClient): Promise<Revision> {
  const { rows } = await db.query<Revision>(
    "SELECT epoch, catalogue, stock FROM revisions",
  );
  if (!rows[0]) throw new Error("Catalogue revision row is missing");
  return rows[0];
}

export async function migrate(pool: Pool, through = "999") {
  const directory = new URL("../../migrations/", import.meta.url);
  await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(482201)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)",
    );
    const applied = new Set(
      (
        await client.query<{ name: string }>("SELECT name FROM migrations")
      ).rows.map((row) => row.name),
    );
    const files = (await readdir(directory))
      .filter((file) => /^\d{3}_.+\.sql$/.test(file))
      .sort();
    for (const file of files) {
      if (applied.has(file) || file.slice(0, 3) > through) continue;
      await client.query(await readFile(new URL(file, directory), "utf8"));
      await client.query("INSERT INTO migrations VALUES ($1)", [file]);
    }
  });
}

// Test and EXPLAIN runs get independent databases and always drop them on exit.
export async function disposableDatabase<T>(
  use: (pool: Pool, url: string) => Promise<T>,
): Promise<T> {
  const admin = createPool();
  const name = "parts_scratch_" + crypto.randomUUID().replaceAll("-", "");
  try {
    await admin.query("CREATE DATABASE " + name);
    try {
      const url = new URL(databaseUrl());
      url.pathname = "/" + name;
      const scratch = createPool(url.toString());
      try {
        return await use(scratch, url.toString());
      } finally {
        await scratch.end();
      }
    } finally {
      await admin.query("DROP DATABASE " + name);
    }
  } finally {
    await admin.end();
  }
}
