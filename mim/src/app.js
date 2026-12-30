/**
 * Request handling for the arm-agent mim.
 *
 * A mim is invoked per HTTP request and has no persistent process, so this
 * agent does not loop by itself: each call to POST /tick does exactly one
 * tile and returns. Something has to call it repeatedly — see
 * tools/run-agent.sh, or the ROS skill server, which is already a long-running
 * process on the same box and can drive it.
 *
 * That is not a workaround. A tick is self-contained, so the agent can die
 * between ticks and lose nothing: the lease on any half-done cell expires and
 * another arm picks it up.
 *
 * Routes (relative to the mim base path, e.g. /api/arm-agent/v1):
 *   POST /tick          Do one tile. The whole loop, once
 *   GET  /status        Who this arm is, what it is connected to, how it is doing
 *   GET  /pose          Joint angles, for the viewer
 *   POST /stop          Halt the arm now
 *   POST /mcp           MCP JSON-RPC 2.0, same operations
 *   GET  /healthcheck   Liveness
 */
import { tick, status, pose, halt, identity } from './agent.js';

var SERVICE = { name: 'arm-agent', version: '1.0.0' };

var TOOLS = {
  tick: { description: 'Do one tile: claim a cell, pick the tile, place it, report. Returns what happened, including when there was nothing to do.' },
  status: { description: 'Who this arm is, whether it can see board-state and its skill server, and how many tiles it has placed.' },
  pose: { description: 'Live joint angles and fingertip position, for a viewer.' },
  stop: { description: 'Halt the arm immediately and give back the crossing token.' }
};

function send(res, status_, body) {
  res.statusCode = status_;
  if (res.setHeader) {
    // mimOE adds its own Content-Type (application/json), Access-Control-Allow-Origin
    // and -Methods to every mim response. Our header name must be lowercase: only then
    // does mimOE use our content type instead of appending its own after it (tested on
    // mimOE: 'Content-Type' gave 'text/html, application/json' and the page showed as
    // text). And we send no Allow-Origin/-Methods of our own, or they arrive doubled.
    res.setHeader('content-type', 'application/json');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
  }
  res.end(body === undefined || body === null ? '' : JSON.stringify(body));
}

function routeOf(url) {
  var path = String(url || '/').split('?')[0];
  path = path.replace(/^.*\/arm-agent\/v1/, '');
  if (path.length > 1 && path.charAt(path.length - 1) === '/') path = path.slice(0, -1);
  return path || '/';
}

function handleMcp(context, req, res) {
  var msg;
  try { msg = JSON.parse(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {})); }
  catch (e) {
    send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return Promise.resolve();
  }
  var id = msg.id;

  if (msg.method === 'initialize') {
    send(res, 200, { jsonrpc: '2.0', id: id, result: {
      protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: SERVICE } });
    return Promise.resolve();
  }
  if (msg.method === 'ping') { send(res, 200, { jsonrpc: '2.0', id: id, result: {} }); return Promise.resolve(); }
  if (msg.method === 'tools/list') {
    var list = Object.keys(TOOLS).map(function (n) {
      return { name: n, description: TOOLS[n].description,
               inputSchema: { type: 'object', properties: {}, required: [] } };
    });
    send(res, 200, { jsonrpc: '2.0', id: id, result: { tools: list } });
    return Promise.resolve();
  }
  if (msg.method === 'tools/call') {
    var name = (msg.params || {}).name;
    var run = name === 'tick' ? tick : name === 'status' ? status
            : name === 'pose' ? pose : name === 'stop' ? halt : null;
    if (!run) {
      send(res, 200, { jsonrpc: '2.0', id: id, error: { code: -32602, message: 'unknown tool: ' + name } });
      return Promise.resolve();
    }
    return run(context).then(function (out) {
      send(res, 200, { jsonrpc: '2.0', id: id, result: {
        content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
        isError: out.did === 'error' || out.ok === false } });
    }, function (e) {
      send(res, 200, { jsonrpc: '2.0', id: id,
        error: { code: -32603, message: e && e.message ? e.message : String(e) } });
    });
  }
  send(res, 200, { jsonrpc: '2.0', id: id, error: { code: -32601, message: 'unknown method: ' + msg.method } });
  return Promise.resolve();
}

export function handle(context, req, res) {
  var method = String(req.method || 'GET').toUpperCase();
  var route = routeOf(req.url);
  var env = (context && context.env) || {};
  var p;

  var ok = function (promise) {
    return promise.then(function (r) { send(res, 200, r); },
                        function (e) { send(res, 500, { error: e && e.message ? e.message : String(e) }); });
  };

  try {
    if (method === 'OPTIONS') { send(res, 204, null); return Promise.resolve(); }

    if (route === '/tick' && method === 'POST') p = ok(tick(context));
    else if (route === '/status' && method === 'GET') p = ok(status(context));
    else if (route === '/pose' && method === 'GET') p = ok(pose(context));
    else if (route === '/stop' && method === 'POST') p = ok(halt(context));
    else if (route === '/mcp' && method === 'POST') p = handleMcp(context, req, res);
    else if (route === '/mcp') { send(res, 405, { error: 'Use POST for MCP JSON-RPC requests.' }); p = Promise.resolve(); }
    else if (route === '/healthcheck') {
      var me = identity(env);
      send(res, 200, { status: 'ok', service: SERVICE.name, version: SERVICE.version,
                       arm: me.id, name: me.name, info: (context && context.info) || null });
      p = Promise.resolve();
    } else if (route === '/' && method === 'GET') {
      send(res, 200, {
        service: 'arm-agent — one robot arm, on the mesh',
        arm: identity(env),
        note: 'A mim has no loop of its own: call POST ./tick repeatedly, one tile per call.',
        endpoints: ['POST ./tick', 'GET ./status', 'GET ./pose', 'POST ./stop', 'POST ./mcp', 'GET ./healthcheck']
      });
      p = Promise.resolve();
    } else {
      send(res, 404, { code: 404, message: 'Not Found: ' + method + ' ' + route });
      p = Promise.resolve();
    }
  } catch (e) {
    send(res, 500, { error: e && e.message ? e.message : String(e) });
    p = Promise.resolve();
  }

  return p.then(null, function (e) {
    try { send(res, 500, { error: e && e.message ? e.message : String(e) }); } catch (x) { /* sent */ }
  });
}
