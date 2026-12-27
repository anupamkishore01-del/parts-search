import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildApp, listenLocal } from "../src/app.js";
import { createCache } from "../src/cache.js";
import { disposableDatabase, migrate } from "../src/db.js";
import { seed } from "../src/seed.js";

await disposableDatabase(async (pool, url) => {
  await migrate(pool);
  await seed(pool, "fixture");
  const cache = createCache();
  const app = await buildApp({ pool, cache });
  try {
    const address = await listenLocal(app, 0);
    async function get<T>(path: string): Promise<T> {
      const response = await fetch(address + path);
      assert.equal(response.status, 200, path);
      return (await response.json()) as T;
    }
    async function report(path: string) {
      const result = await get(path);
      console.log("GET " + path + " => " + JSON.stringify(result));
      return result;
    }
    const search = (await report("/parts/search?q=JX-010&limit=3")) as {
      items: { id: number }[];
    };
    assert.deepEqual(
      search.items.map((part) => part.id),
      [1, 2, 9],
    );
    await report("/parts/search?q=JX010");
    await report("/parts/1");
    const path = "/parts/1/availability";
    const before = (await report(path)) as { stock: { quantity: number }[] };
    await get(path);
    assert.deepEqual(
      before.stock.map((row) => row.quantity),
      [3, 0],
    );
    const robotics = "/parts/search?q=JX-010&location=robotics&inStock=true";
    const filteredBefore = (await report(robotics)) as {
      items: { id: number }[];
    };
    assert.deepEqual(
      filteredBefore.items.map((part) => part.id),
      [2, 9],
    );

    async function stock(uuid: string, location: string, delta: string) {
      const params = ["stock", uuid, "1", location, delta];
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...params],
        { env: { ...process.env, DATABASE_URL: url } },
      );
      console.log(params.join(" ") + " => " + stdout.trim());
    }
    await stock("88046780-6880-49e1-8f64-9b9ef41dae13", "analog", "-1");
    await stock("fdb7e20d-8ee2-4a9c-9eef-42f9cf2c80eb", "robotics", "1");
    const after = (await report(path)) as { stock: { quantity: number }[] };
    assert.deepEqual(
      after.stock.map((row) => row.quantity),
      [2, 1],
    );
    const filtered = (await report(robotics)) as { items: { id: number }[] };
    assert.equal(filtered.items[0]?.id, 1);
    await report("/metrics");
    console.log("Demo passed.");
  } finally {
    cache.disconnect();
    await app.close();
  }
});
