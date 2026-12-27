import { createPool, databaseUrl, migrate } from "./db.js";
import { seed } from "./seed.js";
import { adjustStock } from "./stock.js";
import { ApiError } from "./search.js";

const [action, ...args] = process.argv.slice(2);
const pool = createPool();
try {
  if (action === "migrate" && args.length === 0) {
    await migrate(pool);
    console.log("Migrations applied.");
  } else if (
    action === "seed" &&
    (args.length === 0 || (args.length === 1 && args[0] === "fixture"))
  ) {
    const mode = args[0] === "fixture" ? "fixture" : "benchmark";
    await seed(pool, mode);
    console.log("Seeded " + mode + " catalogue.");
  } else if (action === "stock" && args.length === 4) {
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(
        new URL(databaseUrl()).hostname,
      )
    ) {
      throw new Error(
        "The demo stock command requires a loopback PostgreSQL URL.",
      );
    }
    const [operationId, partId, location, delta] = args;
    console.log(
      JSON.stringify(
        await adjustStock(pool, {
          operationId,
          partId: Number(partId),
          location,
          delta: Number(delta),
        }),
      ),
    );
  } else {
    throw new Error(
      "Use migrate, seed [fixture], or stock <uuid> <part-id> <lab-code> <delta>.",
    );
  }
} catch (error) {
  console.error(
    error instanceof ApiError ? `${error.code} ${error.message}` : error,
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
