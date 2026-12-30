/** Runs the mim the way mimOE does, against stub partners. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContext, invokeMim, loadMimHandler } from '../dev-server/mimoe-context.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = '/api/arm-agent/v1';
const handler = await loadMimHandler(pathToFileURL(path.join(root, 'mim/src/index.js')).href);

/** A stub that records what it was asked and answers from a script. */
function stub(routes) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const route = req.url.split('?')[0];
    seen.push({ method: req.method, route, body: body ? JSON.parse(body) : {} });
    const reply = routes[route];
    const out = typeof reply === 'function' ? reply(body ? JSON.parse(body) : {}, seen) : reply;
    res.writeHead(out ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out ?? { error: 'not found' }));
  });
  return new Promise((r) => server.listen(0, () => r({ server, seen, port: server.address().port })));
}

function ctx(board, skill, env = {}) {
  return createContext({
    env: { ARM_ID: 'arm-a', ARM_NAME: 'Arm A', MOUNT_X: '-0.085', MOUNT_YAW: '90',
           BOARD_STATE_URL: board, SKILL_SERVER_URL: skill, ...env },
    storageFile: path.join(os.tmpdir(), `aa-${Math.random().toString(36).slice(2)}.json`),
    httpPort: 0,
  });
}
const call = (c, m, p, b) =>
  invokeMim(handler, c, { method: m, url: BASE + p, body: b === undefined ? '' : JSON.stringify(b) });
const json = async (...a) => JSON.parse((await call(...a)).body);

const CLAIM = { cell: 5, row: 1, col: 1, colour: 1, at: [0.0, 0.125], tile_at: [-0.085, 0.135],
                crossing: false, lease: 'lease-1', expiresAt: 9e9 };
const OK = { ok: true, message: 'done', steps: [] };

test('a clean tile: register, claim, pick, place, complete', async () => {
  const b = await stub({ '/arms': { id: 'arm-a' }, '/arms/claim': CLAIM, '/arms/complete': { ok: true } });
  const s = await stub({ '/tools/pick_tile': OK, '/tools/place_tile': OK });
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`), 'POST', '/tick');

  assert.equal(out.did, 'placed');
  assert.equal(out.row, 1);
  assert.deepEqual(b.seen.map((r) => r.route), ['/arms', '/arms/claim', '/arms/heartbeat', '/arms/complete']);
  // the agent may first ask the arm what it can reach; what matters is the moves
  const tools = s.seen.filter((r) => r.route.startsWith('/tools/'));
  // and then it parks, so it never lingers over the shared board
  assert.deepEqual(tools.map((r) => r.route), ['/tools/pick_tile', '/tools/place_tile', '/tools/go_home']);
  // it must pick from the tile's location, not the cell's
  assert.deepEqual([tools[0].body.x, tools[0].body.y], CLAIM.tile_at);
  assert.deepEqual([tools[1].body.x, tools[1].body.y], CLAIM.at);
  b.server.close(); s.server.close();
});

test('nothing to do is a normal answer, not an error', async () => {
  const b = await stub({ '/arms': {}, '/arms/claim': { cell: null, reason: 'board is finished' } });
  const s = await stub({});
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`), 'POST', '/tick');
  assert.equal(out.did, 'nothing');
  assert.match(out.reason, /finished/);
  b.server.close(); s.server.close();
});

test('a failed pick hands the cell straight back', async () => {
  const b = await stub({ '/arms': {}, '/arms/claim': CLAIM, '/arms/release': { ok: true } });
  const s = await stub({ '/tools/pick_tile': { ok: false, message: 'closed on nothing' },
                         '/tools/recover': OK });
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`), 'POST', '/tick');
  assert.equal(out.did, 'failed');
  assert.match(out.reason, /closed on nothing/);
  const rel = b.seen.find((r) => r.route === '/arms/release');
  assert.ok(rel, 'the cell was released');
  // and board-state is told it was the pick, so it never sends the arm to
  // that tray slot again -- the loop behind the bobbing arm
  assert.equal(rel.body.failed, 'pick');
  assert.match(rel.body.reason, /closed on nothing/);
  assert.ok(s.seen.some((r) => r.route === '/tools/recover'), 'the arm was parked again');
  b.server.close(); s.server.close();
});

test('a crossing claim takes the token and gives it back', async () => {
  const b = await stub({ '/arms': {}, '/arms/claim': { ...CLAIM, crossing: true },
                         '/crossing/take': { ok: true }, '/crossing/drop': { ok: true },
                         '/arms/complete': { ok: true } });
  const s = await stub({ '/tools/pick_tile': OK, '/tools/place_tile': OK });
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`), 'POST', '/tick');
  assert.equal(out.did, 'placed');
  assert.equal(out.crossing, true);
  const routes = b.seen.map((r) => r.route);
  assert.ok(routes.indexOf('/crossing/take') < routes.indexOf('/crossing/drop'), 'taken then dropped');
  b.server.close(); s.server.close();
});

test('a refused crossing token fails cleanly and releases', async () => {
  const b = await stub({ '/arms': {}, '/arms/claim': { ...CLAIM, crossing: true },
                         '/crossing/take': { ok: false, heldBy: 'arm-b' }, '/arms/release': { ok: true },
                         '/crossing/drop': { ok: true } });
  const s = await stub({ '/tools/recover': OK });
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`), 'POST', '/tick');
  assert.equal(out.did, 'failed');
  assert.match(out.reason, /arm-b/);
  b.server.close(); s.server.close();
});

test('a switched-off agent does nothing', async () => {
  const b = await stub({ '/arms': {} });
  const s = await stub({});
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`,
                             { ENABLED: 'false' }), 'POST', '/tick');
  assert.equal(out.did, 'nothing');
  assert.equal(b.seen.length, 0, 'it did not even register');
  b.server.close(); s.server.close();
});

test('status reports both connections, and the MCP surface works', async () => {
  const b = await stub({ '/arms': {}, '/state': { job: null, arms: [] } });
  const s = await stub({ '/healthcheck': { status: 'ok', backend: { backend: 'fake' } } });
  const c = ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`);

  const st = await json(c, 'GET', '/status');
  assert.equal(st.arm.id, 'arm-a');
  assert.equal(st.arm.mount.yaw_deg, 90);
  assert.equal(st.board_state.connected, true);
  assert.equal(st.skill_server.connected, true);

  const list = await json(c, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['pose', 'status', 'stop', 'tick']);
  b.server.close(); s.server.close();
});

// Two arms must never touch. Every move is planned first, the volume it will
// sweep is asked of board-state, and the arm waits its turn if refused.
test('every move is reserved first, and a refused arm waits rather than moving', async () => {
  let refusals = 2;
  const reserved = [];
  const b = await stub({
    '/arms': { id: 'arm-a' }, '/arms/claim': CLAIM, '/arms/complete': { ok: true },
    '/arms/heartbeat': { ok: true }, '/space/settle': { ok: true },
    '/space/reserve': (body) => {
      if (refusals > 0) { refusals--; return { ok: false, reason: 'arm-b is in the way' }; }
      reserved.push(body.capsules[0][0]);
      return { ok: true };
    },
  });
  const order = [];
  const s = await stub({
    '/plan': (body) => { order.push('plan ' + body.op); return { ok: true, capsules: [[body.op === 'pick' ? 1 : 2, 0, 0, 0, 0, 0, 0.03]], seconds: 1 }; },
    '/wait': () => { order.push('wait'); return { ok: true }; },
    '/space': { capsules: [[0, 0, 0, 0, 0, 0.1, 0.03]] },
    '/tools/pick_tile': () => { order.push('pick'); return OK; },
    '/tools/place_tile': () => { order.push('place'); return OK; },
    '/tools/go_home': () => { order.push('home'); return OK; },
  });
  // Waiting is spread over ticks: a refused arm answers "waiting" at once and
  // asks again next tick, rather than holding one long request open.
  const c = ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`);
  const dids = [];
  for (let i = 0; i < 6 && dids[dids.length - 1] !== 'placed'; i++) dids.push((await json(c, 'POST', '/tick')).did);
  assert.deepEqual(dids, ['waiting', 'waiting', 'placed']);
  // refused twice: it asked three times, and only then picked
  assert.deepEqual(order.slice(0, 4), ['plan pick', 'plan pick', 'plan pick', 'pick']);
  assert.ok(!order.includes('wait'), 'no tick sits waiting');
  assert.ok(order.indexOf('plan place') > order.indexOf('pick'), 'the place is planned after the pick');
  assert.ok(order.indexOf('plan place') < order.indexOf('place'), 'and reserved before it moves');
  assert.deepEqual(reserved, [1, 2], 'both the pick and the place were granted before they ran');
  b.server.close(); s.server.close();
});

// On the real arm MoveIt may find a different path each time it plans. The arm
// must run the plan whose volume was granted, so it names it by id.
test('the arm executes exactly the plan it was granted room for', async () => {
  const b = await stub({
    '/arms': { id: 'arm-a' }, '/arms/claim': CLAIM, '/arms/complete': { ok: true },
    '/arms/heartbeat': { ok: true }, '/space/settle': { ok: true }, '/space/reserve': { ok: true },
  });
  const ran = {};
  const s = await stub({
    '/plan': (body) => ({ ok: true, plan_id: 'p-' + body.op, capsules: [[0, 0, 0, 0, 0, 0, 0.03]], seconds: 1 }),
    '/wait': { ok: true },
    '/space': { capsules: [[0, 0, 0, 0, 0, 0.1, 0.03]] },
    '/tools/pick_tile': (body) => { ran.pick = body.plan_id; return OK; },
    '/tools/place_tile': (body) => { ran.place = body.plan_id; return OK; },
    '/tools/go_home': () => OK,
  });
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`), 'POST', '/tick');
  assert.equal(out.did, 'placed');
  assert.deepEqual(ran, { pick: 'p-pick', place: 'p-place' });
  b.server.close(); s.server.close();
});

// A busy arm says nothing about the tile: the tray slot must not be condemned.
test('a "busy" answer from the arm waits, and never blames the tray', async () => {
  let released = null;
  const b = await stub({
    '/arms': { id: 'arm-a' }, '/arms/claim': CLAIM, '/space/settle': { ok: true }, '/space/reserve': { ok: true },
    '/arms/release': (body) => { released = body; return { ok: true }; },
  });
  const s = await stub({
    '/tools/pick_tile': { ok: false, message: 'busy: pick_tile is in progress' },
    '/tools/recover': OK, '/tools/go_home': OK, '/space': { capsules: [] },
  });
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`), 'POST', '/tick');
  // a busy arm is finishing a move: keep the cell and try again next tick
  assert.equal(out.did, 'waiting');
  assert.ok(!released || released.failed !== 'pick', 'and the tray slot is never condemned for it');
  b.server.close(); s.server.close();
});

// The real path: moves are started and polled, so no tick lasts as long as a move.
test('a tile is several short ticks: start a move, see it finish, renew the lease meanwhile', async () => {
  const b = await stub({
    '/arms': { id: 'arm-a' }, '/arms/claim': CLAIM, '/arms/complete': { ok: true },
    '/arms/heartbeat': { ok: true }, '/space/settle': { ok: true }, '/space/reserve': { ok: true },
  });
  let task = null, polls = 0;
  const start = (tool) => (body) => {
    assert.equal(body.async, true, tool + ' is started, not waited on');
    task = { id: tool + '-1', tool, done: false, result: null };
    polls = 0;
    return { ok: true, started: true, task_id: task.id };
  };
  const s = await stub({
    '/plan': (body) => ({ ok: true, plan_id: 'p-' + body.op, capsules: [[0, 0, 0, 0, 0, 0, 0.03]] }),
    '/space': { capsules: [[0, 0, 0, 0, 0, 0.1, 0.03]] },
    '/state': () => {
      if (task && !task.done && ++polls >= 2) { task.done = true; task.result = OK; }   // each move: one "still running"
      return { busy_with: task && !task.done ? task.tool : null, task };
    },
    '/tools/pick_tile': start('pick'), '/tools/place_tile': start('place'), '/tools/go_home': start('home'),
  });
  const c = ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`);
  const dids = [];
  for (let i = 0; i < 12 && dids[dids.length - 1] !== 'placed'; i++) dids.push((await json(c, 'POST', '/tick')).did);
  assert.deepEqual(dids, ['picking', 'picking', 'placing', 'placing', 'homing', 'homing', 'placed']);
  const beats = b.seen.filter((r) => r.route === '/arms/heartbeat').length;
  assert.ok(beats >= 4, `the lease was renewed while the arm worked (${beats} times)`);
  const st = await json(c, 'GET', '/status');
  assert.equal(st.current, null, 'and nothing is left in hand');
  assert.equal(st.placed, 1);
  b.server.close(); s.server.close();
});

test('two loops ticking one arm cannot both act: the second tick stands aside', async () => {
  const b = await stub({
    '/arms': { id: 'arm-a' }, '/arms/claim': CLAIM, '/arms/complete': { ok: true },
    '/arms/heartbeat': { ok: true }, '/space/settle': { ok: true }, '/space/reserve': { ok: true },
  });
  let started = false;
  const s = await stub({
    '/tools/pick_tile': () => { started = true; return { ok: true, started: true, task_id: 'p1' }; },
    '/state': () => (started ? { busy_with: 'pick_tile', task: { id: 'p1', tool: 'pick_tile', done: false } }
                             : { busy_with: null, task: null }),
  });
  const c = ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`);
  try {
    const [x, y] = await Promise.all([json(c, 'POST', '/tick'), json(c, 'POST', '/tick')]);
    assert.ok([x, y].some((o) => /another tick/.test(o.reason || '')),
              'one of two simultaneous ticks stood aside: ' + JSON.stringify([x, y]));
    assert.equal(s.seen.filter((r) => r.route === '/tools/pick_tile').length, 1, 'and only one pick was started');
  } finally { b.server.close(); s.server.close(); }
});

test('a tile left in the jaw from before is put down before any new claim', async () => {
  let claims = 0;
  const b = await stub({
    '/arms': { id: 'arm-a' }, '/arms/claim': () => { claims++; return CLAIM; },
    '/space/settle': { ok: true },
  });
  const s = await stub({
    '/state': { busy_with: null, holding: true, task: null },
    '/tools/recover': () => ({ ok: true, started: true, task_id: 'r1' }),
  });
  const out = await json(ctx(`http://127.0.0.1:${b.port}`, `http://127.0.0.1:${s.port}`), 'POST', '/tick');
  assert.equal(out.did, 'recovering');
  assert.equal(claims, 0, 'no cell is claimed while the arm holds an unknown tile');
  b.server.close(); s.server.close();
});
