// Writes the published JSON Schemas (schemas/*.schema.json) from the compiled schema module.
// Run after tsc (npm run build does). test/schemas.test.ts fails when the committed files drift.
import { mkdirSync, writeFileSync } from 'node:fs';

const { publishedSchemas } = await import(new URL('../dist/schemas/index.js', import.meta.url).href);
const dir = new URL('../schemas/', import.meta.url);
mkdirSync(dir, { recursive: true });
for (const [name, text] of Object.entries(publishedSchemas())) writeFileSync(new URL(name, dir), text);
