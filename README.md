# arm-agent

One robot arm, on the **mimik mimOE** mesh.

This is the mim that makes a robot part of the system. It claims a cell from
`board-state`, tells the ROS skill server on the same machine to move the tile,
and reports what happened.

**One of these runs per robot.** It is the only thing you deploy when you add an
arm — switch the box on and the arm appears in the UI and starts helping.

---

## 1. What it does

```
board-state (somewhere on the mesh)
     ▲  claim · complete · release
     │
  arm-agent  (this mim, JavaScript, mimOE)
     │  MCP over localhost
     ▼
  skill server  (ROS 2, this machine)
     └─► MoveIt → ros2_control → motors
```

One **tick** is one tile:

```
register → claim → (take the crossing token, if the claim says so)
         → pick → place
         → complete   (or release, if anything failed)
         → drop the token
```

### Two things worth understanding

**Nothing is pushed to it.** It asks for work. That is why adding an arm needs
no configuration anywhere else, and why losing one needs no failure handling: a
whole tile fits inside one lease on purpose, so if a tick dies halfway — power
cut, crash, network gone — the lease expires and `board-state` gives that cell
to another arm. Stopping *is* the signal.

**A mim has no loop of its own.** mimOE invokes a mim per HTTP request, so this
agent does not run continuously. Each `POST /tick` does one tile and returns.
Something has to call it repeatedly — see [Driving it](#3-driving-it). That is
not a workaround: because a tick is self-contained, the agent can die between
ticks and lose nothing.

---

## 2. Run it on your machine

Needs **Node.js 18+**, plus `board-state` and a skill server running.

```bash
# terminal 1 — the shared world
cd ../tile-board-state && npm start

# terminal 2 — this arm's ROS side (no ROS needed: the fake backend is real kinematics)
cd ../so101-ros && python3 -m so101_skills.server --backend fake --port 8099 \
    --arm-id arm-a --mount-x -0.085

# terminal 3 — the agent
cd tile-arm-agent && npm install
npm start -- --arm arm-a --mount-x -0.085 \
    --board http://localhost:8096/api/board-state/v1 \
    --skill http://localhost:8099 --run
```

`--run` makes the dev server tick by itself, which a real mim cannot do. Drop it
and drive the agent yourself:

```bash
curl -s -X POST localhost:8101/tick
curl -s localhost:8101/status
```

### A second arm

Same thing with different numbers. Arms sit either side of the table:

```bash
cd ../so101-ros && python3 -m so101_skills.server --backend fake --port 8098 \
    --arm-id arm-b --mount-x 0.085
cd ../tile-arm-agent && npm start -- --port 8102 --arm arm-b --mount-x 0.085 \
    --board http://localhost:8096/api/board-state/v1 \
    --skill http://localhost:8098 --run
```

Then send a design from the UI, or straight to board-state:

```bash
curl -s -X POST localhost:8096/api/board-state/v1/jobs -H 'content-type: application/json' \
  -d '{"size":4,"cells":[1,1,1,1, 1,0,0,1, 1,0,0,1, 1,1,1,1]}'
```

Watch both terminals fill the board. **Kill one agent** and the other finishes
the picture, crossing the midline for the cells the dead arm owned.

---

## 3. Driving it

Something must call `/tick` over and over. Three ways, in order of how real
they are:

| | How | When |
|---|---|---|
| **ROS skill server** | It is already a long-running process on the same box; have it poll the agent | Production |
| **A shell loop** | `tools/run-agent.sh http://localhost:8101 0.4` | Demos, and any mimOE deployment today |
| **`--run`** | The dev server ticks for you | Local development only |

Tick roughly every 0.3–0.5 s. A tick that finds nothing to do returns
immediately and costs almost nothing.

---

## 4. Build the mim image and deploy it

### Step 1 — mimOE on this machine (once)

```bash
curl -L https://raw.githubusercontent.com/mimik-mimOE/mimOE-SE/main/install-mimOE-ai.sh | bash
mkdir -p ~/.mimoe && echo 'MCM_API_KEY=<your key>' >> ~/.mimoe/mimoe-api-key.env
```

### Step 2 — build the image

```bash
npm run mim:build
```

webpack and babel compile `mim/src/` into a single **ES5** bundle — ES5 because
mimOE runs JavaScript in Duktape, with no arrow functions and no native
`Promise`, which is why `core-js` is bundled. Then
`@mimik/edge-ms-packager` wraps it as `mim/deploy/arm-agent-v1-1.0.0.tar`.

### Step 3 — deploy, with this arm's identity

Every arm runs the same image; only the environment differs.

```bash
ARM_ID=arm-a ARM_NAME="Arm A" ARM_COLOUR="#12A594" \
MOUNT_X=-0.085 MOUNT_Y=0 MOUNT_YAW=90 \
SKILL_SERVER_URL=http://127.0.0.1:8099 \
  npm run mim:deploy -- --redeploy
```

On the second machine, the same command with `ARM_ID=arm-b` and `MOUNT_X=0.085`.

### Step 4 — check it, then drive it

```bash
curl -s http://localhost:8083/api/arm-agent/v1/status
tools/run-agent.sh http://localhost:8083/api/arm-agent/v1
```

`board-state` is found by mimOE link-local discovery, so there is no URL to set
unless you want to pin one with `BOARD_STATE_URL`.

---

## 5. Settings

| Variable | Default | Meaning |
|---|---|---|
| `ARM_ID` | `arm-a` | Stable id. Must be unique on the mesh |
| `ARM_NAME`, `ARM_COLOUR` | — | How this arm appears in the UI |
| `MOUNT_X`, `MOUNT_Y` | `0`, `0` | Where it is bolted, in table metres |
| `MOUNT_YAW` | `90` | Which way it faces, from table +x. **90 = facing the table** |
| `REACH_M` | `0.206` | Usable outer radius. Not the datasheet reach |
| `SKILL_SERVER_URL` | `http://127.0.0.1:8099` | The ROS side, always local |
| `BOARD_STATE_URL` | *(empty)* | Pin board-state instead of discovering it |
| `ENABLED` | `true` | `false` parks this arm without undeploying it |

**`MOUNT_YAW` is the one to get right.** It says which way the arm faces. Arms
on the back edge face the table, which is +y, so yaw is 90. Set it to 0 and
every target lands behind the arm, where the shoulder cannot turn — a mistake
that reads as "nothing is reachable" rather than as a frame error.

---

## 6. The API

Relative to the mim base path (`/api/arm-agent/v1`).

| Route | Does |
|---|---|
| `POST /tick` | Do one tile. The whole loop, once |
| `GET /status` | Who this arm is, what it is connected to, how many tiles it has placed |
| `GET /pose` | Live joint angles, for the viewer |
| `POST /stop` | Halt the arm now and give back the crossing token |
| `POST /mcp` | MCP: `tick`, `status`, `pose`, `stop` |
| `GET /healthcheck` | Liveness |

A tick returns what happened, and "nothing to do" is a normal answer:

```jsonc
{ "arm": "arm-a", "did": "placed", "row": 2, "col": 3, "crossing": false, "seconds": 4.1 }
{ "arm": "arm-a", "did": "nothing", "reason": "no cell available right now" }
{ "arm": "arm-a", "did": "failed", "cell": 9, "reason": "pick failed: closed on nothing" }
```

On `failed` the agent gives the cell straight back, so another arm can take it
rather than everyone waiting for the lease to run out.

---

## 7. Testing

```bash
npm test
```

The tests run the mim the way mimOE does, against a stub board-state and a stub
skill server: a clean tile, a pick that fails, a claim that finds nothing, and
the crossing token.

**End to end**, with the real board-state and skill server, is the check that
matters. From the `dev` folder:

```bash
# board-state + two skill servers + two agents, then a design
# (the sequence in section 2, with both arms)
```

Kill one agent mid-build. The other finishes, and `GET /state` on board-state
shows the per-arm counts summing to the total.

---

## 8. Layout

```
tile-arm-agent/
├── mim/src/
│   ├── agent.js       The loop: register, claim, pick, place, complete
│   ├── app.js         Routes, HTTP + MCP
│   ├── discovery.js   Finds board-state via mimOE Insight (link-local)
│   └── index.js       mimOE entry: mimikModule.exports
├── dev-server/        Local runtime, with an optional tick loop
├── tools/run-agent.sh Drives /tick from a shell
└── test/
```

## 9. Troubleshooting

- **`no board-state on the mesh`** — its mim is not deployed, or it is on
  another subnet. Pin it with `BOARD_STATE_URL` to check.
- **`nothing: no cell available right now`** — normal when the board is done or
  every remaining cell is out of this arm's reach, or held by another arm.
- **`cannot reach that tile`** — almost always `MOUNT_YAW`. See section 5.
- **`closed on nothing`** — the arm went to the right place and found no tile.
  On the simulator, its staging was not seeded; on hardware, the tile moved.
- **`the crossing token is held by …`** — another arm is past the midline.
  Normal; the next tick will try again.
- **Nothing happens at all** — nothing is calling `/tick`. See section 3.

## License

MIT
