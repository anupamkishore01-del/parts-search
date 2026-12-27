import { type Pool, transaction } from "./db.js";
import { ApiError } from "./search.js";

export type Adjustment = {
  operationId: string;
  partId: number;
  location: string;
  delta: number;
};
type Recorded = {
  part_id: number;
  lab_code: string;
  delta: number;
  quantity: number;
  stock_revision: string;
};

export async function adjustStock(pool: Pool, input: Adjustment) {
  const { operationId, partId, location, delta } = input;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      operationId,
    ) ||
    !Number.isInteger(partId) ||
    partId < 1 ||
    partId > 2147483647 ||
    !/^[a-z][a-z0-9-]{0,31}$/.test(location) ||
    !Number.isInteger(delta) ||
    delta === 0 ||
    Math.abs(delta) > 2147483647
  )
    throw new ApiError(
      400,
      "INVALID_ADJUSTMENT",
      "Supply a UUID, part ID, lab code and nonzero integer delta.",
    );

  return transaction(pool, async (client) => {
    // Stock writers and reseeds serialize here. The revision and quantities commit together.
    await client.query("SELECT 1 FROM revisions FOR UPDATE");
    const previous = (
      await client.query<Recorded>(
        "SELECT part_id, lab_code, delta, quantity, stock_revision FROM adjustments WHERE operation_id = $1",
        [operationId],
      )
    ).rows[0];
    if (previous) {
      if (
        previous.part_id !== partId ||
        previous.lab_code !== location ||
        previous.delta !== delta
      ) {
        throw new ApiError(
          409,
          "OPERATION_REUSED",
          "This operation UUID already represents a different adjustment.",
        );
      }
      return {
        quantity: previous.quantity,
        stockRevision: previous.stock_revision,
        replayed: true,
      };
    }
    const current = (
      await client.query<{ quantity: number }>(
        "SELECT quantity FROM inventory WHERE part_id = $1 AND lab_code = $2",
        [partId, location],
      )
    ).rows[0];
    if (!current)
      throw new ApiError(
        404,
        "STOCK_NOT_FOUND",
        "Part and lab inventory entry not found.",
      );
    const quantity = current.quantity + delta;
    if (quantity < 0 || quantity > 2147483647) {
      throw new ApiError(
        409,
        "STOCK_RANGE",
        "The adjustment would put the balance outside the supported range.",
      );
    }
    await client.query(
      "UPDATE inventory SET quantity = $3 WHERE part_id = $1 AND lab_code = $2",
      [partId, location, quantity],
    );
    const stockRevision = (
      await client.query<{ stock: string }>(
        "UPDATE revisions SET stock = stock + 1 RETURNING stock",
      )
    ).rows[0].stock;
    await client.query("INSERT INTO adjustments VALUES ($1,$2,$3,$4,$5,$6)", [
      operationId,
      partId,
      location,
      delta,
      quantity,
      stockRevision,
    ]);
    return { quantity, stockRevision, replayed: false };
  });
}
