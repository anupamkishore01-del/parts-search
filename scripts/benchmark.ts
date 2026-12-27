import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { type FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createCache, type Counters } from "../src/cache.js";
import { disposableDatabase, migrate } from "../src/db.js";
import { seed } from "../src/seed.js";

const concurrency = 8;
const warmupCount = 32;
const input = Array.from({ length: 60 }, (_, index) => {
  const n = 1001 + index * 4;
  const code = String(n).padStart(5, "0");
  return [
    "/parts/search?q=SN-" + code,
    "/parts/search?q=SN-" +
      String(100 + index).padStart(4, "0") +
      "&limit=10&location=robotics&inStock=true",
    "/parts/search?q=photodetector%20" + code,
    index % 2 === 0
      ? "/parts/" + (1000 + n)
      : "/parts/" + (1000 + n) + "/availability",
  ];
}).flat();
assert.equal(new Set(input).size, input.length);

async function run(app: FastifyInstance, paths: string[]) {
  const outcomes: { url: string; ms: number; status: number; body: string }[] =
    [];
  let next = 0;
  async function worker() {
    while (next < paths.length) {
      const index = next++;
      const url = paths[index];
      const start = performance.now();
      try {
        const response = await app.inject(url);
        outcomes[index] = {
          url,
          ms: performance.now() - start,
          status: response.statusCode,
          body: response.body,
        };
      } catch (error) {
        outcomes[index] = {
          url,
          ms: performance.now() - start,
          status: 0,
          body: String(error),
        };
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return outcomes;
}

const output = process.argv[2] ?? "benchmark-results.json";
await mkdir(dirname(output), { recursive: true });
await disposableDatabase(async (pool) => {
  await migrate(pool);
  await seed(pool, "benchmark");
  const cache = createCache();
  try {
    const redisInfo = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Redis did not become ready")),
        5000,
      );
      const check = () => {
        clearTimeout(timer);
        cache.info("server").then(resolve, reject);
      };
      if (cache.status === "ready") check();
      else cache.once("ready", check);
    });
    const os = {
      platform: platform(),
      release: release(),
      architecture: arch(),
      cpu: cpus()[0]?.model,
      logicalCpus: cpus().length,
      ramBytes: totalmem(),
      node: process.version,
      postgres: (await pool.query("SHOW server_version")).rows[0]
        .server_version,
      redis: /^redis_version:(.+)\r?$/m.exec(redisInfo)?.[1].trim(),
    };
    const catalogueSize = (
      await pool.query("SELECT count(*)::int AS count FROM parts")
    ).rows[0].count;
    const results = [];
    let expected: string[] | undefined;
    for (const mode of ["uncached", "cold", "warm"] as const) {
      const options = { pool, cache: mode === "uncached" ? undefined : cache };
      const app = await buildApp({
        ...options,
        namespace: "bench:" + randomUUID(),
      });
      const warmup = await buildApp({
        ...options,
        namespace: "bench:warmup:" + randomUUID(),
      });
      try {
        const warmupResults = await run(warmup, input.slice(0, warmupCount));
        const primed = mode === "warm" ? await run(app, input) : [];
        const before = (await app.inject("/metrics")).json<Counters>();
        const measured = await run(app, input);
        const after = (await app.inject("/metrics")).json<Counters>();
        const counters = Object.fromEntries(
          Object.entries(after).map(([key, value]) => [
            key,
            value - before[key as keyof Counters],
          ]),
        );
        const good = measured
          .filter((response) => response.status === 200)
          .map((response) => response.ms)
          .sort((a, b) => a - b);
        const payloads = measured.map((response) => response.body);
        expected ??= payloads;
        results.push({
          mode,
          concurrency,
          warmupRequests: warmupResults.length,
          primingRequests: primed.length,
          requestCount: measured.length,
          failures: measured.length - good.length,
          warmupFailures: [...warmupResults, ...primed].filter(
            (response) => response.status !== 200,
          ).length,
          equalToUncached: payloads.every(
            (body, index) => body === expected![index],
          ),
          payloadDigest: createHash("sha256")
            .update(JSON.stringify(payloads))
            .digest("hex"),
          medianMs: good.length
            ? (good[Math.floor((good.length - 1) / 2)] +
                good[Math.floor(good.length / 2)]) /
              2
            : null,
          p95Ms: good.length ? good[Math.ceil(good.length * 0.95) - 1] : null,
          counters,
          samples: measured.map(({ url, ms, status, body }) => ({
            url,
            ms,
            status,
            ...(status === 200 ? {} : { error: body }),
          })),
        });
      } finally {
        await app.close();
        await warmup.close();
      }
    }
    await writeFile(
      output,
      JSON.stringify({ catalogueSize, machine: os, results }, null, 2) + "\n",
    );
    for (const {
      mode,
      failures,
      equalToUncached,
      counters,
      warmupFailures,
    } of results) {
      assert.equal(failures + warmupFailures, 0, mode + " request failures");
      assert.ok(equalToUncached, mode + " returned differing responses");
      assert.equal(
        counters[
          mode === "warm" ? "hit" : mode === "cold" ? "miss" : "disabled"
        ],
        input.length,
      );
      assert.equal(counters.fallback + counters.writeError, 0);
    }
    console.table(
      results.map(({ mode, requestCount, medianMs, p95Ms, failures }) => ({
        mode,
        requestCount,
        medianMs,
        p95Ms,
        failures,
      })),
    );
    console.log(
      "All measured responses match uncached responses. Raw output in " +
        output,
    );
  } finally {
    cache.disconnect();
  }
});
