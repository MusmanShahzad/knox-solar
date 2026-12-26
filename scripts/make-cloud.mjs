// Builds cloud/: the folder that is deployed to Vercel. Run `npm run build` first.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
const keep = existsSync('cloud/.vercel');
if (keep) cpSync('cloud/.vercel', '.vercel-keep', { recursive: true });
rmSync('cloud', { recursive: true, force: true });
mkdirSync('cloud/lib', { recursive: true }); mkdirSync('cloud/api');
if (keep) { cpSync('.vercel-keep', 'cloud/.vercel', { recursive: true }); rmSync('.vercel-keep', { recursive: true }); }
cpSync('public', 'cloud/public', { recursive: true });
for (const f of readdirSync('dist')) if (f.endsWith('.js') && !/test|^server|^config/.test(f)) cpSync(`dist/${f}`, `cloud/lib/${f}`);
writeFileSync('cloud/api/index.js', "import { createService } from '../lib/service.js';\nconst { handler } = createService({ behindProxy: true });\nexport default (req, res) => handler(req, res);\n");
writeFileSync('cloud/api/tick.js', "import { handleSchedule } from '@vercel/schedules';\nimport { createService } from '../lib/service.js';\nconst { accounts } = createService({ behindProxy: true });\nexport const POST = handleSchedule(async () => { console.log('checked', JSON.stringify(await accounts.tick())); });\n");
const v = JSON.parse(readFileSync('package.json', 'utf8')).dependencies;
const pick = ['@anthropic-ai/sdk', '@vercel/schedules'];
writeFileSync('cloud/package.json', JSON.stringify({ name: 'knox-solar', private: true, type: 'module', engines: { node: '24.x' }, dependencies: Object.fromEntries(pick.map((k) => [k, v[k]])) }, null, 2));
const csp = /CSP = "([^"]+)"/.exec(readFileSync('src/app.ts', 'utf8'))[1];
writeFileSync('cloud/vercel.json', JSON.stringify({
  $schema: 'https://openapi.vercel.sh/vercel.json', framework: null, buildCommand: '', outputDirectory: 'public', regions: ['bom1'],
  functions: { 'api/index.js': { maxDuration: 120 }, 'api/tick.js': { maxDuration: 300, experimentalTriggers: [{ type: 'schedule/v1beta' }] } },
  rewrites: [{ source: '/api/:path*', destination: '/api/index' }],
  schedules: { 'check-inverter': { schedule: '*/15 * * * *', function: 'api/tick' } },
  headers: [{ source: '/(.*)', headers: [{ key: 'Content-Security-Policy', value: csp }, { key: 'X-Content-Type-Options', value: 'nosniff' }, { key: 'Referrer-Policy', value: 'no-referrer' }] }],
}, null, 2));
console.log('cloud/ ready');
