# Backend Developer Intern walkthrough

## Make the ranking example yours

The three similar codes are `JX-010`, `JX-010A`, and `JX010`. Edit their rows in [the seed fixture](../src/seed.ts) to use your own lab codes, preserving the IDs and giving the codes the same relationships. Update the query strings and expected results in [the integration test](../test/integration.test.ts) and [the scripted demo](../scripts/demo.ts). Update the alias on the barrel adapter if you want to keep demonstrating the full-text tier. Rebuild and run `npm.cmd test` and `npm.cmd run demo`.

| Input    | First match    | Why                                                                                                                                    |
| -------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `JX-010` | ID 1, `JX-010` | Exact match. ID 2, `JX-010A`, is a prefix match and comes second. ID 9, `BH-206`, matches through its catalogue alias and comes third. |
| `JX010`  | ID 3, `JX010`  | Exact match with no hyphen. Changing punctuation changes SKU equality, and the leading zero stays significant.                         |

In [search.ts](../src/search.ts), compare the `CASE` expressions to the final `ORDER BY`. Then request `NT-005` at limit one. Two records share the exact code, so the cursor steps from ID 4 to 5 and then the prefix ID 6. The cursor comparison asks for ranks below the last row, or larger IDs among rows tied on both ranks. If the catalogue changes, the next request gets 409 and can restart without the cursor.

For the plan portion, point to the `SN-01001` request in [the evidence](evidence.md). Both plan runs execute the SQL used by the search route with the same fixture and predicate. Look at how the plan gathers candidate rows and where it sorts them by computed rank.

## Two possible resume bullets

- Built a Fastify and PostgreSQL parts API with punctuation-preserving SKU ranking, full-text fallback, and revision-bound keyset pagination. Verified exact, prefix and ID tie ordering in PostgreSQL integration tests.
- Implemented idempotent PostgreSQL stock adjustments and revision-keyed Redis caching. Tested concurrent decrements, stale-fill isolation, and Redis timeout and recovery, and benchmarked response equality across cache modes on a 12,009-part synthetic catalogue.

## How can a slow cache fill reintroduce an old stock count after invalidation?

Suppose a cache miss reads quantity 3 at stock revision 1 and pauses before writing to Redis. A stock command commits quantity 5 at revision 2. If the command invalidates a single unversioned key by deleting it, the earlier reader can resume and write 3 back to that same key. Every subsequent hit can now return 3 until another invalidation or the TTL.

Walk through [the request reader](../src/app.ts). It reads the revision and quantity in one PostgreSQL repeatable-read transaction. The result carries the key for that transaction, so the old request can write 3 only under revision 1. [The writer](../src/stock.ts) commits the new quantity and increments the revision in the same database transaction. Every request that reads the revision after the commit looks up revision 2. Redis can hold both keys briefly, and the old key expires after 60 seconds.

Finish with the delayed-fill case in [the integration test](../test/integration.test.ts). The test pauses the first fill, commits the change, reads 5, then releases the paused fill. It checks the old key still contains 3 and a subsequent request hits the new key and returns 5. The paused request itself also returns 3 because it began before the commit.
