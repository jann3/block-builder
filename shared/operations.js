/*
  API contract, shared by the Netlify Function (validation + self-description)
  and the browser (execution). Contains no modelling logic.

  Coordinates are integer grid cells. y = 0 is the layer resting on the ground,
  and x = 0, z = 0 is the middle of the grid.
*/

export const LIMITS = {
  coord: 500,          // x, z in [-coord, coord]; y in [0, coord]
  boxCells: 8000,      // cells per fill_box
  modelBlocks: 20000,  // blocks in load_model (and the most the model may grow to)
  batch: 200,          // commands per request
  objChars: 4_000_000,
  nameChars: 100,
};

const POSITION = { x: 'x', y: 'y', z: 'x' };

export const OPERATIONS = {
  get_info:     { description: 'Block count, bounds, dimensions, colours and current filename.', params: {} },
  get_blocks:   { description: 'All blocks, or only those inside the box from..to (inclusive).', params: { from: 'cell?', to: 'cell?' } },
  get_block:    { description: 'The block at a cell, or null.', params: { x: 'int', y: 'int', z: 'int' } },
  get_model:    { description: 'The whole model as JSON, in the format load_model accepts.', params: {} },
  add_block:    { description: 'Add one block. Fails if the cell is occupied.', params: { x: 'int', y: 'int', z: 'int', color: 'color?' } },
  fill_box:     { description: 'Fill every empty cell in the box from..to (inclusive). Occupied cells are skipped.', params: { from: 'cell', to: 'cell', color: 'color?' } },
  remove_block: { description: 'Remove the block at a cell. Fails if the cell is empty.', params: { x: 'int', y: 'int', z: 'int' } },
  remove_box:   { description: 'Remove every block in the box from..to (inclusive).', params: { from: 'cell', to: 'cell' } },
  update_block: { description: 'Recolour and/or move (to) the block at a cell.', params: { x: 'int', y: 'int', z: 'int', color: 'color?', to: 'cell?' } },
  set_color:    { description: 'Recolour all blocks, or only those in the box from..to.', params: { color: 'color', from: 'cell?', to: 'cell?' } },
  center_model: { description: 'Shift the whole model in x and z so it sits over the middle of the grid, to the nearest whole cell. Height is unchanged. Block coordinates change.', params: {} },
  clear:        { description: 'Remove all blocks.', params: {} },
  load_model:   { description: 'Load model JSON: {"blocks":[{"x","y","z","color"?}]}. mode "replace" (default) or "merge".', params: { model: 'model', mode: 'mode?' } },
  save:         { description: "Save to the browser's localStorage, overwriting any save of the same name.", params: { name: 'name' } },
  load:         { description: 'Replace the model with a localStorage save.', params: { name: 'name' } },
  list_saves:   { description: 'Names of localStorage saves.', params: {} },
  delete_save:  { description: 'Delete a localStorage save.', params: { name: 'name' } },
  export_obj:   { description: 'Return the model as OBJ text. optimize culls internal faces and merges the rest, for final assets. download (default true) also downloads a file in the browser. OBJ carries no colours.', params: { optimize: 'bool?', download: 'bool?' } },
  import_obj:   { description: 'Import OBJ text produced by Block Builder. mode "merge" (default) or "replace".', params: { obj: 'obj', mode: 'mode?' } },
};

export const PARAM_TYPES = {
  int: `integer grid coordinate; |x|,|z| <= ${LIMITS.coord}, 0 <= y <= ${LIMITS.coord}`,
  cell: '{"x":int,"y":int,"z":int}',
  color: '"#rrggbb"',
  bool: 'boolean',
  name: `non-empty string, at most ${LIMITS.nameChars} characters`,
  mode: '"replace" or "merge"',
  model: `{"blocks":[...]}, at most ${LIMITS.modelBlocks} blocks`,
  obj: `string, at most ${LIMITS.objChars} characters`,
  '?': 'a trailing ? marks an optional parameter',
};

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function coordError(v, axis, label) {
  const min = axis === 'y' ? 0 : -LIMITS.coord;
  if (Number.isInteger(v) && v >= min && v <= LIMITS.coord) return null;
  return `${label} must be an integer from ${min} to ${LIMITS.coord}`;
}

function cellError(v, label) {
  if (!isObject(v)) return `${label} must be an object {x, y, z}`;
  for (const [axis, kind] of Object.entries(POSITION)) {
    const err = coordError(v[axis], kind, `${label}.${axis}`);
    if (err) return err;
  }
  return null;
}

const isColor = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

function typeError(type, v, key) {
  switch (type) {
    case 'int':   return coordError(v, key, key);
    case 'cell':  return cellError(v, key);
    case 'color': return isColor(v) ? null : `${key} must be "#rrggbb"`;
    case 'bool':  return typeof v === 'boolean' ? null : `${key} must be a boolean`;
    case 'mode':  return v === 'replace' || v === 'merge' ? null : `${key} must be "replace" or "merge"`;
    case 'name':  return typeof v === 'string' && v.trim() && v.length <= LIMITS.nameChars
      ? null : `${key} must be ${PARAM_TYPES.name}`;
    case 'obj':   return typeof v === 'string' && v && v.length <= LIMITS.objChars
      ? null : `${key} must be ${PARAM_TYPES.obj}`;
    case 'model': {
      if (!isObject(v) || !Array.isArray(v.blocks)) return `${key} must be {"blocks":[...]}`;
      if (v.blocks.length > LIMITS.modelBlocks) return `${key}.blocks exceeds ${LIMITS.modelBlocks} entries`;
      for (const [i, b] of v.blocks.entries()) {
        const err = cellError(b, `${key}.blocks[${i}]`);
        if (err) return err;
        if (b.color !== undefined && !isColor(b.color)) return `${key}.blocks[${i}].color must be "#rrggbb"`;
      }
      return null;
    }
  }
  return `unknown type ${type}`;
}

function commandError(command) {
  if (!isObject(command)) return 'command must be an object {op, params}';
  const { op, params = {} } = command;
  if (typeof op !== 'string' || !Object.hasOwn(OPERATIONS, op)) return `unknown op ${JSON.stringify(op)}`;
  if (!isObject(params)) return 'params must be an object';

  const spec = OPERATIONS[op].params;
  const unknown = Object.keys(params).find(k => !Object.hasOwn(spec, k));
  if (unknown) return `${op}: unknown parameter "${unknown}"`;

  for (const [key, decl] of Object.entries(spec)) {
    const optional = decl.endsWith('?');
    if (params[key] === undefined) {
      if (optional) continue;
      return `${op}: missing parameter "${key}"`;
    }
    const err = typeError(optional ? decl.slice(0, -1) : decl, params[key], key);
    if (err) return `${op}: ${err}`;
  }

  if ((params.from === undefined) !== (params.to === undefined) && Object.hasOwn(spec, 'from')) {
    return `${op}: "from" and "to" must be given together`;
  }
  if (op === 'fill_box') {
    const cells = ['x', 'y', 'z'].reduce((n, a) => n * (Math.abs(params.to[a] - params.from[a]) + 1), 1);
    if (cells > LIMITS.boxCells) return `fill_box: ${cells} cells exceeds the limit of ${LIMITS.boxCells}`;
  }
  return null;
}

/** Returns an error message for the first invalid command, or null. */
export function validateCommands(commands) {
  if (!Array.isArray(commands) || commands.length === 0) return 'commands must be a non-empty array';
  if (commands.length > LIMITS.batch) return `at most ${LIMITS.batch} commands per request`;
  for (const [i, command] of commands.entries()) {
    const err = commandError(command);
    if (err) return commands.length > 1 ? `commands[${i}]: ${err}` : err;
  }
  return null;
}
