import assert from "node:assert/strict";
import {
  createConnection,
  createServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { createCache, type Cache } from "../src/cache.js";
import { disposableDatabase, migrate, redisUrl, revision } from "../src/db.js";
import { seed } from "../src/seed.js";
import { adjustStock } from "../src/stock.js";

async function waitForRedis(cache: Cache) {
  for (let i = 0; i < 100; i++) {
    if (
      cache.status === "ready" &&
      (await cache.ping().catch(() => "")) === "PONG"
    )
      return;
    await delay(50);
  }
  throw new Error("Redis did not become ready");
}

function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

// A real TCP hop lets the test sever Redis connections without shutting down a shared server.
async function redisProxy() {
  const target = new URL(redisUrl());
  const { hostname, port } = target;
  const connections = new Set<Socket>();
  let blocked = false;
  let paused = false;
  const upstreams = new Set<Socket>();
  const server = createServer((client) => {
    if (blocked) return client.destroy();
    const upstream = createConnection(Number(port || 6379), hostname);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    connections.add(client);
    upstreams.add(upstream);
    client.on("error", () => client.destroy());
    upstream.on("error", () => upstream.destroy());
    client.on("close", () => {
      connections.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      upstreams.delete(upstream);
      client.destroy();
    });
    client.pipe(upstream);
    upstream.pipe(client);
    if (paused) upstream.pause();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  target.hostname = "127.0.0.1";
  target.port = String((server.address() as AddressInfo).port);
  return {
    url: target.toString(),
    pause() {
      paused = true;
      for (const socket of upstreams) socket.pause();
    },
    block() {
      blocked = true;
      for (const socket of connections) socket.destroy();
    },
    restore() {
      blocked = false;
      paused = false;
    },
    async close() {
      for (const socket of connections) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

test("PostgreSQL and Redis integration", { timeout: 60000 }, async (suite) => {
  await disposableDatabase(async (pool) => {
    await migrate(pool);
    await migrate(pool);
    await seed(pool, "fixture");
    const cache = createCache();
    const app = await buildApp({ pool, cache });
    const ids = (response: { json(): { items: { id: number }[] } }) =>
      response.json().items.map((row) => row.id);
    const availability = "/parts/1/availability";
    const change = (
      delta: number,
      location = "analog",
      operationId = randomUUID(),
    ) => adjustStock(pool, { partId: 1, location, operationId, delta });
    try {
      await waitForRedis(cache);
      await suite.test(
        "hand-ranked exact, prefix, punctuation, FTS, location and ID ties",
        async () => {
          assert.deepEqual(
            ids(await app.inject("/parts/search?q=%20JX-010%20")),
            [1, 2, 9],
          );
          assert.deepEqual(ids(await app.inject("/parts/search?q=JX010")), [3]);
          assert.deepEqual(
            ids(await app.inject("/parts/search?q=NT-005")),
            [4, 5, 6],
          );
          assert.deepEqual(
            ids(await app.inject("/parts/search?q=thermistor%20probe")),
            [4, 5],
          );
          assert.deepEqual(
            ids(await app.inject("/parts/search?q=polarized%20socket")),
            [1, 2],
          );
          assert.deepEqual(
            ids(await app.inject("/parts/search?q=JX-010&location=robotics")),
            [1, 2, 9],
          );
          assert.deepEqual(
            ids(
              await app.inject(
                "/parts/search?q=JX-010&location=robotics&inStock=true",
              ),
            ),
            [2, 9],
          );
          assert.deepEqual(
            (await app.inject("/parts/search?q=absent")).json(),
            { items: [], nextCursor: null },
          );
          assert.equal((await app.inject("/parts/1")).json().sku, "JX-010");
          assert.equal((await app.inject("/parts/999")).statusCode, 404);
          assert.equal(
            (await app.inject("/parts/999/availability")).statusCode,
            404,
          );
          for (const url of [
            "/parts/search?q=%20",
            "/parts/search?q=x&limit=51",
            "/parts/search?q=x&foo=y",
            "/parts/search?q=x&q=y",
            "/parts/search?q=%00",
            "/parts/search?q=x&inStock=maybe",
            "/parts/0",
          ]) {
            assert.equal((await app.inject(url)).statusCode, 400, url);
          }
          const spec = (await app.inject("/docs/json")).json();
          assert.ok(spec.paths["/parts/search"].get.responses["200"]);
        },
      );

      await suite.test(
        "keyset pages and cursor misuse, stock revision and catalogue restart",
        async () => {
          const url = "/parts/search?q=NT-005&limit=1";
          const first = await app.inject(url);
          const second = await app.inject(
            url + "&cursor=" + first.json().nextCursor,
          );
          const third = await app.inject(
            url + "&cursor=" + second.json().nextCursor,
          );
          assert.deepEqual(
            [ids(first), ids(second), ids(third)],
            [[4], [5], [6]],
          );
          assert.equal(third.json().nextCursor, null);
          const cursor = first.json().nextCursor;
          for (const request of [
            "/parts/search?q=NT-006&limit=1&cursor=" + cursor,
            "/parts/search?q=NT-005&limit=2&cursor=" + cursor,
            url + "&location=analog&cursor=" + cursor,
            url + "&cursor=invalid",
          ])
            assert.equal(
              (await app.inject(request)).json().code,
              "INVALID_CURSOR",
            );

          const filtered = url + "&inStock=true";
          const filteredCursor = (await app.inject(filtered)).json().nextCursor;
          await change(1);
          assert.equal(
            (await app.inject(url + "&cursor=" + cursor)).statusCode,
            200,
          );
          assert.equal(
            (await app.inject(filtered + "&cursor=" + filteredCursor))
              .statusCode,
            409,
          );
          await seed(pool, "fixture");
          const expired = await app.inject(url + "&cursor=" + cursor);
          assert.equal(expired.statusCode, 409);
          assert.equal(expired.json().code, "CURSOR_EXPIRED");
          assert.deepEqual(ids(await app.inject(url)), [4]);
        },
      );

      await suite.test(
        "concurrent updates, guarded balances and idempotent operation UUIDs",
        async () => {
          const results = await Promise.allSettled([change(-2), change(-2)]);
          assert.equal(
            results.filter((result) => result.status === "fulfilled").length,
            1,
          );
          assert.equal(
            results.find((result) => result.status === "rejected")?.reason.code,
            "STOCK_RANGE",
          );
          assert.equal(
            (await app.inject(availability)).json().stock[0].quantity,
            1,
          );
          const operation = randomUUID();
          const version = BigInt((await revision(pool)).stock);
          const duplicate = await Promise.all([
            change(2, "robotics", operation),
            change(2, "robotics", operation),
          ]);
          assert.deepEqual(duplicate.map((result) => result.replayed).sort(), [
            false,
            true,
          ]);
          assert.equal(duplicate[0].quantity, 2);
          assert.equal(duplicate[1].quantity, 2);
          assert.equal(BigInt((await revision(pool)).stock), version + 1n);
          await assert.rejects(change(3, "robotics", operation), {
            code: "OPERATION_REUSED",
          });
          assert.equal(
            (await app.inject(availability)).json().stock[1].quantity,
            2,
          );
        },
      );

      await suite.test(
        "late fill writes old snapshot key and cannot repopulate the current revision",
        async () => {
          await seed(pool, "fixture");
          const namespace = "test:late:" + randomUUID();
          const reached = latch();
          const resume = latch();
          let firstKey: string | undefined;
          const delayed = await buildApp({
            pool,
            cache,
            namespace,
            beforeFill: async (key) => {
              if (firstKey) return;
              firstKey = key;
              reached.open();
              await resume.wait;
            },
          });
          const pending = delayed
            .inject(availability)
            .then((response) => response);
          try {
            await Promise.race([
              reached.wait,
              delay(2500, undefined, { ref: false }).then(() => {
                throw new Error("Cache fill never reached the barrier");
              }),
            ]);
            await change(2);
            const fresh = await delayed.inject(availability);
            assert.equal(fresh.json().stock[0].quantity, 5);
            resume.open();
            assert.equal((await pending).json().stock[0].quantity, 3);
            assert.equal(
              JSON.parse((await cache.get(firstKey!))!).stock[0].quantity,
              3,
            );
            assert.equal(
              (await delayed.inject(availability)).json().stock[0].quantity,
              5,
            );
            assert.equal((await delayed.inject("/metrics")).json().hit, 1);
          } finally {
            resume.open();
            await pending;
            await delayed.close();
          }
        },
      );

      await suite.test(
        "Redis blackhole and disconnect fall back, reconnect serves current revision",
        async () => {
          const proxy = await redisProxy();
          const linked = createCache(proxy.url);
          const resilient = await buildApp({
            pool,
            cache: linked,
            namespace: "test:outage:" + randomUUID(),
          });
          try {
            await waitForRedis(linked);
            const original = (await resilient.inject(availability)).json()
              .stock[0].quantity;
            proxy.pause();
            const started = performance.now();
            assert.equal(
              (await resilient.inject(availability)).json().stock[0].quantity,
              original,
            );
            assert.ok(performance.now() - started < 2000);
            proxy.block();
            await change(1);
            assert.equal(
              (await resilient.inject(availability)).json().stock[0].quantity,
              original + 1,
            );
            assert.equal(
              (await resilient.inject("/metrics")).json().fallback,
              2,
            );
            proxy.restore();
            await waitForRedis(linked);
            assert.equal(
              (await resilient.inject(availability)).json().stock[0].quantity,
              original + 1,
            );
            assert.equal(
              (await resilient.inject(availability)).json().stock[0].quantity,
              original + 1,
            );
            const counters = (await resilient.inject("/metrics")).json();
            assert.equal(counters.hit, 1);
            assert.equal(counters.miss, 2);
          } finally {
            linked.disconnect();
            await resilient.close();
            await proxy.close();
          }
        },
      );
    } finally {
      cache.disconnect();
      await app.close();
    }
  });
});
