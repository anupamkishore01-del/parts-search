import { buildApp, listenLocal } from "./app.js";
import { createCache } from "./cache.js";
import { createPool } from "./db.js";

const pool = createPool();
const cache = createCache();
try {
  const app = await buildApp({ pool, cache });
  app.addHook("onClose", async () => {
    cache.disconnect();
    await pool.end();
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void app.close());
  }
  console.log(
    "Parts Search API listening at " +
      (await listenLocal(app, Number(process.env.PORT ?? 3000))),
  );
} catch (error) {
  cache.disconnect();
  await pool.end();
  throw error;
}
