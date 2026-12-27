CREATE INDEX parts_sku_prefix ON parts (sku_normalized text_pattern_ops);
CREATE INDEX parts_search_vector ON parts USING gin (search_vector);
