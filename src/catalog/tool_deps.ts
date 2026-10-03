import type { CatalogDb } from './db';
import type { ShapeOptions } from './shaping';

export interface CatalogToolDeps {
  db: CatalogDb;
  shape: ShapeOptions;
}
