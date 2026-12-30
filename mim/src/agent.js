/**
 * The arm agent: this robot's face to the mesh.
 *
 * It owns no part of the shared world. All it does is ask board-state for a
 * cell, tell the local ROS skill server to move the tile, and report what
 * happened. Nothing is ever pushed to it — it pulls, which is what makes
 * failover and scale-out the same mechanism.
 *
 * A tile is several ticks, each one short step (see "one tile, a step at a
 * time" below): claim, start the pick, see it finish, start the place, see it
 * finish, go home, report. Every tick renews the lease while the arm works. If
 * the agent stops -- power cut, crash, network gone -- nothing renews it, it
 * expires, and board-state hands that cell to another arm.
 */

import { findBoardState, skillServer } from './discovery.js';

var STATE_KEY = 'arm-agent-state';

/* ───────────────────────────── plumbing ───────────────────────────── */

function now() { return Date.now() / 1000; }

/** mimOE's HTTP client is callback-based; one call, one promise. */
function http(context, method, url, body) {
  return new Promise(function (resolve, reject) {
    context.http.request({
      url: url,
      type: method,
      // Every call is short now: moves are started and then polled, never
      // waited on (see "one tile, a step at a time").
      connectionTimeout: 3000,
      socketTimeout: 10000,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      data: body === undefined ? undefined : JSON.stringify(body),
      success: function (r) {
        var text = r && r.data;
        if (!text) { resolve(null); return; }
        try { resolve(JSON.parse(text)); } catch (e) { resolve({ raw: text }); }
      },
      error: function (e) {
        reject(new Error((e && (e.message || e.content)) || 'no answer'));
      }
    });
  });
}

var MOUNT_KEY = 'arm-assigned-mount';

export function identity(env) {
  // Say nothing about colour or mount unless this arm was actually configured
  // with them. Claiming a default meant every agent registered at (0,0) in the
  // same colour, so two of them drew one inside the other; board-state hands
  // out a free mount and a distinct colour when we stay quiet.
  var placed = env.MOUNT_X !== undefined || env.MOUNT_Y !== undefined;
  return {
    id: env.ARM_ID || 'arm-a',
    name: env.ARM_NAME || env.ARM_ID || 'Arm',
    colour: env.ARM_COLOUR || null,
    mount: placed ? {
      x: parseFloat(env.MOUNT_X || '0') || 0,
      y: parseFloat(env.MOUNT_Y || '0') || 0,
      yaw_deg: env.MOUNT_YAW === undefined ? 90 : (parseFloat(env.MOUNT_YAW) || 0)
    } : null,
    // Only if configured by hand. Otherwise the reach comes from the arm's own
    // skill server (see armEnvelope): a guessed number here once let board-state
    // hand out tiles the arm could not get to.
    reach_m: env.REACH_M ? parseFloat(env.REACH_M) : null,
    min_reach_m: env.MIN_REACH_M ? parseFloat(env.MIN_REACH_M) : null,
    // Where a viewer can reach this agent for live joint angles. On mimOE
    // discovery finds it; set it explicitly when running outside the mesh.
    agent: env.AGENT_URL || null
  };
}

function loadState(context) {
  return Promise.resolve(context.storage.getItem(STATE_KEY)).then(function (raw) {
    if (raw) { try { return JSON.parse(raw); } catch (e) { /* start clean */ } }
    return { placed: 0, failed: 0, ticks: 0, lastResult: null, lastAt: null, busy: false };
  });
}

function saveState(context, s) {
  return Promise.resolve(context.storage.setItem(STATE_KEY, JSON.stringify(s)));
}

function enabled(env) { return String(env.ENABLED === undefined ? 'true' : env.ENABLED) !== 'false'; }

/* ───────────────────────────── the two partners ───────────────────────────── */

function board(context) {
  return findBoardState(context).then(function (hit) {
    if (!hit || !hit.baseUrl) {
      throw new Error('no board-state on the mesh — is its mim deployed on this network?');
    }
    return hit.baseUrl;
  });
}

/** The ROS side, always on this machine. Tools over plain HTTP. */
/**
 * Take the mount board-state assigned us, and make sure the skill server is
 * converting table coordinates against that same mount.
 *
 * The mount used to be configured separately on the agent, on the skill server
 * and in board-state. When those three disagreed the arm reached for the right
 * cell in the wrong frame, and two arms that both defaulted to the origin drew
 * on top of each other.
 */
function adoptMount(context, arm) {
  var m = arm && arm.mount;
  if (!m) return Promise.resolve(null);
  // Remember it for /pose, but always tell the skill server: it may have been
  // restarted since we last did, and an arm converting coordinates against the
  // wrong mount plans every move in the wrong place. Re-sending an unchanged
  // mount is a no-op there.
  return Promise.resolve(context.storage.setItem(MOUNT_KEY, [m.x, m.y, m.yaw_deg].join(',')))
    .then(function () {
      // and where to park: over its own tray, out of every other arm's way
      var body = { x: m.x, y: m.y, yaw_deg: m.yaw_deg };
      if (m.park_heading_deg !== undefined && m.park_heading_deg !== null) body.park_heading_deg = m.park_heading_deg;
      return http(context, 'POST', skillServer(context) + '/mount', body);
    })
    .then(function () { return arm; }, function () { return arm; });
}


/* ───────────── room to move: two arms must never touch ─────────────
 *
 * Before every move the arm's skill server works out the volume the move will
 * sweep (its links as capsules, along the exact trajectory), and board-state
 * grants that volume only if it clears every other arm. Refused, the arm waits
 * where it is -- parked or over its own tray, both out of the other arm's way
 * -- and asks again. After the move it settles back to the volume of the pose
 * it stopped in.
 */

/** Name the plan that was granted space, so the arm runs that one and no other. */
function withPlan(args, granted) {
  if (granted && granted.plan_id) args.plan_id = granted.plan_id;
  return args;
}


function settleHere(context, base, me) {
  return http(context, 'GET', skillServer(context) + '/space').then(function (s) {
    if (!s || !s.capsules) return null;
    return http(context, 'POST', base + '/space/settle', { arm: me.id, capsules: s.capsules });
  }).then(function () {}, function () {});
}

/** Push the lease out. Failure is not fatal: the board also takes a late "placed". */
function renewLease(context, base, me, lease) {
  if (!lease) return Promise.resolve();
  return http(context, 'POST', base + '/arms/heartbeat', { arm: me.id, lease: lease })
    .then(function () {}, function () {});
}

/** Keep the last ten failures, with when, which cell and at which step. */
function noteFailure(state, c, err) {
  var list = state.failures || [];
  list.push({ at: new Date().toISOString().slice(11, 19),
              cell: c ? 'r' + (c.row + 1) + 'c' + (c.col + 1) : null,
              step: (err && err.step) || null,
              message: String((err && err.message) || err).slice(0, 200) });
  state.failures = list.slice(-10);
}

var ENVELOPE_KEY = 'arm-envelope';

/** What this arm can reach, from its own skill server; cached once known. */
function armEnvelope(context) {
  return Promise.resolve(context.storage.getItem(ENVELOPE_KEY)).then(function (raw) {
    if (raw) { try { return JSON.parse(raw); } catch (e) { /* refetch */ } }
    return Promise.all([
      http(context, 'GET', skillServer(context) + '/envelope'),
      http(context, 'GET', skillServer(context) + '/healthcheck'),
      http(context, 'GET', skillServer(context) + '/mount').then(null, function () { return null; })
    ]).then(function (r) {
      var e = r[0] || {};
      var kind = r[1] && r[1].backend && r[1].backend.backend;
      var simulated = !!(r[1] && r[1].backend && (r[1].backend.simulated || r[1].backend.backend === 'fake'));
      if (!(e.max_m > 0)) return null;
      var out = { min_m: e.min_m, max_m: e.max_m, backend: kind || null, simulated: simulated,
                  // a real arm is bolted down where it was measured: its mount is a fact
                  // board-state must take, not a place board-state may choose
                  fixed_mount: (r[2] && r[2].fixed && r[2].mount) || null };
      return Promise.resolve(context.storage.setItem(ENVELOPE_KEY, JSON.stringify(out)))
        .then(function () { return out; });
    }, function () { return null; });
  });
}

/**
 * On the simulator only, put the claimed tile exactly where board-state says
 * it is. board-state owns the inventory; the simulator used to keep its own,
 * laid out for a mount it no longer had, and the arm closed on thin air.
 * A real arm has real tiles, so this does nothing there.
 */
function stageTileForSim(context, c) {
  if (!c || !c.tile_at) return Promise.resolve();
  return armEnvelope(context).then(function (e) {
    if (!e || !(e.simulated || e.backend === 'fake')) return null;   // a real arm has real tiles
    return http(context, 'POST', skillServer(context) + '/sim/tiles',
                { tiles: [{ id: c.tile || 'tile', x: c.tile_at[0], y: c.tile_at[1] }] });
  }).then(function () {}, function () {});
}

function skill(context, tool, args) {
  return http(context, 'POST', skillServer(context) + '/tools/' + tool, args || {});
}

/* ───────────────────────────── one tile, a step at a time ─────────────────────────────
 *
 * A tile takes the arm 10-15 s of motion, and longer when it must wait for
 * another arm to make room. A mim must not hold a request open that long:
 * mimOE cuts long requests and slow calls short, and the arm then carried on
 * with a tile the board had already taken back -- picking with nothing in the
 * jaw, cubes vanishing, the same cell built twice, arms standing still.
 *
 * So each tick does one short step and returns. Where the tile has got to is
 * kept in storage between ticks:
 *
 *   (none) -> reserve_pick -> picking -> reserve_place -> placing -> homing -> (none)
 *                  \______________ any failure ______________/-> recovering -> (none)
 *
 * Moves are started on the skill server with "async" and polled on later
 * ticks. Every tick that holds a cell renews its lease, so a slow arm never
 * loses its cell. A skill server without async still works: its answer is the
 * result, and the tick simply moves on to the next step at once.
 */

var TASK_KEY = 'arm-agent-task';
var PICK_PATIENCE_S = 20;     // waiting for room before picking: then give the cell back unmoved
var PLACE_PATIENCE_S = 300;   // holding a tile: keep waiting for room, it has to go somewhere
var MOVE_LIMIT_S = 90;        // a single move that has not finished by then has failed

function loadTask(context) {
  return Promise.resolve(context.storage.getItem(TASK_KEY)).then(function (raw) {
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  });
}

function saveTask(context, task) {
  if (!task) return Promise.resolve(context.storage.removeItem(TASK_KEY));
  return Promise.resolve(context.storage.setItem(TASK_KEY, JSON.stringify(task)));
}

/** Ask once for the room a move needs. {ok, plan_id} or {ok:false, reason}. Never waits. */
function reserveOnce(context, base, me, op, at) {
  var body = op === 'home' ? { op: 'home' } : { op: op, x: at[0], y: at[1] };
  return http(context, 'POST', skillServer(context) + '/plan', body).then(function (plan) {
    if (!plan) return { ok: true };
    if (plan.ok === false) {
      var e = new Error(plan.message || ('cannot plan the ' + op));
      e.step = op === 'home' ? null : op;
      e.planFailed = true;
      throw e;
    }
    return http(context, 'POST', base + '/space/reserve', { arm: me.id, capsules: plan.capsules })
      .then(function (r) {
        if (r && r.ok) return { ok: true, plan_id: plan.plan_id || null };
        return { ok: false, reason: (r && r.reason) || 'another arm is in the way' };
      }, function () { return { ok: true, plan_id: plan.plan_id || null }; });   // an older board-state
  }, function (e) {
    if (e && e.planFailed) throw e;
    return { ok: true };                                                       // an older skill server
  });
}

/** Start a move. {pending:id} while it runs, {done:result} if the server answered at once, {busy}. */
function startMove(context, tool, args) {
  var body = {};
  for (var k in args) if (Object.prototype.hasOwnProperty.call(args, k)) body[k] = args[k];
  body.async = true;
  return skill(context, tool, body).then(function (r) {
    if (r && r.started && r.task_id) return { pending: r.task_id };
    if (r && r.ok === false && (r.busy || /busy/i.test(r.message || ''))) return { busy: true, message: r.message };
    return { done: r || { ok: false, message: 'no answer from the skill server' } };
  });
}

/** Has the move finished? {running} or {done:result}. */
function pollMove(context, id) {
  return http(context, 'GET', skillServer(context) + '/state').then(function (s) {
    var t = s && s.task;
    if (t && t.id === id) return t.done ? { done: t.result || { ok: false, message: 'no result' } } : { running: true };
    // The skill server restarted, or another task replaced ours: the move is lost.
    if (s && !s.busy_with) return { done: { ok: false, message: 'the arm lost track of this move' } };
    return { running: true };
  }, function () { return { running: true }; });       // a missed poll is not a failed move
}

function cellName(c) { return 'r' + (c.row + 1) + 'c' + (c.col + 1); }

function fail(message, stepName) {
  var e = new Error(message);
  e.step = stepName || null;
  return e;
}

/**
 * One step of work. Returns a summary; keeps where the tile has got to in
 * storage for the next tick.
 */
export function tick(context) {
  var env = context.env || {};
  var me = identity(env);
  var t0 = now();

  if (!enabled(env)) {
    return Promise.resolve({ arm: me.id, did: 'nothing', reason: 'this agent is switched off' });
  }

  var base = null, state = null, task = null, mountMoved = false;

  // One tick at a time. Two loops ticking the same arm -- an old terminal left
  // running, a restart -- each read the tile in hand, both acted on it, and the
  // arm was told to pick while holding and to place with nothing in the jaw.
  var LOCK_KEY = 'arm-agent-tick-lock', LOCK_S = 20, lockId = String(Math.random()).slice(2);
  var held = context.storage.getItem(LOCK_KEY);
  if (held) {
    var parts = String(held).split(':');
    if (now() - parseFloat(parts[0]) < LOCK_S) {
      return Promise.resolve({ arm: me.id, did: 'nothing', reason: 'another tick of this arm is running' });
    }
  }
  context.storage.setItem(LOCK_KEY, now() + ':' + lockId);
  function unlock(x) {
    var cur = String(context.storage.getItem(LOCK_KEY) || '');
    if (cur.split(':')[1] === lockId) context.storage.removeItem(LOCK_KEY);
    return x;
  }

  function result(did, extra) {
    var out = { arm: me.id, did: did, seconds: Math.round((now() - t0) * 100) / 100 };
    for (var k in extra || {}) out[k] = extra[k];
    return out;
  }

  function renew() {
    return task && task.c ? renewLease(context, base, me, task.c.lease) : Promise.resolve();
  }

  function dropToken() {
    if (!task || !task.token) return Promise.resolve();
    return http(context, 'POST', base + '/crossing/drop', { arm: me.id }).then(function () {}, function () {});
  }

  /** Give up on this tile: park safely, hand the cell back with the reason. */
  function failTile(err) {
    state.failed++;
    state.lastResult = 'failed: ' + err.message;
    noteFailure(state, task && task.c, err);
    var unmoved = err.step === 'yield' && !task.held;
    if (unmoved) return releaseAndClear(err);
    task.phase = 'recovering';
    task.err = { message: err.message, step: err.step || null };
    task.since = now();
    return startMove(context, 'recover', {}).then(function (m) {
      if (m.pending) { task.move = m.pending; return result('recovering', { cell: task.c.cell, reason: err.message }); }
      return releaseAndClear(err);
    }, function () { return releaseAndClear(err); });
  }

  function releaseAndClear(err) {
    var c = task.c;
    if (!c) { task = null; return Promise.resolve(result('nothing', { reason: 'the arm is clear again' })); }
    return settleHere(context, base, me)
      .then(function () {
        return http(context, 'POST', base + '/arms/release',
                    { arm: me.id, lease: c.lease,
                      reason: (err && err.message) || 'the arm could not finish this tile',
                      failed: (err && err.step) || null });
      })
      .then(null, function () {})
      .then(dropToken)
      .then(function () {
        task = null;
        return result('failed', { cell: c.cell, reason: err && err.message });
      });
  }

  /** Try to start the next move of the tile. */
  function begin(op) {
    var c = task.c;
    var at = op === 'pick' ? (c.tile_at || c.at) : c.at;
    return reserveOnce(context, base, me, op, at).then(function (g) {
      if (!g.ok) {
        var waited = now() - task.since;
        var patience = op === 'pick' ? PICK_PATIENCE_S : PLACE_PATIENCE_S;
        if (waited > patience) {
          return failTile(fail('waited ' + Math.round(waited) + ' s for room to ' + op + ': ' + g.reason,
                               op === 'pick' ? 'yield' : 'place'));
        }
        return renew().then(function () { return result('waiting', { cell: c.cell, for: 'room to ' + op, reason: g.reason }); });
      }
      var args = op === 'pick'
        ? withPlan({ x: at[0], y: at[1], tile: c.tile || null }, g)
        : withPlan({ x: at[0], y: at[1], cell: cellName(c) }, g);
      return startMove(context, op === 'pick' ? 'pick_tile' : 'place_tile', args).then(function (m) {
        if (m.busy) return renew().then(function () { return result('waiting', { cell: c.cell, for: 'the arm to finish a move' }); });
        task.phase = op === 'pick' ? 'picking' : 'placing';
        task.since = now();
        if (m.pending) { task.move = m.pending; return result(task.phase, { cell: c.cell }); }
        return finished(m.done);                       // a skill server that answers when done
      });
    }, function (e) { return failTile(e); });
  }

  /** A move has finished with result r: take the next step. */
  function finished(r) {
    var c = task.c;
    task.move = null;
    if (task.phase === 'picking') {
      if (!r || !r.ok) {
        // Only a pick the arm really tried and missed condemns the tray slot.
        return failTile(fail('pick failed: ' + ((r && r.message) || 'no answer'), /busy/i.test((r && r.message) || '') ? 'yield' : 'pick'));
      }
      task.held = true;
      task.phase = 'reserve_place';
      task.since = now();
      return renew().then(function () { return settleHere(context, base, me); }).then(function () { return begin('place'); });
    }
    if (task.phase === 'placing') {
      if (!r || !r.ok) return failTile(fail('place failed: ' + ((r && r.message) || 'no answer'), 'place'));
      task.held = false;
      task.placed = true;
      // The tile is down. Going home is inside the volume already granted.
      task.phase = 'homing';
      task.since = now();
      return startMove(context, 'go_home', {}).then(function (m) {
        if (m.pending) { task.move = m.pending; return renew().then(function () { return result('homing', { cell: c.cell }); }); }
        return finished(m.done || { ok: true });
      }, function () { return finished({ ok: false }); });
    }
    if (task.phase === 'homing') {
      state.parked = !!(r && r.ok);
      return settleHere(context, base, me)
        .then(function () { return http(context, 'POST', base + '/arms/complete', { arm: me.id, lease: c.lease }); })
        .then(function (done) {
          if (done && done.ok === false) {
            noteFailure(state, c, fail('the board did not record the tile: ' + (done.reason || 'refused'), 'complete'));
          }
          state.placed++;
          state.lastResult = 'placed ' + cellName(c);
          return dropToken().then(function () {
            task = null;
            return result('placed', { cell: c.cell, row: c.row, col: c.col, colour: c.colour,
                                      crossing: !!c.crossing, build_done: !!(done && done.done) });
          });
        });
    }
    if (task.phase === 'recovering') {
      return releaseAndClear(task.err || { message: 'recovered' });
    }
    if (task.phase === 'parking') {
      state.parked = !!(r && r.ok);
      task = null;
      return settleHere(context, base, me).then(function () { return result('nothing', { reason: 'parked' }); });
    }
    task = null;
    return Promise.resolve(result('nothing'));
  }

  /** Nothing in hand: look for a cell, or park. */
  function fresh() {
    return http(context, 'GET', skillServer(context) + '/state').then(null, function () { return null; }).then(function (st) {
      if (st && st.busy_with) return result('waiting', { for: 'the arm to finish ' + st.busy_with });
      if (st && st.holding) {
        // The arm holds a tile no claim accounts for (left from before a
        // restart or a power cut). Put it down safely before taking new work,
        // or the next pick fails with "already holding a tile".
        return startMove(context, 'recover', {}).then(function (m) {
          if (m.pending) task = { phase: 'recovering', move: m.pending, since: now() };
          return result('recovering', { reason: 'the arm was holding a tile from before' });
        });
      }
      return http(context, 'POST', base + '/arms/claim', { arm: me.id }).then(function (c) {
        if (!c || c.cell === null || c.cell === undefined) {
          var idle = result('nothing', { reason: (c && c.reason) || 'no cell available right now' });
          if (state.parked) return idle;
          return reserveOnce(context, base, me, 'home', null).then(function (g) {
            if (!g.ok) return idle;
            return startMove(context, 'go_home', withPlan({}, g)).then(function (m) {
              if (m.pending) { task = { phase: 'parking', move: m.pending, since: now() }; return idle; }
              state.parked = true;
              return settleHere(context, base, me).then(function () { return idle; });
            });
          }).then(null, function () { return idle; });
        }
        state.parked = false;
        task = { phase: 'reserve_pick', c: c, held: false, token: false, since: now() };
        var step = Promise.resolve();
        if (c.crossing) {
          step = http(context, 'POST', base + '/crossing/take', { arm: me.id }).then(function (r) {
            if (!r || !r.ok) throw fail('the crossing token is held by ' + ((r && r.heldBy) || 'another arm'), 'yield');
            task.token = true;
          });
        }
        return step
          .then(function () { return stageTileForSim(context, c); })
          .then(function () { return begin('pick'); }, function (e) { return failTile(e); });
      });
    });
  }

  /** Carry on with the tile in hand, if any. */
  function advance() {
    if (!task) return fresh();
    if (task.phase === 'reserve_pick') {
      if (mountMoved) return failTile(fail('the bench moved this arm; taking its new place', 'yield'));
      return begin('pick');
    }
    if (task.phase === 'reserve_place') return begin('place');
    if (task.move) {
      return pollMove(context, task.move).then(function (p) {
        if (p.done) return finished(p.done);
        if (now() - task.since > MOVE_LIMIT_S) {
          return failTile(fail(task.phase + ' did not finish in ' + MOVE_LIMIT_S + ' s', task.phase === 'picking' ? 'pick' : 'place'));
        }
        return renew().then(function () { return result(task.phase, { cell: task.c ? task.c.cell : null }); });
      });
    }
    return finished({ ok: true });
  }

  return loadState(context).then(function (s) {
    state = s;
    return loadTask(context);
  }).then(function (t) {
    task = t;
    return board(context);
  }).then(function (url) {
    base = url;
    // Registering again each tick doubles as the heartbeat that keeps this arm
    // listed as up. The reply carries the mount board-state has us at.
    return armEnvelope(context).then(function (env2) {
      if (env2 && !me.reach_m) { me.reach_m = env2.max_m; me.min_reach_m = env2.min_m; }
      if (env2 && env2.fixed_mount && !me.mount) me.mount = env2.fixed_mount;
      return Promise.resolve(context.storage.getItem(MOUNT_KEY)).then(function (had) {
        return http(context, 'POST', base + '/arms', me).then(function (reg) {
          var arm = reg && (reg.arm || reg);
          var m = arm && arm.mount;
          mountMoved = !!(m && had && had !== [m.x, m.y, m.yaw_deg].join(','));
          // Never change the mount under a move in progress: the frame would
          // shift mid-trajectory. A waiting pick gives its cell back instead.
          if (task && task.phase !== 'reserve_pick') return null;
          return adoptMount(context, arm);
        });
      });
    }).then(function () {
      if (!task) return settleHere(context, base, me);
    });
  })
  .then(advance)
  .then(function (outcome) {
    state.ticks++;
    state.lastAt = now();
    return Promise.all([saveState(context, state), saveTask(context, task)]).then(function () { return unlock(outcome); });
  })
  .then(null, function (err) {
    state = state || { placed: 0, failed: 0, ticks: 0 };
    state.ticks++;
    state.lastAt = now();
    state.lastResult = 'error: ' + err.message;
    noteFailure(state, task && task.c, err);
    return Promise.all([saveState(context, state), saveTask(context, task)]).then(function () {
      return unlock(result('error', { reason: err.message }));
    }, function () { return unlock(result('error', { reason: err.message })); });
  });
}

/* ───────────────────────────── views ───────────────────────────── */

export function status(context) {
  var env = context.env || {};
  var me = identity(env);
  var current = null;
  return loadTask(context).then(function (t) {
    if (t) current = { phase: t.phase, cell: t.c ? cellName(t.c) : null, held: !!t.held,
                       for_seconds: Math.round(now() - (t.since || now())) };
    return loadState(context);
  }).then(function (state) {
    return Promise.all([
      board(context).then(function (u) { return { connected: true, url: u }; },
                          function (e) { return { connected: false, error: e.message }; }),
      http(context, 'GET', skillServer(context) + '/healthcheck')
        .then(function (h) { return { connected: true, url: skillServer(context), backend: h && h.backend }; },
              function (e) { return { connected: false, url: skillServer(context), error: e.message }; })
    ]).then(function (r) {
      return {
        arm: me,
        enabled: enabled(env),
        board_state: r[0],
        skill_server: r[1],
        placed: state.placed, failed: state.failed, ticks: state.ticks,
        last_result: state.lastResult,
        // the last few things that went wrong, newest last: the one place to
        // look when a tile misbehaves
        recent_failures: state.failures || [],
        // the tile in hand, if any, and how far it has got
        current: current,
        last_tick_seconds_ago: state.lastAt ? Math.round((now() - state.lastAt) * 10) / 10 : null
      };
    });
  });
}

/** Joint angles, for the viewer. Straight through from the skill server. */
export function pose(context) {
  var me = identity(context.env || {});
  // Report the mount board-state assigned, not the one this agent was started
  // with: the viewer must draw the arm where the bench says it stands.
  var saved = context.storage.getItem(MOUNT_KEY);
  if (!me.mount && saved) {
    var p = String(saved).split(',');
    me.mount = { x: parseFloat(p[0]), y: parseFloat(p[1]), yaw_deg: parseFloat(p[2]) };
  }
  return http(context, 'GET', skillServer(context) + '/state').then(function (s) {
    return {
      arm: me.id, name: me.name, colour: me.colour, mount: me.mount,
      joints_deg: (s && s.joints_deg) || null,
      tcp_mm: (s && s.tcp_mm) || null,
      links_mm: (s && s.links_mm) || null,   // every joint position, for drawing
      gripper_deg: s ? s.gripper_deg : null,
      holding: !!(s && s.holding),
      held: (s && s.held) || null,            // the tile in the jaw: size and where it sits
      // the move under way, so a viewer can draw it exactly
      motion: (s && s.motion) || null,
      busy_with: s ? s.busy_with : null,
      ok: true
    };
  }, function (e) {
    return { arm: me.id, name: me.name, colour: me.colour, mount: me.mount, ok: false, error: e.message };
  });
}

/** Stop the arm now, and hand back anything it was holding. */
export function halt(context) {
  var me = identity(context.env || {});
  return skill(context, 'stop', {}).then(function () {
    return board(context).then(function (base) {
      return http(context, 'POST', base + '/crossing/drop', { arm: me.id });
    }, function () { return null; });
  }).then(function () { return { ok: true, arm: me.id, message: 'the arm was halted' }; },
          function (e) { return { ok: false, arm: me.id, message: e.message }; });
}
