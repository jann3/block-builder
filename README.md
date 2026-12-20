# Block Builder

A simple browser-based 3D voxel mesh tool built with Three.js. Place and remove blocks on a grid, save your work to the browser, and export the result as an OBJ file.

## Features

- **Place mode** — click to place blocks on the grid or on top of existing blocks
- **Select mode** — click to select a block (highlights pink), shift-click to add to the selection; move handle appears for single selections (suppressed while shift is held)
- **Block size** — use the − / + buttons (or keyboard shortcuts) to switch between 1×1, 3×3, and 5×5 placement clusters; size applies to both placement and selection
- **Delete** — press the Delete key or long-press on a touch screen to remove all selected blocks at once
- **Camera** — click and drag to orbit, right-click and drag to pan, scroll to zoom, WASD / arrow keys to pan
- **Save / Load** — save the current scene to the browser's localStorage under a named file; the Load button opens a dialog listing all saves, each with a delete option
- **Filename** — type a project name into the filename field; this name is used as the OBJ filename when exporting
- **OBJ import** — import an OBJ file via the Import button or by dragging and dropping a `.obj` file onto the window; both standard and optimized exports are supported
- **OBJ export** — export the mesh as a standard OBJ file; standard exports can be re-imported into Block Builder to continue editing
- **Optimized OBJ export** — switch on Optimize before exporting to get a clean mesh with faces reduced and merged for a lower polygon count; intended for finalized exports to other tools or games
- **Agent API** — switch on Connect (under AI agent) to let an AI agent inspect and modify the open model over HTTP (see [Agent API](#agent-api))
- **Help modal** — click the `?` button to open an in-app help overlay covering all features and shortcuts; press `?` or Escape to dismiss
- **Responsive layout** — the toolbar rearranges for portrait and small screens, with the file controls moving to the bottom of the screen when space is limited

## Install

Requires [Node.js](https://nodejs.org).

```bash
npm install
npm run dev
```

Then open the local URL shown in the terminal (typically `http://localhost:5173`).

## Agent API

A Netlify Function (`netlify/functions/api.mjs`) lets an AI agent drive an open Block Builder tab. The function only validates and relays: all modelling runs in the browser.

```
agent ──POST /api──▶ Netlify Function ◀──long poll── browser tab
                     (Netlify Blobs as a short-lived mailbox)
```

1. Run `npx netlify-cli dev` (plain `npm run dev` does not serve the function), or deploy to Netlify.
2. In the app, switch on **Connect** (under AI agent), then **Copy prompt**.
3. Paste the prompt to your agent. It contains the API address and session ID; `GET /api` returns every operation, its parameters and the limits.

```bash
curl http://localhost:8888/api

curl http://localhost:8888/api -d '{"session":"<id>","op":"get_info"}'

curl http://localhost:8888/api -d '{"session":"<id>","commands":[
  {"op":"fill_box","params":{"from":{"x":0,"y":0,"z":0},"to":{"x":4,"y":0,"z":4},"color":"#88aa55"}},
  {"op":"add_block","params":{"x":2,"y":1,"z":2}},
  {"op":"save","params":{"name":"demo"}}
]}'
```

Coordinates are integer grid cells, with `y = 0` resting on the ground and `x = 0, z = 0` in the middle of the grid. `center_model` shifts a finished model over the middle. A single command returns `{ok, result}` or `{ok:false, error:{code, message}}`; a batch returns `{ok, results}`, stopping at the first failure without rollback.

Things to know:

- **Access:** anyone holding the session ID can read and change the model and its localStorage saves while Connect is on. Switching it off revokes the ID.
- **Idle pause:** after 5 minutes without a command the tab stops polling. Switch **Connect** on again to resume with the same ID.
- **Tab:** it must stay open. One command (or batch) is processed at a time per session.
- **Usage:** a connected tab holds a function request open continuously (one request every 20 seconds when idle), which counts against your Netlify usage, mostly as function compute time.
- **Rate limit:** 300 requests per minute per IP and domain, set in the function's `config`. Over that, Netlify answers `429`.
- **Colours:** kept in saves and JSON, not in OBJ files.
- **Hosting:** the app calls `<base>/api`. If it is served from a different host than the functions, set `VITE_API_URL` at build time.

## Controls

| Input | Action |
|---|---|
| Click | Place block (Place mode) / Select block (Select mode) |
| Shift + click | Add block to selection |
| Click + drag | Orbit camera |
| Right-click + drag | Pan camera |
| Scroll | Zoom camera |
| W / A / S / D | Pan camera |
| Arrow keys | Pan camera |
| Space | Toggle between Place and Select mode |
| − / + | Decrease / increase block size |
| Delete | Delete selected block(s) |
| Long-press (touch) | Delete selected block(s) |
| Drag & drop `.obj` | Import OBJ file |
| Ctrl + A | Select all blocks |
| Ctrl + S | Save to localStorage |
| Ctrl + L | Open Load dialog |
| Ctrl + I | Import OBJ file |
| Ctrl + E | Export OBJ file |
| O | Toggle Optimize on/off |
| C | Connect or resume the AI agent |
| ? | Open / close help |
