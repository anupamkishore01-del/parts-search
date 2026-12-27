import Fastify, { type FastifyInstance } from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { type Cache, type Counters, getCached, putCached } from "./cache.js";
import { type Pool, type Revision, revision, transaction } from "./db.js";
import type { PoolClient } from "pg";
import {
  ApiError,
  type SearchInput,
  availability,
  detail,
  readCursor,
  search,
  searchIdentity,
  searchInput,
} from "./search.js";

const string = { type: "string" } as const;
const integer = { type: "integer" } as const;
const idSchema = { ...integer, minimum: 1, maximum: 2147483647 };
const object = (
  properties: Record<string, object>,
  required = Object.keys(properties),
) => ({ type: "object", additionalProperties: false, properties, required });
const partFields = {
  id: idSchema,
  sku: string,
  name: string,
  category: {
    type: "string",
    enum: ["connector", "sensor", "resistor", "controller"],
  },
  specification: string,
};
const errorSchema = object({ code: string, message: string });
const idParameters = object({ id: idSchema });
const location = {
  ...string,
  pattern: "^[a-z][a-z0-9-]{0,31}$",
  examples: ["analog"],
};

type Dependencies = {
  pool: Pool;
  cache?: Cache;
  namespace?: string;
  beforeFill?: (key: string) => Promise<void>;
};

export async function buildApp({
  pool,
  cache,
  namespace = "parts:v1",
  beforeFill,
}: Dependencies) {
  const app = Fastify({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: true } },
  });
  await app.register(swagger, {
    openapi: {
      info: { title: "Parts Search API", version: "1.0.0" },
      tags: [{ name: "Parts" }, { name: "Diagnostics" }],
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });
  const counters: Counters = {
    hit: 0,
    miss: 0,
    fallback: 0,
    disabled: 0,
    writeError: 0,
  };

  async function read<T>(
    stockSensitive: boolean,
    identity: string,
    load: (db: PoolClient, rev: Revision) => Promise<T>,
    validate?: (rev: Revision) => void,
  ): Promise<T> {
    const key = (rev: Revision) =>
      [
        namespace,
        rev.epoch,
        rev.catalogue,
        stockSensitive ? rev.stock : "-",
        identity,
      ].join(":");

    if (cache) {
      const current = await revision(pool);
      validate?.(current);
      const hit = await getCached(cache, key(current), counters);
      if (hit !== undefined) return hit as T;
    } else {
      counters.disabled++;
    }

    const result = await transaction(
      pool,
      async (db) => {
        const snapshot = await revision(db);
        return { key: key(snapshot), value: await load(db, snapshot) };
      },
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    if (cache) {
      // A late fill keeps its snapshot key even if an adjustment committed in the meantime.
      await beforeFill?.(result.key);
      await putCached(cache, result.key, result.value, counters);
    }
    return result.value;
  }

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ApiError)
      return reply
        .code(error.statusCode)
        .send({ code: error.code, message: error.message });
    if ((error as { validation?: unknown }).validation) {
      return reply
        .code(400)
        .send({ code: "INVALID_REQUEST", message: (error as Error).message });
    }
    req.log.error(error);
    return reply.code(500).send({
      code: "INTERNAL_ERROR",
      message: "The request could not be completed.",
    });
  });
  app.get<{ Querystring: SearchInput }>(
    "/parts/search",
    {
      schema: {
        tags: ["Parts"],
        summary: "Find parts by code or catalogue text",
        description:
          "Exact code, then code prefix, then full-text relevance. Keep query parameters and page size fixed when using a cursor. Restart at page one on 409 CURSOR_EXPIRED.",
        querystring: object(
          {
            q: {
              ...string,
              minLength: 1,
              maxLength: 120,
              pattern: "^[^\\u0000]*$",
              examples: ["JX-010"],
            },
            limit: { ...integer, minimum: 1, maximum: 50, default: 25 },
            location,
            inStock: { type: "boolean", default: false },
            cursor: { ...string, minLength: 1, maxLength: 1024 },
          },
          ["q"],
        ),
        response: {
          200: object({
            items: { type: "array", items: object(partFields) },
            nextCursor: { ...string, nullable: true },
          }),
          400: errorSchema,
          409: errorSchema,
        },
      },
    },
    async (request) => {
      const input = searchInput(request.query);
      return read(
        Boolean(input.inStock),
        "search:" + searchIdentity(input) + ":" + (input.cursor ?? "-"),
        (db, rev) => search(db, input, rev, readCursor(input, rev)),
        (rev) => readCursor(input, rev),
      );
    },
  );

  app.get<{ Params: { id: number } }>(
    "/parts/:id",
    {
      schema: {
        tags: ["Parts"],
        summary: "Read catalogue details",
        params: idParameters,
        response: {
          200: object({ ...partFields, aliases: string }),
          400: errorSchema,
          404: errorSchema,
        },
      },
    },
    async ({ params: { id } }) =>
      read(false, "detail:" + id, (db) => detail(db, id)),
  );

  app.get<{ Params: { id: number } }>(
    "/parts/:id/availability",
    {
      schema: {
        tags: ["Parts"],
        summary: "Read per-lab availability",
        params: idParameters,
        response: {
          200: object({
            id: idSchema,
            stock: {
              type: "array",
              items: object({
                location,
                lab: string,
                quantity: { ...integer, minimum: 0 },
              }),
            },
          }),
          400: errorSchema,
          404: errorSchema,
        },
      },
    },
    async ({ params: { id } }) =>
      read(true, "availability:" + id, (db) => availability(db, id)),
  );

  app.get(
    "/metrics",
    {
      schema: {
        tags: ["Diagnostics"],
        summary: "Read per-process cache counters",
        response: {
          200: object({
            hit: integer,
            miss: integer,
            fallback: integer,
            disabled: integer,
            writeError: integer,
          }),
        },
      },
    },
    async () => counters,
  );
  return app;
}

export async function listenLocal(app: FastifyInstance, port: number) {
  return app.listen({ host: "127.0.0.1", port });
}
