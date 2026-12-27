import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ApiError,
  encodeCursor,
  normalizeQuery,
  prefixPattern,
  readCursor,
  searchInput,
} from "../src/search.js";
import { fixture } from "../src/seed.js";

const revision = {
  epoch: "2f4fab54-3c2c-4dda-887f-cf4fba5f313c",
  catalogue: "4",
  stock: "9",
};

test("pure SKU fixture preserves zeroes, dots and hyphens", () => {
  const examples = ["JX-010", "JX-010A", "JX010", "MC.008"];
  const known = fixture.map((row) => normalizeQuery(row[1]));
  for (const code of examples)
    assert.ok(known.includes(normalizeQuery(" " + code + " ")));
  assert.equal(new Set(examples.map(normalizeQuery)).size, 4);
  assert.equal(normalizeQuery("  POLARISED \t Socket  "), "polarised socket");
  assert.equal(prefixPattern("r_005%"), "r\\_005\\%%");
  assert.throws(() => searchInput({ q: " \t ", limit: 25 }), ApiError);
});

test("cursor includes the keyset tuple and rejects misbound queries and revisions", () => {
  const input = searchInput({
    q: " NT-005 ",
    limit: 1,
    location: "analog",
    inStock: true,
  });
  const cursor = encodeCursor(input, revision, [2, 0, 4]);
  assert.deepEqual(readCursor({ ...input, cursor }, revision), [2, 0, 4]);
  assert.throws(() => readCursor({ ...input, cursor, limit: 2 }, revision), {
    statusCode: 400,
  });
  assert.throws(
    () => readCursor({ ...input, cursor }, { ...revision, stock: "10" }),
    { statusCode: 409 },
  );
  assert.throws(
    () => readCursor({ ...input, cursor: cursor + "=" }, revision),
    { statusCode: 400 },
  );
  const catalogueOnly = { ...input, inStock: false };
  const token = encodeCursor(catalogueOnly, revision, [2, 0, 4]);
  assert.deepEqual(
    readCursor(
      { ...catalogueOnly, cursor: token },
      { ...revision, stock: "10" },
    ),
    [2, 0, 4],
  );
});
