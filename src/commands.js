/*
  Executes API commands against the model. Translates the API's integer grid
  cells to block centres; all modelling is done by model.js.
*/

import { LIMITS, validateCommands } from '../shared/operations.js';

class CommandError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const HALF = 0.5;
const cellOf = b => ({ x: b.position.x - HALF, y: b.position.y - HALF, z: b.position.z - HALF });
const centre = c => [c.x + HALF, c.y + HALF, c.z + HALF];
const label = c => `(${c.x}, ${c.y}, ${c.z})`;

export function createExecutor({ model, releaseBlocks, getFileName, setFileName, downloadOBJ }) {
  const { blocks } = model;

  const describe = b => {
    const color = model.getColor(b);
    return color ? { ...cellOf(b), color } : cellOf(b);
  };

  const find = cell => model.findBlock(...centre(cell));

  function mustFind(cell) {
    const block = find(cell);
    if (!block) throw new CommandError('NOT_FOUND', `No block at ${label(cell)}.`);
    return block;
  }

  /** Blocks inside from..to inclusive, or all blocks if no box is given. */
  function select(from, to) {
    if (!from) return [...blocks];
    return blocks.filter(b => {
      const c = cellOf(b);
      return ['x', 'y', 'z'].every(a =>
        c[a] >= Math.min(from[a], to[a]) && c[a] <= Math.max(from[a], to[a]));
    });
  }

  function checkRoom(extra) {
    if (blocks.length + extra > LIMITS.modelBlocks) {
      throw new CommandError('MODEL_FULL', `The model is limited to ${LIMITS.modelBlocks} blocks.`);
    }
  }

  function info() {
    const min = { x: Infinity, y: Infinity, z: Infinity };
    const max = { x: -Infinity, y: -Infinity, z: -Infinity };
    const colors = {};
    for (const b of blocks) {
      const c = cellOf(b);
      for (const a of ['x', 'y', 'z']) {
        min[a] = Math.min(min[a], c[a]);
        max[a] = Math.max(max[a], c[a]);
      }
      const color = model.getColor(b) ?? 'default';
      colors[color] = (colors[color] || 0) + 1;
    }
    const empty = blocks.length === 0;
    return {
      blockCount: blocks.length,
      bounds: empty ? null : { min, max },
      dimensions: empty
        ? { x: 0, y: 0, z: 0 }
        : { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 },
      colors,
      fileName: getFileName() || null,
    };
  }

  /** Parsed cells for load_model, as addBlocks entries. */
  const entries = list => list.map(b => [...centre(b), b.color]);

  const handlers = {
    get_info: info,
    get_blocks: ({ from, to }) => ({ blocks: select(from, to).map(describe) }),
    get_block: p => {
      const b = find(p);
      return { block: b ? describe(b) : null };
    },
    get_model: () => ({ blocks: blocks.map(describe) }),

    add_block: ({ color, ...cell }) => {
      if (find(cell)) throw new CommandError('OCCUPIED', `Cell ${label(cell)} is occupied.`);
      checkRoom(1);
      return { block: describe(model.createBlock(...centre(cell), { color })) };
    },

    fill_box: ({ from, to, color }) => {
      const lo = a => Math.min(from[a], to[a]);
      const hi = a => Math.max(from[a], to[a]);
      const cells = [];
      for (let x = lo('x'); x <= hi('x'); x++)
        for (let y = lo('y'); y <= hi('y'); y++)
          for (let z = lo('z'); z <= hi('z'); z++)
            cells.push([...centre({ x, y, z }), color]);
      const taken = model.occupiedKeys();
      checkRoom(cells.filter(([x, y, z]) => !taken.has(`${x},${y},${z}`)).length);
      const added = model.addBlocks(cells);
      return { added, skipped: cells.length - added };
    },

    remove_block: cell => ({ removed: model.removeBlocks([mustFind(cell)]) }),
    remove_box: ({ from, to }) => ({ removed: model.removeBlocks(select(from, to)) }),

    update_block: ({ color, to, ...cell }) => {
      const block = mustFind(cell);
      if (to) {
        const other = find(to);
        if (other && other !== block) throw new CommandError('OCCUPIED', `Cell ${label(to)} is occupied.`);
        block.position.set(...centre(to));
      }
      if (color) model.setColor(block, color);
      return { block: describe(block) };
    },

    set_color: ({ color, from, to }) => {
      const targets = select(from, to);
      targets.forEach(b => model.setColor(b, color));
      return { updated: targets.length };
    },

    center_model: () => {
      if (!blocks.length) return { moved: { x: 0, z: 0 }, bounds: null };
      const { min, max } = info().bounds;
      // A cell spans x..x+1, so the model's middle is (min + max + 1) / 2.
      const x = -Math.round((min.x + max.x + 1) / 2);
      const z = -Math.round((min.z + max.z + 1) / 2);
      blocks.forEach(b => { b.position.x += x; b.position.z += z; });
      return { moved: { x, z }, bounds: info().bounds };
    },

    clear: () => ({ removed: model.clear() }),

    load_model: ({ model: data, mode = 'replace' }) => {
      if (mode === 'replace') model.clear();
      else checkRoom(data.blocks.length);
      return { added: model.addBlocks(entries(data.blocks)), blockCount: blocks.length };
    },

    save: ({ name }) => {
      name = name.trim();
      model.writeSave(name);
      setFileName(name);
      return { name, blockCount: blocks.length };
    },

    load: ({ name }) => {
      name = name.trim();
      if (!model.readSave(name)) throw new CommandError('NOT_FOUND', `No save named "${name}".`);
      setFileName(name);
      return { name, blockCount: blocks.length };
    },

    list_saves: () => ({ saves: model.getSaveNames() }),

    delete_save: ({ name }) => {
      name = name.trim();
      if (!model.deleteSave(name)) throw new CommandError('NOT_FOUND', `No save named "${name}".`);
      return { deleted: name };
    },

    export_obj: ({ optimize = false, download = true }) => {
      if (!blocks.length) throw new CommandError('EMPTY_MODEL', 'There are no blocks to export.');
      const obj = optimize ? model.buildOptimizedOBJ() : model.buildOBJ();
      if (download) downloadOBJ(obj, optimize ? 'model_optimized.obj' : 'model.obj');
      return { obj };
    },

    import_obj: ({ obj, mode = 'merge' }) => {
      // A huge face would stall the tab, so bound the vertices before parsing.
      for (const [, ...v] of obj.matchAll(/^\s*v\s+(\S+)\s+(\S+)\s+(\S+)/gm)) {
        if (v.some(c => !(Math.abs(Number(c)) <= LIMITS.coord + 1))) {
          throw new CommandError('OUT_OF_RANGE', `OBJ vertices must be within ${LIMITS.coord} of the origin.`);
        }
      }
      // Parse before clearing, so bad input never destroys the current model.
      const positions = model.parseOBJ(obj);
      if (!positions.length) throw new CommandError('NO_BLOCKS', 'No blocks could be read from the OBJ text.');
      if (mode === 'replace') model.clear();
      checkRoom(positions.length);
      return { added: model.addBlocks(positions), blockCount: blocks.length };
    },
  };

  const reads = new Set(['get_info', 'get_blocks', 'get_block', 'get_model', 'list_saves', 'save', 'delete_save', 'export_obj']);

  /** Runs commands in order, stopping at the first failure. */
  return function execute(commands) {
    const invalid = validateCommands(commands);
    if (invalid) return [{ ok: false, error: { code: 'INVALID_COMMAND', message: invalid } }];

    const results = [];
    for (const { op, params = {} } of commands) {
      try {
        if (!reads.has(op)) releaseBlocks();
        results.push({ ok: true, result: handlers[op](params) });
      } catch (err) {
        if (!(err instanceof CommandError)) console.error(err);
        results.push({ ok: false, error: { code: err.code || 'EXECUTION_FAILED', message: err.message } });
        break;
      }
    }
    return results;
  };
}
