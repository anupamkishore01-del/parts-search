# Parts Search API

Find a synthetic electronics part and check stock across the Analog and Robotics labs. A search for `JX-010` puts the keyed connector first. The demo starts an HTTP server on a temporary loopback port, looks up that connector, and runs two stock commands. Analog goes from 3 to 2 and Robotics goes from 0 to 1. The Robotics in-stock search then includes the exact match.

## Local setup

Use Node.js 22.9 or newer, npm, and Docker with Compose. Extract the ZIP and open PowerShell. Change the first path to the extracted folder. The sample configuration uses credential-free, loopback-only development services.

```powershell
Set-Location -LiteralPath 'C:\path with spaces\parts-search'
Copy-Item -LiteralPath '.env.example' -Destination '.env'
docker compose up -d --wait
npm.cmd ci
npm.cmd run build
npm.cmd run migrate
npm.cmd run seed
```

Run the main demo with `npm.cmd run demo`. It creates and drops its own fixture database and leaves the 12,009-part development seed available for manual queries. The demo, integration tests, plans, and benchmark require a PostgreSQL role that can create databases. On macOS or Linux, use `npm` in place of `npm.cmd`.

## Try a lookup

Start the API with `npm.cmd start`. Open [Swagger UI](http://127.0.0.1:3000/docs/) or get the [OpenAPI JSON](http://127.0.0.1:3000/docs/json). Run the requests below in a second PowerShell window.

```powershell
$api = 'http://127.0.0.1:3000'
Invoke-RestMethod "$api/parts/search?q=JX-010&limit=3" | ConvertTo-Json -Depth 5
Invoke-RestMethod "$api/parts/1"
Invoke-RestMethod "$api/parts/1/availability" | ConvertTo-Json -Depth 5
Invoke-RestMethod "$api/parts/search?q=JX-010&location=robotics&inStock=true" | ConvertTo-Json -Depth 5
$first = Invoke-RestMethod "$api/parts/search?q=NT-005&limit=1"
Invoke-RestMethod "$api/parts/search?q=NT-005&limit=1&cursor=$($first.nextCursor)" | ConvertTo-Json -Depth 5
```

`location` filters to parts with an inventory entry at the lab. `inStock=true` requires a positive quantity at that lab, or at any lab when location is omitted. A syntactically valid but unknown lab returns an empty page. Page size defaults to 25 and is capped at 50. Stop paging when `nextCursor` is null. Keep the query, filters and page size consistent, and discard the cursor and restart on `409 CURSOR_EXPIRED`.

Run the local adjustment from the project directory to update the development database.

```powershell
$operation = [guid]::NewGuid().ToString()
npm.cmd run stock -- $operation 1 robotics 1
npm.cmd run stock -- $operation 1 robotics 1
```

The second invocation replays the first result. Reusing that UUID with new arguments produces `OPERATION_REUSED`. Seeding replaces the catalogue, balances and adjustment history in the selected database.

## Design

```mermaid
flowchart LR
  Read["GET search, detail or availability"] --> Rev["Read current PostgreSQL revision"]
  Rev --> Redis["Read revision-specific Redis key"]
  Redis -->|Hit| Response["Return response"]
  Redis -->|Miss or error| Snapshot["Read revision and data in one PostgreSQL snapshot"]
  Snapshot --> Fill["Fill the key for that snapshot"]
  Fill --> Response
  Write["Local stock CLI"] --> Commit["Commit balance, UUID and stock revision together"]
  Commit --> Rev
```

- Search trims and folds case while keeping punctuation and leading zeroes in the SKU comparison. A literal prefix uses escaped LIKE input. The PostgreSQL `simple` text dictionary searches name, aliases, specification and category with decreasing weights. Sort by exact, prefix, then text rank. Equal text ranks and equal SKU ranks use ascending numeric ID.
- The keyset cursor carries the rank tier, integer relevance score and last ID. Its binding includes the normalized query, filters, sort version and page size. It includes the catalogue epoch and revision, plus the stock revision for in-stock searches. The cursor is an unsigned navigation token and a client should treat it as opaque.
- Redis stores successful responses for 60 seconds under database epoch and revision keys. Detailed catalogue text and searches without an in-stock filter depend only on the catalogue revision. Availability and in-stock searches also depend on stock. A database revision read is required even for a cache hit. Changes made directly in SQL must maintain the same revision contract.
- Redis errors fall through to a PostgreSQL snapshot. Each Redis command has a 100 ms client deadline and offline queuing is disabled. A timed-out GET can be followed by a best-effort SET with its own deadline. `/metrics` counts hits, misses, fallbacks, disabled cache reads and write errors per process. A request that overlaps a commit can legitimately observe the earlier snapshot. A request started after commit reads the new revision.

## Checks and evidence

```powershell
npm.cmd run format:check
npm.cmd run build
npm.cmd test
npm.cmd run plans -- 'plan-results'
npm.cmd run benchmark -- 'benchmark-results.json'
docker compose down
```

[Evidence and handover](docs/evidence.md) links to the executed test log, demo transcript, SQL plans and raw latency samples. [Interview walkthrough](docs/interview.md) covers the lookups, two possible resume bullets, and the delayed-fill race.

The catalogue is synthetic, and benchmark requests use Fastify injection over one local stack. Stock adjustments serialize on a single revision row. This keeps the demo's balance, operation history and revision in one transaction and limits concurrent write throughput. Separate lab commands are independent adjustments.
