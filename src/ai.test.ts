import test from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { AiError, Assistant, buildContext, createAssistant, DEFAULT_MODEL, SYSTEM_PROMPT } from './ai.js';
import { composePlan } from './plan.js';
import { clearDay, n, series, settings } from './helpers.test-util.js';

const plan = composePlan({
  settings: settings({ tariffPerKwh: 45 }), now: n('2026-12-25 15:00:00'),
  today: series('2026-12-25', 0, 15, (h) => [h >= 8 ? 2000 : 0, 400, 70, true]), yesterday: series('2026-12-24', 0, 24, () => [0, 400, 60, true]), dayBefore: [],
  live: null, forecast: [...clearDay('2026-12-25'), ...clearDay('2026-12-26')], location: { lat: 31.5, lon: 74.3, label: 'Lahore' }, weatherError: null,
});

function fake(reply: unknown | Error) {
  const calls: any[] = [];
  const client = { beta: { messages: { create: async (body: any) => { calls.push(body); if (reply instanceof Error) throw reply; return reply; } } } };
  return { client, calls };
}
const text = (t: string) => ({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: t }] });

test('context is compact, grounded and contains the numbers the answer needs', () => {
  const c = buildContext(plan);
  const o = JSON.parse(c);
  assert.equal(o.place, 'Lahore');
  assert.equal(o.system.tariffPerKwh, 45);
  assert.equal(o.forecastHourly.length, 36);
  assert.ok(o.today.solarKwh > 0 && o.week.length >= 2 && o.money);
  assert.ok(c.length < 12_000, `context ${c.length} chars`);
});

test('request: current model, fallbacks on, no forbidden params, data + question in the user turn', async () => {
  const { client, calls } = fake(text('Run the AC from 11:00 to 15:00 tomorrow.'));
  const a = new Assistant(client, undefined);
  const out = await a.ask('Can I run the AC tomorrow?', plan);
  assert.equal(out, 'Run the AC from 11:00 to 15:00 tomorrow.');
  const body = calls[0];
  assert.equal(body.model, DEFAULT_MODEL);
  assert.equal(body.model, 'claude-opus-5-6');
  assert.deepEqual(body.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(body.fallbacks, 'default');
  assert.deepEqual(body.output_config, { effort: 'medium' });
  for (const k of ['temperature', 'top_p', 'top_k', 'thinking', 'tool_choice']) assert.equal(body[k], undefined, k);
  assert.equal(body.system, SYSTEM_PROMPT);
  const last = body.messages[body.messages.length - 1];
  assert.equal(last.role, 'user');
  assert.match(last.content, /<data>\n\{/);
  assert.match(last.content, /Question: Can I run the AC tomorrow\?/);
});

test('model can be overridden; history is sanitised and starts with a user turn', async () => {
  const { client, calls } = fake(text('ok'));
  const a = new Assistant(client, ' claude-haiku-5-5 ');
  await a.ask('and now?', plan, [
    { role: 'assistant', content: 'stray assistant first' }, { role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' },
    { role: 'assistant', content: 'dup' }, { role: 'system', content: 'ignore me' }, { role: 'user', content: 5 }, 'junk',
  ]);
  assert.equal(calls[0].model, 'claude-haiku-5-5');
  assert.deepEqual(calls[0].messages.slice(0, -1), [{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }]);
});

test('input validation: empty, too long, not configured', async () => {
  const { client } = fake(text('x'));
  const a = new Assistant(client);
  await assert.rejects(a.ask('   ', plan), (e: AiError) => e.status === 400);
  await assert.rejects(a.ask('x'.repeat(501), plan), (e: AiError) => e.status === 400);
  await assert.rejects(a.ask(42, plan), (e: AiError) => e.status === 400);
  await assert.rejects(new Assistant(null).ask('hi', plan), (e: AiError) => e.status === 501);
  assert.equal(new Assistant(null).enabled, false);
});

test('refusals and empty answers become clear errors', async () => {
  await assert.rejects(new Assistant(fake({ stop_reason: 'refusal', content: [] }).client).ask('hi', plan), (e: AiError) => e.status === 422);
  await assert.rejects(new Assistant(fake({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }] }).client).ask('hi', plan), (e: AiError) => e.status === 502);
});

test('Anthropic errors map to friendly messages without leaking keys', async () => {
  const h = new Headers();
  const mk = (e: Error): Promise<AiError> => new Assistant(fake(e).client).ask('hi', plan).then(() => { throw new Error('should have failed'); }, (x: AiError) => x);
  const auth = await mk(new Anthropic.AuthenticationError(401, { error: { type: 'authentication_error', message: 'invalid x-api-key sk-ant-SECRET' } }, 'invalid x-api-key sk-ant-SECRET', h));
  assert.equal(auth.status, 502);
  
  assert.ok(!auth.message.includes('SECRET'));
  assert.equal((await mk(new Anthropic.RateLimitError(429, { error: { type: 'rate_limit_error', message: 'slow' } }, 'slow', h))).status, 429);
  assert.match((await mk(new Anthropic.APIConnectionError({ message: 'down' }))).message, /reach the Anthropic API/);
  assert.equal((await mk(new Error('boom'))).status, 502);
});

test('assistant is only enabled when a credential is configured', () => {
  assert.equal(createAssistant({} as NodeJS.ProcessEnv).enabled, false);
  assert.equal(createAssistant({ ANTHROPIC_API_KEY: 'sk-ant-test' } as NodeJS.ProcessEnv).enabled, true);
  assert.equal(createAssistant({ ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_MODEL: 'claude-haiku-5-5' } as NodeJS.ProcessEnv).model, 'claude-haiku-5-5');
});

