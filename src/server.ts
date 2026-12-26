/** Run your own copy: `npm start`. Data is kept, encrypted, in the data folder. */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from './config.js';
import { readFirebaseSetup } from './push.js';
import { createService } from './service.js';
import { LocalStore } from './store.js';

loadDotEnv(join(process.cwd(), '.env'));
const data = join(process.cwd(), 'data'), secretFile = join(data, 'secret');
function secret(): string {
  if (process.env.APP_SECRET) return process.env.APP_SECRET;
  try { return readFileSync(secretFile, 'utf8').trim(); } catch { /* first run */ }
  mkdirSync(data, { recursive: true });
  const s = randomBytes(32).toString('hex');
  writeFileSync(secretFile, s, { mode: 0o600 });
  return s;
}
const { accounts, handler } = createService({
  store: new LocalStore(join(data, 'store.json')), secret: secret(), firebase: readFirebaseSetup(join(process.cwd(), 'firebase')),
  publicDir: join(dirname(fileURLToPath(import.meta.url)), '..', 'public'),
});
const port = Number(process.env.PORT) || 8787, host = process.env.HOST || '127.0.0.1';
createServer(handler).listen(port, host, () => console.log(`Knox Solar is running at http://localhost:${port}`));
setInterval(() => { accounts.tick().catch((e) => console.warn('Check failed:', e instanceof Error ? e.message : e)); }, 5 * 60_000);
