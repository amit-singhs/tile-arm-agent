/**
 * Local runtime for the arm-agent mim.
 *
 * Runs the code that ships to mimOE inside a mimOE-compatible context, so you
 * can develop and demo without installing mimOE.
 *
 *   node dev-server/server.js --port 8101 --arm arm-a --mount-x -0.085 \
 *       --board http://localhost:8096/api/board-state/v1 \
 *       --skill http://localhost:8099
 */
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContext, invokeMim, loadMimHandler } from './mimoe-context.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PREFIX = '/api/arm-agent/v1';

function parseArgs(argv) {
  // This server exists to run the arm during a demo, so it ticks by itself.
  // It used to sit idle until someone passed --run, which looked exactly
  // like a broken arm: registered, drawn on the bench, never moving.
  const o = { port: 8101, fresh: false, run: true, every: 400 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') o.port = parseInt(argv[++i], 10);
    else if (a === '--arm') o.arm = argv[++i];
    else if (a === '--name') o.name = argv[++i];
    else if (a === '--colour' || a === '--color') o.colour = argv[++i];
    else if (a === '--mount-x') o.mountX = argv[++i];
    else if (a === '--mount-y') o.mountY = argv[++i];
    else if (a === '--mount-yaw') o.mountYaw = argv[++i];
    else if (a === '--reach') o.reach = argv[++i];
    else if (a === '--board') o.board = argv[++i];
    else if (a === '--skill') o.skill = argv[++i];
    else if (a === '--run') o.run = true;              // tick by itself (the default)
    else if (a === '--no-run') o.run = false;          // register, but wait to be driven
    else if (a === '--every') o.every = parseInt(argv[++i], 10);
    else if (a === '--fresh') o.fresh = true;
    else if (a === '--advertise') o.advertise = argv[++i];   // this machine's address, for other machines
  }
  return o;
}

const opts = parseArgs(process.argv.slice(2));
const arm = opts.arm || 'arm-a';
const storageFile = path.join(root, '.data', `agent-${arm}-${opts.port}.json`);
if (opts.fresh) {
  // start from nothing; where a file cannot be deleted, empty it instead
  try { fs.unlinkSync(storageFile); } catch {
    try { if (fs.existsSync(storageFile)) fs.writeFileSync(storageFile, '{}'); } catch { /* nothing to clear */ }
  }
}

// Only pass on what was actually asked for. Filling in a colour and a mount
// here meant every agent started life claiming the same spot in the same
// colour, and board-state had no way to tell "unset" from "chosen".
const chosen = {};
if (opts.colour) chosen.ARM_COLOUR = opts.colour;
if (opts.mountX !== undefined) chosen.MOUNT_X = String(opts.mountX);
if (opts.mountY !== undefined) chosen.MOUNT_Y = String(opts.mountY);
if (opts.mountYaw !== undefined) chosen.MOUNT_YAW = String(opts.mountYaw);

const context = createContext({
  env: {
    ARM_ID: arm,
    ARM_NAME: opts.name || arm.toUpperCase(),
    ...chosen,
    ...(opts.reach ? { REACH_M: String(opts.reach) } : {}),
    BOARD_STATE_URL: opts.board || process.env.BOARD_STATE_URL || '',
    SKILL_SERVER_URL: opts.skill || process.env.SKILL_SERVER_URL || 'http://127.0.0.1:8099',
    INSIGHT_API_KEY: '1234',
    ENABLED: 'true',
    // Where the viewer asks this arm for its pose. On one machine, localhost; on
    // several, this machine's LAN address (--advertise 192.168.1.23).
    AGENT_URL: `http://${opts.advertise || process.env.ADVERTISE_HOST || '127.0.0.1'}:${opts.port}${API_PREFIX}`,
  },
  storageFile,
  httpPort: opts.port,
});

const handler = await loadMimHandler(pathToFileURL(path.join(root, 'mim', 'src', 'index.js')).href);
const call = (method, sub, body = '') =>
  invokeMim(handler, context, { method, url: API_PREFIX + sub, headers: {}, body });

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let url = req.url;
  if (!url.startsWith(API_PREFIX)) url = API_PREFIX + (url === '/' ? '' : url);
  const out = await invokeMim(handler, context,
    { method: req.method, url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
  res.writeHead(out.status, out.headers);
  res.end(out.body);
});

server.listen(opts.port, () => {
  const base = `http://localhost:${opts.port}`;
  console.log('');
  console.log(`  arm-agent — ${arm}`);
  console.log(`  API         : ${base}${API_PREFIX}`);
  console.log(`  board-state : ${context.env.BOARD_STATE_URL || 'discovered on the mesh'}`);
  console.log(`  skill server: ${context.env.SKILL_SERVER_URL}`);
  console.log(opts.run
    ? `  Ticking every ${opts.every} ms. Ctrl+C to stop.`
    : `  Idle: --no-run was given, so nothing calls /tick. POST /tick to step it.`);
  console.log('');
});

// A mim has no loop of its own. For convenience this dev server can provide one.
if (opts.run) {
  const loop = async () => {
    for (;;) {
      try {
        const out = JSON.parse((await call('POST', '/tick')).body);
        if (out.did === 'placed') {
          console.log(`  placed r${out.row + 1}c${out.col + 1}` +
                      (out.crossing ? ' (crossed the midline)' : '') +
                      `  ${out.seconds}s` + (out.build_done ? '   BUILD COMPLETE' : ''));
        } else if (out.did === 'failed' || out.did === 'error') {
          console.log(`  ${out.did}: ${out.reason}`);
        }
      } catch (e) {
        console.log('  tick threw:', e.message);
      }
      await new Promise((r) => setTimeout(r, opts.every));
    }
  };
  loop();
}

process.on('SIGINT', () => { context.storage.flush?.(); process.exit(0); });
