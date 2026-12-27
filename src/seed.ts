import { type Pool, transaction } from "./db.js";

// IDs are explicit so the same seed produces identical ordering and links.
export const fixture = [
  [
    1,
    "JX-010",
    "JX keyed connector",
    "connector",
    "polarised polarized wire socket",
    "10 pin 2.54 mm",
  ],
  [
    2,
    "JX-010A",
    "JX keyed connector revision A",
    "connector",
    "polarised polarized wire socket",
    "10 pin 2.54 mm",
  ],
  [
    3,
    "JX010",
    "JX low-profile connector",
    "connector",
    "socket header",
    "10 pin 1.27 mm",
  ],
  [
    4,
    "NT-005",
    "Thermistor probe",
    "sensor",
    "temperature thermometry",
    "5 kOhm",
  ],
  [
    5,
    "NT-005",
    "Thermistor probe",
    "sensor",
    "temperature thermometry",
    "5 kOhm",
  ],
  [
    6,
    "NT-005-X",
    "Thermistor extension",
    "sensor",
    "temperature thermometry",
    "5 kOhm",
  ],
  [
    7,
    "R-0047",
    "Precision shunt resistor",
    "resistor",
    "current sense resistance",
    "47 mOhm 1 W",
  ],
  [
    8,
    "MC.008",
    "Bench motor controller",
    "controller",
    "driver pwm motor control",
    "8 A 24 V",
  ],
  [
    9,
    "BH-206",
    "Bench barrel adapter",
    "connector",
    "jx-010 compatible panel jack",
    "2.1 mm 12 V",
  ],
] as const;

export async function seed(pool: Pool, mode: "fixture" | "benchmark") {
  await transaction(pool, async (client) => {
    await client.query("SELECT 1 FROM revisions FOR UPDATE");
    // DELETE preserves old snapshots while catalogue and stock are replaced.
    await client.query(
      "DELETE FROM adjustments; DELETE FROM inventory; DELETE FROM parts; DELETE FROM labs",
    );
    await client.query(
      "INSERT INTO labs VALUES ('analog', 'Analog Lab'), ('robotics', 'Robotics Lab')",
    );
    for (const row of fixture) {
      await client.query(
        "INSERT INTO parts (id, sku, name, category, aliases, specification) VALUES ($1,$2,$3,$4,$5,$6)",
        [...row],
      );
    }
    if (mode === "benchmark") {
      await client.query(`
        INSERT INTO parts (id, sku, name, category, aliases, specification)
        SELECT 1000 + n, stems.kind || '-' || lpad(n::text, 5, '0'),
          stems.title || ' module ' || lpad(n::text, 5, '0'), stems.category, stems.aliases, stems.specification
        FROM generate_series(1, 12000) AS numbers(n)
        JOIN (VALUES
          (0,'CN','Board header','connector','socket polarised polarized','2.54 mm'),
          (1,'SN','Optical detector','sensor','photosensor photodetector','850 nm'),
          (2,'RS','Film resistor','resistor','resistance through-hole','10 kOhm 0.25 W'),
          (3,'CT','Motion controller','controller','motor driver pwm','24 V 2 A')
        ) AS stems(remainder, kind, title, category, aliases, specification)
        ON n % 4 = stems.remainder
      `);
    }
    await client.query(`
      INSERT INTO inventory (part_id, lab_code, quantity)
      SELECT id, code, CASE WHEN id = 1 THEN CASE WHEN code = 'analog' THEN 3 ELSE 0 END
        ELSE (id + CASE WHEN code = 'analog' THEN 0 ELSE 3 END) % 11 END
      FROM parts CROSS JOIN labs
    `);
    await client.query(
      "UPDATE revisions SET catalogue = catalogue + 1, stock = stock + 1",
    );
    await client.query("ANALYZE parts; ANALYZE inventory; ANALYZE labs");
  });
}
