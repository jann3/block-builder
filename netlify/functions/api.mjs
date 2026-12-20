/*
  Gateway between an AI agent and an open Block Builder tab.

  Functions are stateless, so the two sides meet in Netlify Blobs, used purely
  as a short-lived mailbox: one pending command and one result per session.

    agent  POST {session, op, params} | {session, commands}  -> waits for the result
    tab    POST {session, action: "poll", result?}           -> waits for a command
    tab    POST {session, action: "disconnect"}
    anyone GET                                               -> API description
*/

import { getStore } from '@netlify/blobs';
import { OPERATIONS, PARAM_TYPES, LIMITS, validateCommands } from '../../shared/operations.js';

// The second path serves deployments proxied under the site's /block-builder/ base.
// The rate limit is a guard against floods, well above what one tab and a busy agent need.
export const config = {
  path: ['/api', '/block-builder/api'],
  rateLimit: { windowLimit: 300, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};

const POLL_HOLD_MS = 20000; // longest a tab poll is held open (Netlify proxies time out at 26s)
const WAIT_MS = 8000;       // longest an agent request waits for the tab
const INTERVAL_MS = 300;    // mailbox check interval while holding
const STALE_MS = 35000;     // tab considered gone if it has not polled for this long
const MAX_BODY = 5_000_000;
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { ...CORS, 'Cache-Control': 'no-store' } });
const fail = (status, code, message) => json({ ok: false, error: { code, message } }, status);

const DESCRIPTION = {
  ok: true,
  name: 'Block Builder API',
  usage: {
    session: 'In the prompt the user copies from Block Builder (Connect, then Copy prompt). Required in every POST.',
    single: { session: '<id>', op: 'add_block', params: { x: 0, y: 0, z: 0, color: '#ff8800' } },
    batch: { session: '<id>', commands: [{ op: 'clear' }, { op: 'get_info' }] },
    response: '{ok:true, result} for single; {ok, results:[{ok, result|error}]} for batch.',
    batchSemantics: 'Runs in order, stops at the first failure. Not rolled back.',
    coordinates: 'Integer grid cells. y = 0 rests on the ground. x = 0, z = 0 is the middle of the grid, not a corner: centre what you build there, using negative coordinates on one side, or call center_model afterwards.',
  },
  limits: LIMITS,
  types: PARAM_TYPES,
  operations: OPERATIONS,
};

async function poll(store, session, result, hold) {
  const cmdKey = `${session}/cmd`;
  await store.set(`${session}/seen`, String(Date.now()));

  if (result?.id) {
    const pending = await store.get(cmdKey, { type: 'json' });
    // A result for a command that has since timed out is dropped.
    if (pending?.id === result.id) {
      await store.setJSON(`${session}/res/${result.id}`, result);
      await store.delete(cmdKey);
    }
  }

  const end = Date.now() + hold;
  do {
    const command = await store.get(cmdKey, { type: 'json' });
    if (command && command.id !== result?.id && command.expiresAt > Date.now()) {
      return json({ ok: true, command });
    }
    await sleep(INTERVAL_MS);
  } while (Date.now() < end);

  return json({ ok: true, command: null });
}

async function dispatch(store, session, commands, batch, hold) {
  const seen = Number(await store.get(`${session}/seen`));
  if (!seen || Date.now() - seen > STALE_MS) {
    return fail(409, 'NO_ACTIVE_SESSION', 'No open Block Builder tab is connected with this session ID. The tab pauses when idle: switch Connect on to resume.');
  }

  const cmdKey = `${session}/cmd`;
  const resKey = id => `${session}/res/${id}`;
  const stale = await store.get(cmdKey, { type: 'json' });
  if (stale && stale.expiresAt <= Date.now()) await store.delete(cmdKey);

  const id = crypto.randomUUID();
  const { modified } = await store.setJSON(
    cmdKey,
    { id, commands, expiresAt: Date.now() + hold },
    { onlyIfNew: true }
  );
  if (!modified) {
    return fail(429, 'BUSY', 'Another command is in progress for this session. Retry shortly, or send a batch.');
  }

  const end = Date.now() + hold;
  while (Date.now() < end) {
    await sleep(INTERVAL_MS);
    const reply = await store.get(resKey(id), { type: 'json' });
    if (!reply) continue;
    await store.delete(resKey(id));
    if (!batch) return json(reply.results[0], reply.results[0].ok ? 200 : 422);
    const ok = reply.results.every(r => r.ok);
    return json({ ok, results: reply.results }, ok ? 200 : 422);
  }

  await store.delete(cmdKey);
  return fail(504, 'TIMEOUT', 'The browser did not answer in time. The command may or may not have run: inspect the model before retrying.');
}

export function createHandler(getBridgeStore, { pollHold = POLL_HOLD_MS, wait = WAIT_MS } = {}) {
  return async req => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method === 'GET') return json(DESCRIPTION);
    if (req.method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');

    let body;
    try {
      const text = await req.text();
      if (text.length > MAX_BODY) return fail(413, 'TOO_LARGE', `Request body exceeds ${MAX_BODY} characters.`);
      body = JSON.parse(text);
    } catch {
      return fail(400, 'INVALID_JSON', 'Request body must be JSON.');
    }

    const session = body?.session;
    if (typeof session !== 'string' || !SESSION.test(session)) {
      return fail(400, 'INVALID_SESSION', '"session" must be the ID from the Block Builder prompt.');
    }

    try {
      const store = getBridgeStore();
      if (body.action === 'poll') return await poll(store, session, body.result, pollHold);
      if (body.action === 'disconnect') {
        await store.delete(`${session}/seen`);
        await store.delete(`${session}/cmd`);
        return json({ ok: true });
      }

      const batch = body.commands !== undefined;
      const commands = batch ? body.commands : [{ op: body.op, params: body.params }];
      const invalid = validateCommands(commands);
      if (invalid) return fail(400, 'INVALID_COMMAND', invalid);
      return await dispatch(store, session, commands, batch, wait);
    } catch (err) {
      console.error(err);
      return fail(500, 'INTERNAL', 'The bridge failed to process the request.');
    }
  };
}

export default createHandler(() => getStore({ name: 'agent-bridge', consistency: 'strong' }));
