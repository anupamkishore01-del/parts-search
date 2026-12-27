import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { Revision } from "./db.js";

export class ApiError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export type SearchInput = {
  q: string;
  limit: number;
  location?: string;
  inStock?: boolean;
  cursor?: string;
};
type Position = [tier: number, score: number, id: number];
const sort = "sku-exact-prefix-fts-v1";

export function normalizeQuery(value: string) {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

export function searchInput(input: SearchInput): SearchInput {
  const q = normalizeQuery(input.q);
  if (!q)
    throw new ApiError(
      400,
      "INVALID_QUERY",
      "Enter a part code or search term.",
    );
  return {
    q,
    limit: input.limit,
    location: input.location,
    inStock: input.inStock === true,
    cursor: input.cursor,
  };
}

export function searchIdentity(input: SearchInput) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        sort,
        input.q,
        input.location ?? null,
        input.inStock,
        input.limit,
      ]),
    )
    .digest("hex");
}

function cursorRevision(input: SearchInput, rev: Revision) {
  return [rev.epoch, rev.catalogue, input.inStock ? rev.stock : null].join(":");
}

export function encodeCursor(
  input: SearchInput,
  rev: Revision,
  position: Position,
) {
  return Buffer.from(
    JSON.stringify([
      searchIdentity(input),
      cursorRevision(input, rev),
      position,
    ]),
  ).toString("base64url");
}

export function readCursor(input: SearchInput, rev: Revision): Position | null {
  if (input.cursor === undefined) return null;
  let decoded: unknown;
  try {
    const raw = Buffer.from(input.cursor, "base64url");
    if (raw.toString("base64url") !== input.cursor)
      throw new Error("Invalid encoding");
    decoded = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ApiError(
      400,
      "INVALID_CURSOR",
      "Use the cursor returned by search.",
    );
  }
  if (!Array.isArray(decoded) || decoded.length !== 3) {
    throw new ApiError(
      400,
      "INVALID_CURSOR",
      "Use the cursor returned by search.",
    );
  }
  const [identity, version, position] = decoded;
  if (
    identity !== searchIdentity(input) ||
    typeof version !== "string" ||
    !Array.isArray(position) ||
    position.length !== 3 ||
    !position.every(
      (value) => Number.isInteger(value) && value >= 0 && value <= 2147483647,
    ) ||
    position[0] > 2 ||
    position[2] < 1
  ) {
    throw new ApiError(
      400,
      "INVALID_CURSOR",
      "Use the cursor with its original query, filters and page size.",
    );
  }
  if (version !== cursorRevision(input, rev)) {
    throw new ApiError(
      409,
      "CURSOR_EXPIRED",
      "Repeat the request without a cursor.",
    );
  }
  return position as Position;
}

export function prefixPattern(q: string) {
  return q.replace(/[\\%_]/g, "\\$&") + "%";
}

export const searchSql = `
  WITH ranked AS (
    SELECT p.id, p.sku, p.name, p.category, p.specification,
      CASE WHEN p.sku_normalized = $1 THEN 2
           WHEN p.sku_normalized LIKE $2 THEN 1 ELSE 0 END AS tier,
      CASE WHEN p.sku_normalized LIKE $2 THEN 0
           ELSE round(ts_rank_cd(p.search_vector, plainto_tsquery('simple', $1), 32) * 1000000)::int END AS score
    FROM parts p
    WHERE (p.sku_normalized LIKE $2 OR p.search_vector @@ plainto_tsquery('simple', $1))
      AND (($3::text IS NULL AND NOT $4::boolean) OR EXISTS (
        SELECT 1 FROM inventory i
        WHERE i.part_id = p.id AND ($3 IS NULL OR i.lab_code = $3)
          AND (NOT $4 OR i.quantity > 0)
      ))
  )
  SELECT id, sku, name, category, specification, tier, score FROM ranked
  WHERE $5::int IS NULL OR (tier, score, -id) < ($5, $6::int, -$7::int)
  ORDER BY tier DESC, score DESC, id ASC LIMIT $8
`;

export function searchParameters(
  input: SearchInput,
  position: Position | null,
) {
  return [
    input.q,
    prefixPattern(input.q),
    input.location ?? null,
    input.inStock,
    position?.[0] ?? null,
    position?.[1] ?? null,
    position?.[2] ?? null,
    input.limit + 1,
  ];
}

export type Part = {
  id: number;
  sku: string;
  name: string;
  category: string;
  specification: string;
};
type RankedPart = Part & { tier: number; score: number };

export async function search(
  db: PoolClient,
  input: SearchInput,
  rev: Revision,
  position: Position | null,
) {
  const { rows } = await db.query<RankedPart>(
    searchSql,
    searchParameters(input, position),
  );
  const visible = rows.slice(0, input.limit);
  const last = visible.at(-1);
  return {
    items: visible.map(({ tier, score, ...part }) => part),
    nextCursor:
      rows.length > input.limit && last
        ? encodeCursor(input, rev, [last.tier, last.score, last.id])
        : null,
  };
}

export async function detail(db: PoolClient, id: number) {
  const { rows } = await db.query<Part & { aliases: string }>(
    "SELECT id, sku, name, category, specification, aliases FROM parts WHERE id = $1",
    [id],
  );
  if (!rows[0]) throw new ApiError(404, "PART_NOT_FOUND", "Part not found.");
  return rows[0];
}

export async function availability(db: PoolClient, id: number) {
  const exists = await db.query("SELECT 1 FROM parts WHERE id = $1", [id]);
  if (!exists.rowCount)
    throw new ApiError(404, "PART_NOT_FOUND", "Part not found.");
  const { rows } = await db.query<{
    location: string;
    lab: string;
    quantity: number;
  }>(
    `SELECT i.lab_code AS location, l.name AS lab, i.quantity
      FROM inventory i JOIN labs l ON l.code = i.lab_code
      WHERE i.part_id = $1 ORDER BY i.lab_code`,
    [id],
  );
  return { id, stock: rows };
}
