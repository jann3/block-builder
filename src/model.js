import * as THREE from 'three';

/*
  Modelling operations, shared by the UI and the agent API.
  Positions here are block centres (half-integers), as in the scene.
*/

const LS_PREFIX = 'bb_save_';
export const DEFAULT_COLOR = 0xc6a6c9;

const keyOf = (x, y, z) => `${x},${y},${z}`;

export function createModel(scene) {
  const blocks = [];
  const blockMaterial = new THREE.MeshStandardMaterial({ color: DEFAULT_COLOR });

  function findBlock(x, y, z) {
    return blocks.find(b =>
      b.position.x === x &&
      b.position.y === y &&
      b.position.z === z
    );
  }

  const isOccupied = (x, y, z) => findBlock(x, y, z) !== undefined;

  /** Keys of all occupied positions, for bulk operations. */
  const occupiedKeys = () => new Set(blocks.map(b => keyOf(b.position.x, b.position.y, b.position.z)));

  function setColor(block, color) {
    block.userData.originalMaterial.color.set(color ?? DEFAULT_COLOR);
  }

  /** "#rrggbb", or undefined for the default colour. */
  function getColor(block) {
    const hex = block.userData.originalMaterial.color.getHex();
    return hex === DEFAULT_COLOR ? undefined : `#${hex.toString(16).padStart(6, '0')}`;
  }

  // Does not check occupancy: callers do.
  function createBlock(x, y, z, { color, size = 1 } = {}) {
    const mat = blockMaterial.clone();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
    mesh.userData.originalMaterial = mat;
    mesh.userData.blockSize = size;
    mesh.position.set(x, y, z);
    if (color) setColor(mesh, color);
    scene.add(mesh);
    blocks.push(mesh);
    return mesh;
  }

  /** Adds [x, y, z, color?] entries, skipping occupied positions. Returns the number added. */
  function addBlocks(positions) {
    const taken = occupiedKeys();
    let added = 0;
    for (const [x, y, z, color] of positions) {
      const key = keyOf(x, y, z);
      if (taken.has(key)) continue;
      taken.add(key);
      createBlock(x, y, z, { color });
      added++;
    }
    return added;
  }

  function removeBlocks(targets) {
    const doomed = new Set(targets);
    for (const b of doomed) {
      scene.remove(b);
      b.geometry.dispose();
      b.userData.originalMaterial.dispose();
    }
    let kept = 0;
    for (const b of blocks) if (!doomed.has(b)) blocks[kept++] = b;
    blocks.length = kept;
    return doomed.size;
  }

  const clear = () => removeBlocks(blocks);

  // ---------------- Export OBJ (KNOWN GOOD) ----------------
  function buildOBJ() {
    if (!blocks.length) return '';

    const verts = [
      [0,0,0],[1,0,0],[1,1,0],[0,1,0],
      [0,0,1],[1,0,1],[1,1,1],[0,1,1]
    ];

    const faces = [
      [1,2,3],[1,3,4],
      [5,8,7],[5,7,6],
      [1,5,6],[1,6,2],
      [2,6,7],[2,7,3],
      [3,7,8],[3,8,4],
      [4,8,5],[4,5,1]
    ];

    let obj = '';
    let offset = 0;

    for (const b of blocks) {
      const { x, y, z } = b.position;
      const s = b.userData.blockSize || 1;

      for (const v of verts) {
        obj += `v ${v[0]*s+x} ${v[1]*s+y} ${v[2]*s+z}\n`;
      }

      for (const f of faces) {
        obj += `f ${f[0]+offset} ${f[1]+offset} ${f[2]+offset}\n`;
      }

      offset += 8;
    }

    return obj;
  }

  // ---------------- Export Optimized OBJ ----------------
  function buildOptimizedOBJ() {
    if (!blocks.length) return '';

    // Expand each block into its constituent unit cells.
    const gb = [];
    for (const b of blocks) {
      const s = b.userData.blockSize || 1;
      const ox = Math.round(b.position.x - s / 2);
      const oy = Math.round(b.position.y - s / 2);
      const oz = Math.round(b.position.z - s / 2);
      for (let dx = 0; dx < s; dx++)
        for (let dy = 0; dy < s; dy++)
          for (let dz = 0; dz < s; dz++)
            gb.push([ox + dx, oy + dy, oz + dz]);
    }

    const occ = new Set(gb.map(([x, y, z]) => `${x},${y},${z}`));
    const has = (x, y, z) => occ.has(`${x},${y},${z}`);

    const verts = [];
    const quads = [];
    const vmap  = new Map();

    function getV(x, y, z) {
      const k = `${x},${y},${z}`;
      if (!vmap.has(k)) { vmap.set(k, verts.length + 1); verts.push([x, y, z]); }
      return vmap.get(k);
    }

    const faceTypes = [
      [0, +1, 1, 2],
      [0, -1, 1, 2],
      [1, +1, 0, 2],
      [1, -1, 0, 2],
      [2, +1, 0, 1],
      [2, -1, 0, 1],
    ];

    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const b of gb) for (let i = 0; i < 3; i++) {
      if (b[i] < lo[i]) lo[i] = b[i];
      if (b[i] > hi[i]) hi[i] = b[i];
    }

    // Phase 1: greedy meshing — collect rectangles per plane, don't emit yet.
    const planeRects = new Map();

    for (const [na, nd, ua, va] of faceTypes) {
      for (let s = lo[na]; s <= hi[na]; s++) {
        const uw = hi[ua] - lo[ua] + 1;
        const vw = hi[va] - lo[va] + 1;
        const grid = Array.from({ length: uw }, () => new Uint8Array(vw));
        const done = Array.from({ length: uw }, () => new Uint8Array(vw));

        for (const b of gb) {
          if (b[na] !== s) continue;
          const nb = [b[0], b[1], b[2]];
          nb[na] += nd;
          if (!has(nb[0], nb[1], nb[2]))
            grid[b[ua] - lo[ua]][b[va] - lo[va]] = 1;
        }

        const nv = s + (nd === 1 ? 1 : 0);
        const key = `${na},${nd},${nv}`;
        if (!planeRects.has(key)) planeRects.set(key, []);
        const rects = planeRects.get(key);

        for (let i = 0; i < uw; i++) {
          for (let j = 0; j < vw; j++) {
            if (!grid[i][j] || done[i][j]) continue;

            let wi = 1;
            while (i + wi < uw && grid[i + wi][j] && !done[i + wi][j]) wi++;

            let wj = 1;
            ext: while (j + wj < vw) {
              for (let di = 0; di < wi; di++) {
                if (!grid[i + di][j + wj] || done[i + di][j + wj]) break ext;
              }
              wj++;
            }

            for (let di = 0; di < wi; di++)
              for (let dj = 0; dj < wj; dj++)
                done[i + di][j + dj] = 1;

            rects.push({ na, nd, ua, va, nv,
              u0: lo[ua] + i,     u1: lo[ua] + i + wi,
              v0: lo[va] + j,     v1: lo[va] + j + wj });
          }
        }
      }
    }

    // Phase 2: normalise boundaries then merge without introducing T-junctions.
    for (const rects of planeRects.values()) {

      // Step A — collect every u/v boundary coordinate from all rects in this plane
      // and split every rect along all of them. After this, all rects are atomic:
      // each spans exactly one boundary interval in each axis, so no T-junctions exist.
      const uSet = new Set(), vSet = new Set();
      for (const r of rects) { uSet.add(r.u0); uSet.add(r.u1); vSet.add(r.v0); vSet.add(r.v1); }
      const uB = [...uSet].sort((a, b) => a - b);
      const vB = [...vSet].sort((a, b) => a - b);

      const atomics = [];
      for (const r of rects) {
        const us = uB.filter(u => u >= r.u0 && u <= r.u1);
        const vs = vB.filter(v => v >= r.v0 && v <= r.v1);
        for (let ui = 0; ui < us.length - 1; ui++)
          for (let vi = 0; vi < vs.length - 1; vi++)
            atomics.push({ ...r, u0: us[ui], u1: us[ui + 1], v0: vs[vi], v1: vs[vi + 1] });
      }
      rects.length = 0;
      rects.push(...atomics);

      // Step B — T-junction-safe merge: only merge two rects when no third rect has
      // a corner on the boundary being eliminated. The range check is inclusive so it
      // also catches junction-point corners at the endpoints of the eliminated edge —
      // those become interior to the merged rect's outer edges and would be T-junctions.
      let changed = true;
      while (changed) {
        changed = false;
        outer: for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i], b = rects[j];
            let m = null, fAxis, fCoord, rMin, rMax;

            if      (a.u1===b.u0 && a.v0===b.v0 && a.v1===b.v1) { m={...a,u1:b.u1}; fAxis='u'; fCoord=a.u1; rMin=a.v0; rMax=a.v1; }
            else if (b.u1===a.u0 && a.v0===b.v0 && a.v1===b.v1) { m={...a,u0:b.u0}; fAxis='u'; fCoord=b.u1; rMin=a.v0; rMax=a.v1; }
            else if (a.v1===b.v0 && a.u0===b.u0 && a.u1===b.u1) { m={...a,v1:b.v1}; fAxis='v'; fCoord=a.v1; rMin=a.u0; rMax=a.u1; }
            else if (b.v1===a.v0 && a.u0===b.u0 && a.u1===b.u1) { m={...a,v0:b.v0}; fAxis='v'; fCoord=b.v1; rMin=a.u0; rMax=a.u1; }

            if (!m) continue;

            let safe = true;
            for (let k = 0; k < rects.length && safe; k++) {
              if (k === i || k === j) continue;
              const c = rects[k];
              for (const [cu, cv] of [[c.u0,c.v0],[c.u1,c.v0],[c.u1,c.v1],[c.u0,c.v1]]) {
                const hit = fAxis === 'u'
                  ? cu === fCoord && cv >= rMin && cv <= rMax
                  : cv === fCoord && cu >= rMin && cu <= rMax;
                if (hit) { safe = false; break; }
              }
            }

            if (safe) { rects[i] = m; rects.splice(j, 1); changed = true; break outer; }
          }
        }
      }
    }

    // Phase 3: emit merged rects as 4-vertex quads.
    for (const rects of planeRects.values()) {
      for (const { na, nd, ua, va, nv, u0, u1, v0, v1 } of rects) {
        const pt = (u, v) => { const c = [0, 0, 0]; c[na] = nv; c[ua] = u; c[va] = v; return c; };
        const flip = na % 2 === 0 ? nd : -nd;
        const corners = flip > 0
          ? [pt(u0,v0), pt(u1,v0), pt(u1,v1), pt(u0,v1)]
          : [pt(u0,v0), pt(u0,v1), pt(u1,v1), pt(u1,v0)];
        quads.push(corners.map(([x, y, z]) => getV(x, y, z)));
      }
    }

    let obj = '';
    for (const [x, y, z] of verts) obj += `v ${x} ${y} ${z}\n`;
    for (const f of quads)         obj += `f ${f.join(' ')}\n`;

    return obj;
  }

  // ---------------- Import OBJ ----------------
  function parseOBJ(text) {
    const lines = text.split('\n');
    const verts = [];
    const faces = [];

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts[0] === 'v') {
        verts.push([parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3])]);
      } else if (parts[0] === 'f') {
        const indices = parts.slice(1).map(p => parseInt(p.split('/')[0]) - 1);
        for (let i = 1; i < indices.length - 1; i++) {
          faces.push([indices[0], indices[i], indices[i + 1]]);
        }
      }
    }

    if (verts.length === 0) return [];

    // Non-optimized export writes verts starting at the block center (not the true corner),
    // so all coordinates are half-integers. Optimized export uses integer coords.
    const isNonOptimized = verts.some(v =>
      v.some(c => Math.abs(((c % 1) + 1) % 1 - 0.5) < 0.01)
    );

    const blockSet = new Set();

    if (isNonOptimized) {
      // exportOBJ writes 8 consecutive verts per block starting at the block center,
      // so the minimum corner of each group IS the block center position.
      for (let i = 0; i < verts.length; i += 8) {
        const g = verts.slice(i, i + 8);
        if (g.length < 8) break;
        const cx = Math.min(...g.map(v => v[0]));
        const cy = Math.min(...g.map(v => v[1]));
        const cz = Math.min(...g.map(v => v[2]));
        blockSet.add(`${cx},${cy},${cz}`);
      }
    } else {
      // Optimized export uses integer vertex coords. Reconstruct each block by finding
      // which unit cell sits behind each face (offset 0.5 inward from the face).
      for (const [ia, ib, ic] of faces) {
        const a = verts[ia], b = verts[ib], c = verts[ic];

        // The face is perpendicular to the axis with the least variation across vertices.
        const diffs = [0, 1, 2].map(ax =>
          Math.max(Math.abs(a[ax]-b[ax]), Math.abs(a[ax]-c[ax]), Math.abs(b[ax]-c[ax]))
        );
        const axis = diffs.indexOf(Math.min(...diffs));

        // Compute outward normal via cross product to determine which side the block is on.
        const e1 = [b[0]-a[0], b[1]-a[1], b[2]-a[2]];
        const e2 = [c[0]-a[0], c[1]-a[1], c[2]-a[2]];
        const norm = [
          e1[1]*e2[2] - e1[2]*e2[1],
          e1[2]*e2[0] - e1[0]*e2[2],
          e1[0]*e2[1] - e1[1]*e2[0]
        ];

        const faceCoord = a[axis];
        const normalDir = norm[axis] > 0 ? 1 : -1;
        // Block center on this axis is 0.5 units inward from the face.
        const blockAxisCoord = faceCoord - normalDir * 0.5;

        const ua = (axis + 1) % 3;
        const va = (axis + 2) % 3;
        const minU = Math.floor(Math.min(a[ua], b[ua], c[ua]));
        const maxU = Math.ceil(Math.max(a[ua], b[ua], c[ua]));
        const minV = Math.floor(Math.min(a[va], b[va], c[va]));
        const maxV = Math.ceil(Math.max(a[va], b[va], c[va]));

        // Each unit cell in the face's bounding rectangle is one block.
        for (let u = minU; u < maxU; u++) {
          for (let v = minV; v < maxV; v++) {
            const pos = [0, 0, 0];
            pos[axis] = blockAxisCoord;
            pos[ua] = u + 0.5;
            pos[va] = v + 0.5;
            blockSet.add(`${pos[0]},${pos[1]},${pos[2]}`);
          }
        }
      }
    }

    return [...blockSet].map(key => key.split(',').map(Number));
  }

  /** Adds the blocks described by OBJ text. Returns the number added. */
  const importOBJ = text => addBlocks(parseOBJ(text));

  // ---------------- LocalStorage Save / Load ----------------
  function getSaveNames() {
    return Object.keys(localStorage)
      .filter(k => k.startsWith(LS_PREFIX))
      .map(k => k.slice(LS_PREFIX.length))
      .sort();
  }

  function writeSave(name) {
    const data = JSON.stringify(blocks.map(b => ({
      x: b.position.x, y: b.position.y, z: b.position.z,
      s: b.userData.blockSize || 1,
      c: getColor(b)
    })));
    localStorage.setItem(LS_PREFIX + name, data);
  }

  /** Replaces the model with a save. Returns false if there is no such save. */
  function readSave(name) {
    const raw = localStorage.getItem(LS_PREFIX + name);
    if (!raw) return false;
    const data = JSON.parse(raw);
    clear();
    for (const { x, y, z, s, c } of data) createBlock(x, y, z, { color: c, size: s || 1 });
    return true;
  }

  function deleteSave(name) {
    const existed = localStorage.getItem(LS_PREFIX + name) !== null;
    localStorage.removeItem(LS_PREFIX + name);
    return existed;
  }

  return {
    blocks, findBlock, isOccupied, occupiedKeys, getColor, setColor,
    createBlock, addBlocks, removeBlocks, clear,
    buildOBJ, buildOptimizedOBJ, parseOBJ, importOBJ,
    getSaveNames, writeSave, readSave, deleteSave,
  };
}
