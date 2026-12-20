import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls';
import { createModel, DEFAULT_COLOR } from './model.js';
import { createExecutor } from './commands.js';
import { setupAgentBridge } from './agent.js';
import { setTooltip, renderKeys } from './tooltip.js';

/*
  CLEAN BASELINE IMPLEMENTATION
  -----------------------------
  Guarantees:
  - Blocks snap to ground AND other blocks
  - Grid aligns perfectly with blocks
  - Simple OBJ export ALWAYS works in Blender
  - No greedy meshing / no optimisation
  - This is a known-good foundation
*/

// ---------------- Scene ----------------
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1d1d1e);

const camera = new THREE.PerspectiveCamera(
  60,
  window.innerWidth / window.innerHeight,
  0.1,
  1000
);
camera.position.set(10, 10, 10);
camera.lookAt(0, 0, 0);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
document.body.appendChild(renderer.domElement);

// ---------------- Controls ----------------
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

const transformControls = new TransformControls(camera, renderer.domElement);
const transformHelper = transformControls.getHelper();
transformHelper.traverse(child => {
  if (child.material) {
    const mats = Array.isArray(child.material) ? child.material : [child.material];
    mats.forEach(m => { m.transparent = true; m.opacity = 0.5; });
  }
});
scene.add(transformHelper);

transformControls.addEventListener('dragging-changed', e => {
  controls.enabled = !e.value;
});

transformControls.addEventListener('objectChange', () => {
  const obj = [...selectedBlocks][0];
  if (!obj) return;
  obj.position.set(
    snap(obj.position.x),
    Math.max(0.5, snap(obj.position.y)),
    snap(obj.position.z)
  );
});

// ---------------- Lights ----------------
scene.add(new THREE.AmbientLight(0xffffff, 0.3));

// Primary light — top-right-front
const dir = new THREE.DirectionalLight(0xffffff, 0.9);
dir.position.set(10, 20, 10);
scene.add(dir);

// Secondary light — left-front, lower, dimmer — gives the left face a distinct value
const dir2 = new THREE.DirectionalLight(0xffffff, 0.4);
dir2.position.set(-8, 4, 6);
scene.add(dir2);

// Soft fill light that follows the camera — sits behind, right, and slightly below
// the viewer so blocks always get a gentle kick of illumination from the eye direction.
const camLight = new THREE.PointLight(0xffffff, 0.7, 0);
camLight.position.set(3, -2, 5); // camera-local: right, down, behind
camera.add(camLight);
scene.add(camera);

// ---------------- Grid ----------------
const GRID_SIZE = 100;
const GRID_DIVS = 100;

const gridGeometry = new THREE.PlaneGeometry(GRID_SIZE, GRID_SIZE);
gridGeometry.rotateX(-Math.PI / 2);

const gridMaterial = new THREE.ShaderMaterial({
  uniforms: {
    uSize:         { value: GRID_SIZE },
    uDivisions:    { value: GRID_DIVS },
    uFadeDistance: { value: 16.0 },
    uLineWidth:    { value: 0.02 },
    uCenter:       { value: new THREE.Vector3(0, 0, 0) }
  },
  vertexShader: `
    varying vec3 vWorldPosition;
    void main() {
      vec4 worldPos = modelMatrix * vec4(position, 1.0);
      vWorldPosition = worldPos.xyz;
      gl_Position = projectionMatrix * viewMatrix * worldPos;
    }
  `,
  fragmentShader: `
    uniform float uSize;
    uniform float uDivisions;
    uniform float uFadeDistance;
    uniform float uLineWidth;
    uniform vec3 uCenter;
    varying vec3 vWorldPosition;

    // Antialiased line coverage for one spacing. Lines fade out once they are
    // only a few pixels apart, which would otherwise shimmer into moire.
    float gridLines(vec2 coord, vec2 pixel, float spacing) {
      vec2 d = abs(mod(coord + spacing * 0.5, spacing) - spacing * 0.5);
      vec2 width = max(vec2(uLineWidth), pixel * 0.5);
      vec2 cover = 1.0 - smoothstep(width - pixel * 0.5, width + pixel * 0.5, d);
      cover *= 1.0 - smoothstep(0.15, 0.4, pixel / spacing);
      return max(cover.x, cover.y);
    }

    void main() {
      vec2 coord = vWorldPosition.xz + uSize / 2.0;
      float spacing = uSize / float(uDivisions);
      vec2 pixel = fwidth(coord);
      // Every tenth line stays when the single-block lines get too dense.
      float line = max(gridLines(coord, pixel, spacing), gridLines(coord, pixel, spacing * 10.0));
      float dist = distance(vWorldPosition.xz, uCenter.xz);
      float fade = 1.0 - smoothstep(uFadeDistance * 0.2, uFadeDistance, dist);
      float alpha = clamp(line * fade, 0.0, 1.0);
      if (alpha < 0.01) discard;
      gl_FragColor = vec4(0.4, 0.4, 0.6, alpha);
    }
  `,
  transparent: true,
  depthWrite: false
});

const grid = new THREE.Mesh(gridGeometry, gridMaterial);
grid.frustumCulled = false;
scene.add(grid);

// The fade (and the plane under it) widens so the grid still shows around the
// furthest block from the middle.
const MIN_FADE = gridMaterial.uniforms.uFadeDistance.value;

function updateGrid() {
  let reach = 0;
  for (const { position: p } of blocks) {
    reach = Math.max(reach, Math.hypot(Math.abs(p.x) + 0.5, Math.abs(p.z) + 0.5));
  }
  const fade = gridMaterial.uniforms.uFadeDistance;
  const target = Math.max(MIN_FADE, reach * 1.5 + 4);
  if (fade.value === target) return;
  fade.value += (target - fade.value) * 0.15; // ease rather than jump
  if (Math.abs(target - fade.value) < 0.05) fade.value = target;
  const scale = Math.max(1, (fade.value * 2) / GRID_SIZE);
  grid.scale.set(scale, 1, scale);
}

// ---------------- Ground Plane ----------------
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

const model = createModel(scene);
const { blocks } = model;
const selectedBlocks = new Set();
let mode = 'place';
let currentFileName = '';

const BLOCK_SIZES = [1, 3, 5];
let blockSizeIndex = 0;
let blockSize = 1;

// ---------------- Materials ----------------
const hoverMaterial = new THREE.MeshStandardMaterial({ color: new THREE.Color(DEFAULT_COLOR).multiplyScalar(0.72) });
const selectedMaterial = new THREE.MeshStandardMaterial({ color: 0xff3366 });

// ---------------- Helpers ----------------
const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();

function snap(v) {
  return Math.floor(v) + 0.5;
}

// ---------------- Ghost ----------------
const ghost = new THREE.Mesh(
  new THREE.BoxGeometry(1, 1, 1),
  new THREE.MeshStandardMaterial({ color: 0xffffff, opacity: 0.4, transparent: true })
);
ghost.visible = false;
scene.add(ghost);

// ---------------- Placement ----------------
function updateGhost(intersect) {
  const pos = new THREE.Vector3();

  if (intersect && intersect.face && blocks.includes(intersect.object)) {
    // Start from the mouse's actual hit point so the cluster can be
    // positioned freely (not locked to the hit block's center).
    pos.copy(intersect.point);
    const n = intersect.face.normal;
    const c = intersect.object.position;
    // Normal axis: flush against the hit block face.
    if (Math.abs(n.x) > 0.5) pos.x = c.x + n.x * (1 + blockSize) / 2;
    if (Math.abs(n.y) > 0.5) pos.y = c.y + n.y * (1 + blockSize) / 2;
    if (Math.abs(n.z) > 0.5) pos.z = c.z + n.z * (1 + blockSize) / 2;
    // Perpendicular axes: snap to the 1×1 grid.
    if (Math.abs(n.x) < 0.5) pos.x = snap(pos.x);
    if (Math.abs(n.y) < 0.5) pos.y = snap(pos.y);
    if (Math.abs(n.z) < 0.5) pos.z = snap(pos.z);
  } else {
    raycaster.ray.intersectPlane(groundPlane, pos);
    pos.x = snap(pos.x);
    pos.y = blockSize / 2; // bottom row of cluster sits on the ground
    pos.z = snap(pos.z);
  }

  ghost.position.copy(pos);
  ghost.visible = true;
}

// Places the ghost under the last known pointer position, so it can be redrawn
// without waiting for the mouse to move.
function refreshGhost() {
  if (mode !== 'place') return;
  scene.updateMatrixWorld(); // blocks added since the last frame must be hittable
  raycaster.setFromCamera(mouse, camera);
  const hits = raycaster.intersectObjects([...blocks, grid]);
  if (hits.length) updateGhost(hits[0]);
  else ghost.visible = false;
}

function placeBlock() {
  const pos = ghost.position.clone();
  const half = (blockSize - 1) / 2;
  const cells = [];

  for (let dx = -half; dx <= half; dx++) {
    for (let dy = -half; dy <= half; dy++) {
      for (let dz = -half; dz <= half; dz++) {
        cells.push([pos.x + dx, pos.y + dy, pos.z + dz]);
      }
    }
  }
  model.addBlocks(cells);
}

// ---------------- Selection ----------------
const hoveredBlocks = new Set();

function setHover(target) {
  hoveredBlocks.forEach(b => {
    if (!selectedBlocks.has(b)) b.material = b.userData.originalMaterial;
  });
  hoveredBlocks.clear();
  if (!target) return;
  const arr = Array.isArray(target) ? target : [target];
  arr.forEach(b => {
    if (!selectedBlocks.has(b)) b.material = hoverMaterial;
    hoveredBlocks.add(b);
  });
}

function clearSelection() {
  selectedBlocks.forEach(b => { b.material = b.userData.originalMaterial; });
  selectedBlocks.clear();
  transformControls.detach();
}

function selectBlock(obj, additive = false) {
  if (!additive) clearSelection();

  if (selectedBlocks.has(obj)) {
    // Shift-click on already-selected block → deselect it
    selectedBlocks.delete(obj);
    obj.material = hoveredBlocks.has(obj) ? hoverMaterial : obj.userData.originalMaterial;
  } else {
    selectedBlocks.add(obj);
    obj.material = selectedMaterial;
    hoveredBlocks.delete(obj);
  }

  // Attach transform gizmo only for single selections and when not in additive mode
  if (selectedBlocks.size === 1 && !additive) {
    transformControls.attach([...selectedBlocks][0]);
  } else {
    transformControls.detach();
  }
}

function getBlocksInVolume(hitObj, faceNormal) {
  if (blockSize === 1) return [hitObj];
  const { x: cx, y: cy, z: cz } = hitObj.position;
  const { x: nx, y: ny, z: nz } = faceNormal;
  const half = (blockSize - 1) / 2;
  const posSet = new Set();
  for (let i = -half; i <= half; i++) {
    for (let j = -half; j <= half; j++) {
      for (let k = 0; k < blockSize; k++) {
        let bx = cx, by = cy, bz = cz;
        if      (Math.abs(nx) > 0.5) { by += i; bz += j; bx -= k * Math.sign(nx); }
        else if (Math.abs(ny) > 0.5) { bx += i; bz += j; by -= k * Math.sign(ny); }
        else                          { bx += i; by += j; bz -= k * Math.sign(nz); }
        posSet.add(`${bx},${by},${bz}`);
      }
    }
  }
  return blocks.filter(b => posSet.has(`${b.position.x},${b.position.y},${b.position.z}`));
}

// ---------------- Export OBJ (KNOWN GOOD) ----------------
// ---------------- File actions ----------------
function downloadOBJ(obj, fallbackName) {
  const blob = new Blob([obj], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = currentFileName ? `${currentFileName}.obj` : fallbackName;
  a.click();
}

function exportOBJ(optimize) {
  if (!blocks.length) return '';
  const obj = optimize ? model.buildOptimizedOBJ() : model.buildOBJ();
  downloadOBJ(obj, optimize ? 'model_optimized.obj' : 'model.obj');
  return obj;
}

function setFileName(name) {
  currentFileName = name;
  document.getElementById('filename-input').value = name;
}

function saveToLocalStorage() {
  const name = currentFileName.trim();
  if (!name) {
    showFilenameHint();
    document.getElementById('filename-input').focus();
    return;
  }
  model.writeSave(name);
}

// Selection and hover must be released before blocks are removed or changed.
function releaseBlocks() {
  clearSelection();
  setHover(null);
}

function loadSave(name) {
  releaseBlocks();
  if (model.readSave(name)) setFileName(name);
}

// ---------------- Input ----------------
let mouseDownX = 0, mouseDownY = 0;
const DRAG_THRESHOLD_SQ = 36; // 6px radius before a move counts as a drag

// ---------------- Long-press to delete (mobile) ----------------
let longPressTimer = null;
let longPressTouchX = 0;
let longPressTouchY = 0;

function deleteSelected() {
  if (selectedBlocks.size === 0) return;
  deletedCount += selectedBlocks.size;
  selectClickCount = 0;
  const doomed = [...selectedBlocks];
  releaseBlocks();
  model.removeBlocks(doomed);
  if (deletedCount > 4 && blocks.length > 3) showHint(ctrlAHint);
}

function cancelLongPress() {
  clearTimeout(longPressTimer);
  longPressTimer = null;
}

renderer.domElement.addEventListener('contextmenu', e => e.preventDefault());

renderer.domElement.addEventListener('touchstart', e => {
  if (mode !== 'select' || selectedBlocks.size === 0) return;
  const touch = e.touches[0];
  longPressTouchX = touch.clientX;
  longPressTouchY = touch.clientY;
  longPressTimer = setTimeout(() => {
    longPressTimer = null;
    deleteSelected();
  }, 600);
}, { passive: true });

renderer.domElement.addEventListener('touchmove', e => {
  if (longPressTimer === null) return;
  const touch = e.touches[0];
  const dx = touch.clientX - longPressTouchX;
  const dy = touch.clientY - longPressTouchY;
  if (dx * dx + dy * dy > DRAG_THRESHOLD_SQ) cancelLongPress();
}, { passive: true });

renderer.domElement.addEventListener('touchend', cancelLongPress);
renderer.domElement.addEventListener('touchcancel', cancelLongPress);

renderer.domElement.addEventListener('mousedown', e => {
  mouseDownX = e.clientX;
  mouseDownY = e.clientY;
});

renderer.domElement.addEventListener('mousemove', e => {

  mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
  mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;

  raycaster.setFromCamera(mouse, camera);
  const hits = raycaster.intersectObjects([...blocks, grid]);

  if (mode === 'place') {
    refreshGhost();
  } else if (mode === 'select') {
    const blockHit = hits.find(h => blocks.includes(h.object));
    setHover(blockHit ? getBlocksInVolume(blockHit.object, blockHit.face.normal) : null);
  }
});

renderer.domElement.addEventListener('mouseleave', () => {
  ghost.visible = false;
  setHover(null);
});

renderer.domElement.addEventListener('click', e => {
  const dx = e.clientX - mouseDownX, dy = e.clientY - mouseDownY;
  if (dx * dx + dy * dy > DRAG_THRESHOLD_SQ) return;

  raycaster.setFromCamera(mouse, camera);
  const hits = raycaster.intersectObjects(blocks);

  if (mode === 'select' && hits.length) {
    const hit = hits[0];
    if (blockSize === 1) {
      selectBlock(hit.object, e.shiftKey);
    } else {
      const volume = getBlocksInVolume(hit.object, hit.face.normal);
      if (!e.shiftKey) clearSelection();
      volume.forEach(b => {
        selectedBlocks.add(b);
        b.material = selectedMaterial;
        hoveredBlocks.delete(b);
      });
      if (selectedBlocks.size === 1 && !e.shiftKey) transformControls.attach([...selectedBlocks][0]);
      else transformControls.detach();
    }
    selectClickCount++;
    if (selectClickCount % 3 === 0) showHint(deleteHint);
  }

  if (mode === 'place') {
    placeBlock();
    refreshGhost();
  }
});

// ---------------- UI ----------------
const ui = document.createElement('div');
ui.id = 'ui';
ui.innerHTML = `
  <div id="ui-tools">
    <div class="ui-row">
      <button id="place">Place</button>
      <button id="select">Select</button>
    </div>
    <div class="ui-row" id="size-row">
      <button id="size-down" aria-label="Decrease size">−</button>
      <span id="size-label" role="status">1×1</span>
      <button id="size-up" aria-label="Increase size">+</button>
    </div>
  </div>
  <div id="ui-file">
    <div class="ui-row">
      <input type="text" id="filename-input" placeholder="untitled" spellcheck="false" autocomplete="off" aria-label="File name">
      <button id="help-btn" aria-label="Help" aria-expanded="false" aria-controls="help-modal">?</button>
    </div>
    <div class="ui-group" role="group" aria-labelledby="group-browser">
      <div class="ui-group-label" id="group-browser">Browser</div>
      <div class="ui-row">
        <button id="save">Save</button>
        <button id="load">Load</button>
      </div>
    </div>
    <div class="ui-group" role="group" aria-labelledby="group-obj">
      <div class="ui-group-label" id="group-obj">OBJ file</div>
      <div class="ui-row">
        <button id="export">Export</button>
        <button id="import">Import</button>
        <input type="file" id="import-file" accept=".obj" style="display:none">
      </div>
      <label id="optimize-label">
        <span class="switch"><input type="checkbox" role="switch" id="optimize"><span class="slider"></span></span>
        Optimize
      </label>
    </div>
    <div class="ui-group" role="group" aria-labelledby="group-agent" id="agent-group">
      <div class="ui-group-label" id="group-agent">AI agent</div>
    </div>
  </div>
`;
document.body.appendChild(ui);

const btnPlace = document.getElementById('place');
const btnSelect = document.getElementById('select');

function setMode(m) {
  mode = m;
  btnPlace.classList.toggle('active', m === 'place');
  btnSelect.classList.toggle('active', m === 'select');
  btnPlace.setAttribute('aria-pressed', m === 'place');
  btnSelect.setAttribute('aria-pressed', m === 'select');
}

btnPlace.onclick = () => {
  clearSelection();
  setHover(null);
  setMode('place');
  refreshGhost();
};

btnSelect.onclick = () => {
  setMode('select');
  ghost.visible = false;
};

setMode('place'); // start in place mode with button highlighted

function setBlockSize(index) {
  blockSizeIndex = index;
  blockSize = BLOCK_SIZES[blockSizeIndex];
  ghost.scale.setScalar(blockSize);
  const label = `${blockSize}×${blockSize}`;
  document.getElementById('size-label').textContent = label;
  document.getElementById('size-down').disabled = blockSizeIndex === 0;
  document.getElementById('size-up').disabled   = blockSizeIndex === BLOCK_SIZES.length - 1;
}

document.getElementById('size-down').onclick = () => setBlockSize(Math.max(0, blockSizeIndex - 1));
document.getElementById('size-up').onclick   = () => setBlockSize(Math.min(BLOCK_SIZES.length - 1, blockSizeIndex + 1));
setBlockSize(0);

document.getElementById('export').onclick = () => {
  exportOBJ(document.getElementById('optimize').checked);
};

document.getElementById('import').onclick = () => {
  document.getElementById('import-file').click();
};

document.getElementById('import-file').onchange = e => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => model.importOBJ(ev.target.result);
  reader.readAsText(file);
  e.target.value = '';
};

document.getElementById('filename-input').oninput = e => {
  currentFileName = e.target.value;
};

document.getElementById('save').onclick = saveToLocalStorage;
document.getElementById('load').onclick = showLoadModal;

// ---------------- Drag-and-Drop OBJ Import ----------------
const dropOverlay = document.createElement('div');
dropOverlay.style.cssText = `
  position:fixed; inset:0; display:none; align-items:center; justify-content:center;
  background:rgba(0,0,0,0.55); color:#fff; font-size:1.8rem; font-family:sans-serif;
  border:4px dashed rgba(255,255,255,0.6); box-sizing:border-box; pointer-events:none; z-index:999;
`;
dropOverlay.textContent = 'Drop OBJ to import';
document.body.appendChild(dropOverlay);

let dragDepth = 0;

document.addEventListener('dragenter', e => {
  if ([...e.dataTransfer.items].some(i => i.kind === 'file')) {
    if (++dragDepth === 1) dropOverlay.style.display = 'flex';
  }
});

document.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; dropOverlay.style.display = 'none'; }
});

document.addEventListener('dragover', e => {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});

document.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.style.display = 'none';
  const file = [...e.dataTransfer.files].find(f => f.name.toLowerCase().endsWith('.obj'));
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => model.importOBJ(ev.target.result);
  reader.readAsText(file);
});

// ---------------- Load Modal ----------------
const loadModal = document.createElement('div');
loadModal.id = 'load-modal';
document.body.appendChild(loadModal);

const loadModalBox = document.createElement('div');
loadModalBox.className = 'modal-box';
loadModal.appendChild(loadModalBox);

loadModal.addEventListener('click', e => {
  if (e.target === loadModal) hideLoadModal();
});

function hideLoadModal() {
  loadModal.classList.remove('open');
}

function showLoadModal() {
  loadModalBox.innerHTML = '';

  const title = document.createElement('div');
  title.className = 'modal-title';
  title.textContent = 'Load Save';
  loadModalBox.appendChild(title);

  const names = model.getSaveNames();

  if (names.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'modal-empty';
    empty.textContent = 'No saved files.';
    loadModalBox.appendChild(empty);
  } else {
    const list = document.createElement('div');
    list.className = 'modal-file-list';

    for (const name of names) {
      const row = document.createElement('div');
      row.className = 'modal-file-row';

      const loadBtn = document.createElement('button');
      loadBtn.className = 'modal-load-btn';
      loadBtn.textContent = name;
      loadBtn.onclick = () => { loadSave(name); hideLoadModal(); };

      const delBtn = document.createElement('button');
      delBtn.className = 'modal-delete-btn';
      delBtn.textContent = '×';
      delBtn.setAttribute('aria-label', `Delete save ${name}`);
      delBtn.onclick = () => { model.deleteSave(name); showLoadModal(); };

      row.appendChild(loadBtn);
      row.appendChild(delBtn);
      setTooltip(delBtn, 'Delete this save');
      list.appendChild(row);
    }

    loadModalBox.appendChild(list);
  }

  const footer = document.createElement('div');
  footer.className = 'modal-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'modal-cancel-btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = hideLoadModal;
  footer.appendChild(cancelBtn);
  loadModalBox.appendChild(footer);

  loadModal.classList.add('open');
}

// ---------------- Hint Popovers ----------------
function makeHint(text, role = 'status') {
  const el = document.createElement('div');
  el.className = 'hint-popover';
  renderKeys(el, text);
  el.setAttribute('role', role);
  el.setAttribute('aria-live', role === 'alert' ? 'assertive' : 'polite');
  el.setAttribute('aria-hidden', 'true');
  document.body.appendChild(el);
  return el;
}

const hintShowCount = new Map();

function showHint(el) {
  const count = hintShowCount.get(el) || 0;
  if (count >= 2) return;
  hintShowCount.set(el, count + 1);
  const rect = document.getElementById('select').getBoundingClientRect();
  el.style.left = `${rect.left + rect.width / 2}px`;
  el.style.top  = `${rect.bottom + 10}px`;
  el.classList.remove('hiding');
  el.classList.add('visible');
  el.setAttribute('aria-hidden', 'false');
  setTimeout(() => {
    el.classList.remove('visible');
    el.classList.add('hiding');
    el.addEventListener('animationend', () => {
      el.classList.remove('hiding');
      el.setAttribute('aria-hidden', 'true');
    }, { once: true });
  }, 5000);
}

const ctrlAHint    = makeHint('[Ctrl]+[A] to select all');
const deleteHint   = makeHint('Press [Delete] to remove blocks');
const filenameHint = makeHint('Enter a filename', 'alert');
filenameHint.id    = 'filename-hint';

let filenameHintTimer = null;

function showFilenameHint() {
  const input = document.getElementById('filename-input');
  const rect = input.getBoundingClientRect();
  filenameHint.style.left = `${rect.left + rect.width / 2}px`;
  filenameHint.style.top  = `${rect.bottom + 10}px`;
  filenameHint.classList.remove('hiding');
  filenameHint.classList.add('visible');
  filenameHint.setAttribute('aria-hidden', 'false');
  clearTimeout(filenameHintTimer);
  filenameHintTimer = setTimeout(() => {
    filenameHint.classList.remove('visible');
    filenameHint.classList.add('hiding');
    filenameHint.addEventListener('animationend', () => {
      filenameHint.classList.remove('hiding');
      filenameHint.setAttribute('aria-hidden', 'true');
    }, { once: true });
  }, 3000);
}

let deletedCount     = 0;
let selectClickCount = 0;

// ---------------- Help Modal ----------------
const helpModal = document.createElement('div');
helpModal.id = 'help-modal';
helpModal.setAttribute('role', 'dialog');
helpModal.setAttribute('aria-modal', 'true');
helpModal.setAttribute('aria-label', 'Help');
helpModal.setAttribute('aria-hidden', 'true');
helpModal.innerHTML = `
  <div class="modal-box help-modal-box">
    <div class="help-modal-header">
      <div class="modal-title">Help using Block Builder</div>
      <button type="button" class="help-close" aria-label="Close help">✕</button>
    </div>
    <div class="help-body" tabindex="-1">
      <div class="help-column">
        <section class="help-section">
          <h3>Tools &amp; Modes</h3>
          <p><strong>Place</strong> – Click on the grid to place blocks.</p>
          <p><strong>Select</strong> – Click blocks to select them. <kbd>Shift</kbd>+Click to add or remove from the selection. Press <kbd>Delete</kbd> to remove selected blocks.</p>
          <p><strong>Size</strong> – Use <kbd>−</kbd> and <kbd>+</kbd> to change block and selection sizes.</p>
          <p><strong>Camera</strong> – Drag to orbit. Right-drag to pan. Scroll to zoom.</p>
        </section>
        <section class="help-section">
          <h3>Saving &amp; Exporting</h3>
          <p><strong>Save / Load</strong> – Your work is saved in the browser. Enter a filename and click Save.</p>
          <p><strong>Export / Import</strong> – Exports and imports OBJ files. You can also drag and drop an OBJ into the viewport.</p>
          <p><strong>Optimize</strong> – Merges faces and removes internal ones to lower the polygon count. Use it for finished assets going to other tools or games. <em>Leave it off</em> for files you want to keep editing.</p>
        </section>
      </div>
      <section class="help-section help-shortcuts-section">
        <h3>Shortcuts</h3>
        <dl class="help-shortcuts">
          <dt><kbd>Space</kbd></dt><dd>Toggle Place / Select mode</dd>
          <dt><kbd>−</kbd> / <kbd>+</kbd></dt><dd>Decrease / increase size</dd>
          <dt><kbd>Shift</kbd>+Click</dt><dd>Add block to selection</dd>
          <dt><kbd>Ctrl</kbd>+<kbd>A</kbd></dt><dd>Select all blocks</dd>
          <dt><kbd>Delete</kbd> / Long-press</dt><dd>Delete selected blocks</dd>
          <dt><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> <kbd>↑</kbd><kbd>↓</kbd><kbd>←</kbd><kbd>→</kbd></dt><dd>Pan camera</dd>
          <dt><kbd>Ctrl</kbd>+<kbd>S</kbd></dt><dd>Save</dd>
          <dt><kbd>Ctrl</kbd>+<kbd>L</kbd></dt><dd>Load</dd>
          <dt><kbd>Ctrl</kbd>+<kbd>I</kbd></dt><dd>Import OBJ</dd>
          <dt><kbd>Ctrl</kbd>+<kbd>E</kbd></dt><dd>Export OBJ</dd>
          <dt><kbd>O</kbd></dt><dd>Toggle Optimize</dd>
          <dt><kbd>C</kbd></dt><dd>Connect or resume AI agent</dd>
          <dt><kbd>?</kbd></dt><dd>Open this help</dd>
        </dl>
      </section>
      <section class="help-section help-agents">
        <h3>AI Agents</h3>
        <p>Let an AI assistant that can access the web build with you.</p>
        <ol>
          <li>Under <strong>AI agent</strong>, switch on <strong>Connect</strong> and click <strong>Copy prompt</strong>.</li>
          <li>Paste it to your assistant, then tell it what to build.</li>
        </ol>
        <p class="help-note">Keep this tab open. Connect switches off after 5 minutes of inactivity; switch it back on, or press <kbd>C</kbd>, to carry on. Only share the prompt with your assistant, as it lets them change your models and saves.</p>
      </section>
    </div>
  </div>
`;
document.body.appendChild(helpModal);

const helpBtn = document.getElementById('help-btn');

function openHelpModal() {
  helpModal.classList.remove('closing');
  helpModal.classList.add('open');
  helpModal.setAttribute('aria-hidden', 'false');
  helpBtn.setAttribute('aria-expanded', 'true');
  keysHeld.clear();
  helpModal.querySelector('.help-body').scrollTop = 0;
  helpModal.querySelector('.help-close').focus();
}

function closeHelpModal() {
  helpModal.classList.remove('open');
  helpModal.classList.add('closing');
  helpModal.setAttribute('aria-hidden', 'true');
  helpBtn.setAttribute('aria-expanded', 'false');
  helpBtn.focus({ preventScroll: true });
  helpModal.addEventListener('animationend', () => helpModal.classList.remove('closing'), { once: true });
}

helpModal.querySelector('.help-close').addEventListener('click', closeHelpModal);

helpBtn.addEventListener('click', openHelpModal);

helpModal.addEventListener('click', e => {
  if (e.target === helpModal) closeHelpModal();
});

helpModal.addEventListener('wheel', e => {
  const box = helpModal.querySelector('.help-body');
  if (box.contains(e.target)) return;
  const lineHeight = 20;
  const delta = e.deltaMode === 2 ? e.deltaY * box.clientHeight
              : e.deltaMode === 1 ? e.deltaY * lineHeight
              : e.deltaY;
  box.scrollTop += delta;
  e.preventDefault();
}, { passive: false });


const keysHeld = new Set();

window.addEventListener('keydown', e => {
  if (document.activeElement === document.getElementById('filename-input')) return;
  if (e.key === 'Escape') {
    if (helpModal.classList.contains('open')) { closeHelpModal(); return; }
  }
  if (e.key === '?') {
    if (helpModal.classList.contains('open')) closeHelpModal();
    else openHelpModal();
    return;
  }
  // While help is open, keys belong to it, not to the scene behind.
  if (helpModal.classList.contains('open')) return;
  // Space operates a focused switch rather than changing mode.
  if (e.key === ' ' && e.target.matches('[role="switch"]')) return;
  if (!e.ctrlKey && e.key === '-') {
    e.preventDefault();
    setBlockSize(Math.max(0, blockSizeIndex - 1));
    return;
  }
  if (!e.ctrlKey && (e.key === '+' || e.key === '=')) {
    e.preventDefault();
    setBlockSize(Math.min(BLOCK_SIZES.length - 1, blockSizeIndex + 1));
    return;
  }
  if (e.ctrlKey && e.key === 'a') {
    e.preventDefault();
    setMode('select');
    ghost.visible = false;
    clearSelection();
    blocks.forEach(b => {
      selectedBlocks.add(b);
      b.material = selectedMaterial;
    });
    transformControls.detach();
    return;
  }
  if (e.ctrlKey && e.key === 's') {
    e.preventDefault();
    saveToLocalStorage();
    return;
  }
  if (e.ctrlKey && e.key === 'l') {
    e.preventDefault();
    showLoadModal();
    return;
  }
  if (e.ctrlKey && e.key === 'i') {
    e.preventDefault();
    document.getElementById('import-file').click();
    return;
  }
  if (e.ctrlKey && e.key === 'e') {
    e.preventDefault();
    exportOBJ(document.getElementById('optimize').checked);
    return;
  }
  if (!e.ctrlKey && e.key === 'o') {
    e.preventDefault();
    const cb = document.getElementById('optimize');
    cb.checked = !cb.checked;
    return;
  }

  // Only ever switches on: switching off cancels the session ID.
  if (e.key === 'c' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const agent = document.getElementById('agent-toggle');
    if (!agent.checked) agent.click();
    return;
  }

  keysHeld.add(e.key);
  if (e.key === ' ') {
    e.preventDefault();
    if (mode === 'place') {
      setMode('select');
      ghost.visible = false;
    } else {
      clearSelection();
      setHover(null);
      setMode('place');
      refreshGhost();
    }
  }
  if (e.key === 'Delete') deleteSelected();
});

window.addEventListener('keyup', e => {
  if (document.activeElement === document.getElementById('filename-input')) return;
  keysHeld.delete(e.key);
});

// ---------------- Descriptions ----------------
for (const [id, text] of Object.entries({
  'place':          'Place blocks. [Space] switches mode',
  'select':         'Select, move and delete blocks. [Space] switches mode',
  'size-down':      'Smaller size [−]',
  'size-up':        'Larger size [+]',
  'filename-input': 'Name for browser saves and exported files',
  'help-btn':       'How to use Block Builder [?]',
  'save':           'Save in this browser [Ctrl]+[S]',
  'load':           'Open a save from this browser [Ctrl]+[L]',
  'export':         'Download the model as an OBJ file [Ctrl]+[E]',
  'import':         'Add an OBJ file from your device [Ctrl]+[I]',
})) {
  setTooltip(document.getElementById(id), text);
}
setTooltip(document.getElementById('optimize-label'), 'Export with fewer polygons for finished models [O]', document.getElementById('optimize'));
setTooltip(helpModal.querySelector('.help-close'), 'Close help [Esc]');

// ---------------- Agent API ----------------
setupAgentBridge({
  container: document.getElementById('agent-group'),
  execute: createExecutor({
    model,
    releaseBlocks,
    getFileName: () => currentFileName,
    setFileName,
    downloadOBJ,
  }),
});

// ---------------- Render ----------------
const _panForward = new THREE.Vector3();
const _panRight   = new THREE.Vector3();
const _panDelta   = new THREE.Vector3();
const PAN_SPEED   = 0.08;

function animate() {
  requestAnimationFrame(animate);

  // Camera pan via WASD / arrow keys
  camera.getWorldDirection(_panForward);
  _panForward.y = 0;
  _panForward.normalize();
  _panRight.crossVectors(_panForward, new THREE.Vector3(0, 1, 0));

  _panDelta.set(0, 0, 0);
  if (keysHeld.has('w') || keysHeld.has('ArrowUp'))    _panDelta.add(_panForward);
  if (keysHeld.has('s') || keysHeld.has('ArrowDown'))  _panDelta.sub(_panForward);
  if (keysHeld.has('d') || keysHeld.has('ArrowRight')) _panDelta.add(_panRight);
  if (keysHeld.has('a') || keysHeld.has('ArrowLeft'))  _panDelta.sub(_panRight);

  if (_panDelta.lengthSq() > 0) {
    _panDelta.normalize().multiplyScalar(PAN_SPEED);
    camera.position.add(_panDelta);
    controls.target.add(_panDelta);
  }

  updateGrid();
  controls.update();
  renderer.render(scene, camera);
}
animate();

function onResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
}

window.addEventListener('resize', onResize);

function watchDPR() {
  window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    .addEventListener('change', () => { onResize(); watchDPR(); }, { once: true });
}
watchDPR();