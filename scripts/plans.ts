import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { disposableDatabase, migrate } from "../src/db.js";
import { searchInput, searchParameters, searchSql } from "../src/search.js";
import { seed } from "../src/seed.js";

const output = process.argv[2] ?? "plan-results";
await mkdir(output, { recursive: true });
await disposableDatabase(async (pool) => {
  const input = searchInput({ q: "SN-01001", limit: 25 });
  const parameters = searchParameters(input, null);
  await migrate(pool, "001");
  await seed(pool, "benchmark");
  const count = (await pool.query("SELECT count(*)::int AS count FROM parts"))
    .rows[0].count;
  const version = (await pool.query("SHOW server_version")).rows[0]
    .server_version;
  console.log(JSON.stringify({ input, count, version }));
  async function capture(phase: string) {
    const data = await pool.query(searchSql, parameters);
    const plan = await pool.query(
      "EXPLAIN (ANALYZE, BUFFERS, SETTINGS) " + searchSql,
      parameters,
    );
    const lines = plan.rows.map((row) => row["QUERY PLAN"]).join("\n") + "\n";
    const target = join(output, phase + ".txt");
    await writeFile(target, lines);
    console.log(target + "\n" + lines);
    return data.rows;
  }
  const before = await capture("before");
  await migrate(pool);
  const after = await capture("after");
  assert.deepEqual(after, before);
  assert.equal(after[0]?.sku, "SN-01001");
  console.log("Rows match before and after migration 002.");
});
