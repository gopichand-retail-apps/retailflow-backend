ALTER TABLE return_lines ADD COLUMN disposition TEXT NOT NULL DEFAULT 'restock'
  CHECK (disposition IN ('restock', 'damaged'));
