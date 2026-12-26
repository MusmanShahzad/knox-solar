// Copies the dashboard (public/) into www/, the folder the phone app bundles.
import { execSync } from 'node:child_process';
import { cpSync, existsSync, rmSync, mkdirSync } from 'node:fs';
rmSync('www', { recursive: true, force: true });
mkdirSync('www', { recursive: true });
cpSync('public', 'www', { recursive: true });
if (!existsSync('android')) execSync('npx cap add android', { stdio: 'inherit' }); // generated, not kept in git
console.log('www/ updated from public/');
