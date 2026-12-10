# ISOVOX

A multiplayer isometric destructible-voxel prototype. Dark carved-stone island
floating in the void, inlaid with glowing veins. You are a **Wick**: your
Lumen is simultaneously your light radius, your health, and your currency.
Offer it to the central Beacon to push back the dark.

Live: **https://isovox.clydex.qd.je** (client on GitHub Pages) and
**https://isovox.serveousercontent.com** (direct tunnel; serveo shows a one-time
"Continue to Site" warning on free tunnels). Both reach the same authoritative
server running on the VM. The custom domain needs a GitHub-issued TLS cert,
which can lag DNS propagation by several minutes; the serveo origin works
immediately.
`wss://isovox.serveousercontent.com`).

## Play

Open the site, pick a wick-name, **KINDLE**.

- **WASD** move · **Space** jump · **Q/E** rotate camera · wheel zoom
- **LMB** hold to dig · **RMB** place · **1–5** pick block
- **F** offer all your Lumen to the Beacon (must be near it)
- **Enter** chat · **F4** cycles the art palette (Ember / Verdigris / Ossuary)
- **B** bloom · **N** ambient occlusion

Mining glow-veins (amber/verdigris inlay, crystals) yields Lumen. Falling into
the void costs 30% of it. Progress, edits, and your Lumen persist by name.

## Run locally

    npm install
    npm start        # http://localhost:8710 — server + client, one process

Env: `PORT` (default 8710), `ISOVOX_SEED` (first boot only), `ISOVOX_DATA`
(default `./data`).

Local dev against the production server: `http://localhost:8710/?server=wss://isovox.serveousercontent.com`
(or any `?server=ws://host:port` override; the client prefers same-origin on
localhost automatically).

## Deploy notes (this VM)

- `start-isovox.cmd` starts the server and keeps a serveo tunnel open with the
  reserved subdomain `isovox` (key in `keys/`, gitignored). Serveo sessions
  expire ~30 min; the loop reconnects and the reserved name persists.
- GitHub Pages serves the client from this repo via `CNAME`
  (`isovox.clydex.qd.je`); DNS is a CNAME to `ClydexLLM.github.io` managed in
  the DigitalPlat panel.
- Keep a copy of `start-isovox.cmd` in `shell:startup` to run at login.

## Layout

- `shared/physics.js` — AABB voxel physics, **shared by client and server**
- `server/server.mjs` — authoritative sim (20 Hz), WS protocol, static serving, persistence
- `server/world.mjs`, `server/noise.mjs` — island generation, block registry, run-length wire format
- `js/client.js` — Three.js iso renderer, bloom, glow-field baking, prediction + reconciliation
- `js/mesher.js` — chunk mesher with baked AO + baked glow light in vertex colours
- `data/world.json` — voxel edits, beacon progress, chat tail, per-name player state
