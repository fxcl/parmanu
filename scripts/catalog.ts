import { join } from 'node:path';
import { fetchModelsDev, trimModelsDev } from '../src/models/catalog';

/**
 * Regenerates the bundled model catalog (src/models/catalog.json) from models.dev.
 * Run at release time (`bun run catalog`); the file it writes ships in the binary,
 * so reviewing its diff is reviewing a data update, never a code change.
 */
const raw = await fetchModelsDev();
const catalog = trimModelsDev(raw);
const count = Object.keys(catalog.models).length;
if (!count) throw new Error('models.dev returned no models; refusing to overwrite the bundled catalog');
const path = join(import.meta.dir, '..', 'src', 'models', 'catalog.json');
await Bun.write(path, `${JSON.stringify(catalog)}\n`);
console.log(`wrote ${path}: ${count} models (${Math.round((await Bun.file(path).size) / 1024)} KB)`);
