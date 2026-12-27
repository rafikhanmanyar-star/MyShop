-- Existing requests intentionally retain NULL quantity and unit.
ALTER TABLE product_requests ADD COLUMN IF NOT EXISTS requested_quantity numeric(12,3);
ALTER TABLE product_requests ADD COLUMN IF NOT EXISTS requested_unit text;
ALTER TABLE product_requests ADD COLUMN IF NOT EXISTS pack_context text;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='product_requests'::regclass AND conname='request_units_valid') THEN
 ALTER TABLE product_requests ADD CONSTRAINT request_units_valid CHECK (
   (requested_quantity IS NULL AND requested_unit IS NULL) OR
   (requested_quantity IS NOT NULL AND requested_unit IS NOT NULL AND requested_quantity > 0 AND
    (requested_unit IN ('kg','g','L','ml') OR
     (requested_unit IN ('pack','piece') AND requested_quantity=trunc(requested_quantity)))));
 END IF;
END $$;
