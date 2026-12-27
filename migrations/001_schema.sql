CREATE TABLE revisions (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  epoch uuid NOT NULL DEFAULT gen_random_uuid(),
  catalogue bigint NOT NULL DEFAULT 0,
  stock bigint NOT NULL DEFAULT 0
);
INSERT INTO revisions DEFAULT VALUES;

CREATE TABLE labs (
  code text PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE parts (
  id integer PRIMARY KEY,
  sku text NOT NULL CHECK (sku ~ '^[A-Za-z0-9./+_-]+$'),
  sku_normalized text GENERATED ALWAYS AS (lower(sku COLLATE "C")) STORED,
  name text NOT NULL,
  category text NOT NULL CHECK (category IN ('connector', 'sensor', 'resistor', 'controller')),
  aliases text NOT NULL,
  specification text NOT NULL,
  search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', name), 'A') ||
    setweight(to_tsvector('simple', aliases), 'B') ||
    setweight(to_tsvector('simple', specification), 'C') ||
    setweight(to_tsvector('simple', category), 'D')
  ) STORED
);

CREATE TABLE inventory (
  part_id integer REFERENCES parts,
  lab_code text REFERENCES labs,
  quantity integer NOT NULL CHECK (quantity >= 0),
  PRIMARY KEY (part_id, lab_code)
);

CREATE TABLE adjustments (
  operation_id uuid PRIMARY KEY,
  part_id integer NOT NULL,
  lab_code text NOT NULL,
  delta integer NOT NULL CHECK (delta <> 0),
  quantity integer NOT NULL CHECK (quantity >= 0),
  stock_revision bigint NOT NULL,
  FOREIGN KEY (part_id, lab_code) REFERENCES inventory
);
