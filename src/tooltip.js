/*
  Short descriptions in a popover, replacing native title tooltips.

  Screen readers get each description through aria-describedby, so the visible
  popover is hidden from them. It shows on mouse hover or keyboard focus, stays
  while hovered, and Escape dismisses it.
*/

const SHOW_DELAY = 450;
const HIDE_DELAY = 120;
const GAP = 10;
const EDGE = 8;

const popover = document.createElement('div');
popover.className = 'tooltip';
popover.setAttribute('aria-hidden', 'true');
document.body.appendChild(popover);

// Key names are written in square brackets: "Save [Ctrl]+[S]".
const KEY = /\[([^\]]+)\]/;

/** Fills `el` with the text, showing keys as <kbd>. */
export function renderKeys(el, text) {
  el.replaceChildren(...text.split(new RegExp(KEY, 'g')).map((part, i) => {
    if (i % 2 === 0) return part; // odd entries are the captured key names
    const kbd = document.createElement('kbd');
    kbd.textContent = part;
    return kbd;
  }));
}

const plainText = text => text.replace(new RegExp(KEY, 'g'), '$1');

let current = null; // trigger the popover belongs to
let timer = null;
let count = 0;

/**
 * Describe `trigger`. `described` is the focusable element inside it, when that
 * is not the trigger itself. Calling again replaces the text.
 */
export function setTooltip(trigger, text, described = trigger) {
  trigger.dataset.tooltip = text;

  let note = document.getElementById(described.dataset.tooltipId);
  if (!note) {
    note = document.createElement('span');
    note.id = `tooltip-note-${++count}`;
    note.hidden = true; // still read when referenced
    // Kept beside the element, so it is removed along with it.
    trigger.after(note);
    described.dataset.tooltipId = note.id;
    const others = described.getAttribute('aria-describedby');
    described.setAttribute('aria-describedby', others ? `${others} ${note.id}` : note.id);
  }
  note.textContent = plainText(text);

  if (current === trigger) show(trigger);
}

function show(trigger) {
  clearTimeout(timer);
  current = trigger;
  renderKeys(popover, trigger.dataset.tooltip);
  popover.classList.add('visible');

  const target = trigger.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = popover;
  const centre = target.left + target.width / 2;
  const left = Math.max(EDGE, Math.min(centre - width / 2, window.innerWidth - width - EDGE));
  const above = target.bottom + GAP + height > window.innerHeight - EDGE;

  popover.classList.toggle('above', above);
  popover.style.left = `${left}px`;
  popover.style.top = `${above ? target.top - GAP - height : target.bottom + GAP}px`;
  popover.style.setProperty('--arrow-x', `${centre - left}px`);
}

function hide() {
  clearTimeout(timer);
  current = null;
  popover.classList.remove('visible');
}

function schedule(action, delay) {
  clearTimeout(timer);
  timer = setTimeout(action, delay);
}

const triggerOf = node => node instanceof Element ? node.closest('[data-tooltip]') : null;

document.addEventListener('pointerover', e => {
  if (e.pointerType === 'touch') return;
  if (popover.contains(e.target)) return clearTimeout(timer);
  const trigger = triggerOf(e.target);
  if (!trigger) return;
  if (trigger === current) clearTimeout(timer);
  else schedule(() => show(trigger), SHOW_DELAY);
});

document.addEventListener('pointerout', e => {
  const from = popover.contains(e.target) ? popover : triggerOf(e.target);
  if (!from || from.contains(e.relatedTarget)) return;
  if (e.relatedTarget === popover) return;
  schedule(hide, HIDE_DELAY);
});

document.addEventListener('focusin', e => {
  const trigger = triggerOf(e.target);
  if (trigger && e.target.matches(':focus-visible')) show(trigger);
});

document.addEventListener('focusout', hide);
document.addEventListener('pointerdown', e => { if (!popover.contains(e.target)) hide(); });
window.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); }, true);
window.addEventListener('resize', hide);
