import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls';
import { createModel, DEFAULT_COLOR } from './model.js';
import { createExecutor } from './commands.js';
import { setupAgentBridge, API_URL } from './agent.js';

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
    void main() {
      vec2 coord = vWorldPosition.xz + uSize / 2.0;
      float spacing = uSize / float(uDivisions);
      vec2 modCoord = mod(coord, spacing);
      float line = step(modCoord.x, uLineWidth) + step(spacing - modCoord.x, uLineWidth)
                 + step(modCoord.y, uLineWidth) + step(spacing - modCoord.y, uLineWidth);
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
    if (hits.length) updateGhost(hits[0]);
    else ghost.visible = false;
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

  if (mode === 'place') placeBlock();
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
      <button id="size-down">−</button>
      <span id="size-label">1×1</span>
      <button id="size-up">+</button>
    </div>
  </div>
  <div id="ui-file">
    <input type="text" id="filename-input" placeholder="untitled" spellcheck="false" autocomplete="off" aria-describedby="filename-hint">
    <div class="ui-row" id="save-load-row">
      <button id="save">Save</button>
      <button id="load">Load</button>
    </div>
    <div class="ui-row" id="import-export-row">
      <button id="import">Import</button>
      <input type="file" id="import-file" accept=".obj" style="display:none">
      <button id="export">Export</button>
    </div>
    <div class="ui-row" id="optimize-help-row">
      <label id="optimize-label"><input type="checkbox" id="optimize"> Optimize</label>
      <button id="help-btn" aria-label="Help" aria-expanded="false" aria-controls="help-modal">?</button>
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
}

btnPlace.onclick = () => {
  clearSelection();
  setHover(null);
  setMode('place');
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
      delBtn.title = 'Delete save';
      delBtn.onclick = () => { model.deleteSave(name); showLoadModal(); };

      row.appendChild(loadBtn);
      row.appendChild(delBtn);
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
  el.textContent = text;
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

const ctrlAHint    = makeHint('CTRL+A to Select All');
const deleteHint   = makeHint('Press Delete to remove blocks');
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
    </div>
    <div class="help-body">
      <div class="help-col-main">
        <div class="help-section">
          <h3>Tools &amp; Modes</h3>
          <p><strong>Place Mode</strong> - Click on the grid to place blocks.</p>
          <p><strong>Select Mode</strong> - Click blocks to select them. <kbd>Shift</kbd>+Click to add or remove from the selection. Press <kbd>Delete</kbd> to remove selected blocks.</p>
          <p><strong>Size</strong> - Use <kbd>−</kbd> and <kbd>+</kbd> to change block and selection sizes.</p>
          <p><strong>Camera</strong> - Click and drag to orbit. Right-click and drag to pan. Scroll to zoom.</p>
        </div>
        <div class="help-section">
          <h3>Saving &amp; Exporting</h3>
          <p><strong>Save / Load</strong> - Your work is saved in the browser - enter a filename and click Save.</p>
          <p><strong>Import / Export</strong> - Imports and exports OBJ files. You can also drag and drop an OBJ into the viewport.</p>
          <p class="help-highlight"><strong class="help-highlight">Optimize</strong> - When enabled, exported OBJ files will reduce and merge faces to lower the overall polygon count. Use this for finalized exports intended for other tools or games. Standard exports (without Optimize selected) can be imported back into Block Builder to continue editing.</p>
        </div>
        <div class="help-section">
          <h3>AI Agents</h3>
          <p>An AI agent that can send HTTP requests can build, edit, save and export the model in this tab.</p>
          <p>1. Switch on <strong>Agent</strong> and click <strong>Copy ID</strong>.</p>
          <p>2. Give your agent the ID and this address, for example: <em>“Use the Block Builder API at <span class="help-url">${new URL(API_URL, location.href).href}</span> with session ID (paste it) to build a small house.”</em></p>
          <p>The agent can send a <kbd>GET</kbd> request to that address to learn every operation.</p>
          <p>Keep this tab open. Agent switches off after 5 minutes without a command; switch it on again to resume with the same ID. Anyone with the ID can change your model and saves, so only share it with your agent. Switching Agent off yourself cancels the ID.</p>
        </div>
      </div>
      <div class="help-col-shortcuts">
        <div class="help-section">
          <h3>Shortcuts</h3>
          <div class="help-shortcuts">
            <span class="help-shortcut-key"><kbd>Space</kbd></span>
            <span class="help-shortcut-desc">Toggle Place / Select mode</span>
            <span class="help-shortcut-key"><kbd>−</kbd> / <kbd>+</kbd></span>
            <span class="help-shortcut-desc">Decrease / increase size</span>
            <span class="help-shortcut-key"><kbd>Shift</kbd>+Click</span>
            <span class="help-shortcut-desc">Add block to selection</span>
            <span class="help-shortcut-key"><kbd>Ctrl</kbd>+<kbd>A</kbd></span>
            <span class="help-shortcut-desc">Select all blocks</span>
            <span class="help-shortcut-key"><kbd>Delete</kbd> / Long-press</span>
            <span class="help-shortcut-desc">Delete selected blocks</span>
            <span class="help-shortcut-key"><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> / <kbd>↑</kbd><kbd>↓</kbd><kbd>←</kbd><kbd>→</kbd></span>
            <span class="help-shortcut-desc">Pan camera</span>
            <span class="help-shortcut-key"><kbd>Ctrl</kbd>+<kbd>S</kbd></span>
            <span class="help-shortcut-desc">Save</span>
            <span class="help-shortcut-key"><kbd>Ctrl</kbd>+<kbd>L</kbd></span>
            <span class="help-shortcut-desc">Load</span>
            <span class="help-shortcut-key"><kbd>Ctrl</kbd>+<kbd>I</kbd></span>
            <span class="help-shortcut-desc">Import OBJ</span>
            <span class="help-shortcut-key"><kbd>Ctrl</kbd>+<kbd>E</kbd></span>
            <span class="help-shortcut-desc">Export OBJ</span>
            <span class="help-shortcut-key"><kbd>O</kbd></span>
            <span class="help-shortcut-desc">Toggle Optimize</span>
            <span class="help-shortcut-key"><kbd>?</kbd></span>
            <span class="help-shortcut-desc">Open this help</span>
          </div>
        </div>
      </div>
    </div>
  </div>
`;
document.body.appendChild(helpModal);

const helpBtn = document.getElementById('help-btn');

function openHelpModal() {
  helpModal.classList.remove('closing');
  helpModal.classList.add('open');
  helpModal.setAttribute('aria-hidden', 'false');
  helpBtn.textContent = '✕';
  helpBtn.setAttribute('aria-expanded', 'true');
  helpBtn.setAttribute('aria-label', 'Close');
}

function closeHelpModal() {
  helpModal.classList.remove('open');
  helpModal.classList.add('closing');
  helpModal.setAttribute('aria-hidden', 'true');
  helpBtn.textContent = '?';
  helpBtn.setAttribute('aria-expanded', 'false');
  helpBtn.setAttribute('aria-label', 'Help');
  helpModal.addEventListener('animationend', () => helpModal.classList.remove('closing'), { once: true });
}

helpBtn.addEventListener('click', () => {
  if (helpModal.classList.contains('open')) closeHelpModal();
  else openHelpModal();
});

helpModal.addEventListener('click', e => {
  if (e.target === helpModal) closeHelpModal();
});

helpModal.addEventListener('wheel', e => {
  const box = helpModal.querySelector('.modal-box');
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
    }
  }
  if (e.key === 'Delete') deleteSelected();
});

window.addEventListener('keyup', e => {
  if (document.activeElement === document.getElementById('filename-input')) return;
  keysHeld.delete(e.key);
});

// ---------------- Agent API ----------------
setupAgentBridge({
  container: document.getElementById('ui-file'),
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