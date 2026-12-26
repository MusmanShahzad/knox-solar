/** Builds the service from environment variables. Used by both Vercel (scripts/make-cloud.mjs) and `npm start`. */
import { Accounts } from './accounts.js';
import { createAssistant } from './ai.js';
import { createHandler } from './app.js';
import { FirebaseSetup, parseFirebaseSetup } from './push.js';
import { RedisStore, Store } from './store.js';

export interface ServiceOptions { env?: NodeJS.ProcessEnv; store?: Store; secret?: string; firebase?: FirebaseSetup; publicDir?: string | null; behindProxy?: boolean }

export function createService(o: ServiceOptions = {}) {
  const env = o.env ?? process.env;
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL, token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
  const store = o.store ?? (url && token ? new RedisStore(url, token) : null);
  const secret = o.secret ?? env.APP_SECRET;
  if (!store) throw new Error('No database: set KV_REST_API_URL and KV_REST_API_TOKEN');
  if (!secret) throw new Error('Set APP_SECRET (32 or more random characters)');
  const files: Array<[string, string]> = [];
  for (const k of ['FIREBASE_GOOGLE_SERVICES', 'FIREBASE_SERVICE_ACCOUNT']) if (env[k]?.trim()) files.push([k, env[k]!]);
  const accounts = new Accounts({ store, secret, firebase: o.firebase ?? parseFirebaseSetup(files), maxUsers: Number(env.MAX_USERS) || 100 });
  return { accounts, handler: createHandler({ accounts, assistant: createAssistant(env), publicDir: o.publicDir ?? null, behindProxy: o.behindProxy ?? false }) };
}
