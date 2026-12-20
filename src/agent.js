/*
  Browser end of the agent bridge: an opt-in toggle and a long-poll loop.
  Nothing is sent anywhere until the user enables it, and it pauses when idle.
*/

import { setTooltip } from './tooltip.js';

const API_URL = import.meta.env.VITE_API_URL || `${import.meta.env.BASE_URL}api`;
const STORAGE_KEY = 'bb_agent_session'; // per tab, survives reload
const MAX_RESULT = 4_500_000; // characters; function request bodies are capped
const PAUSED_KEY = 'bb_agent_paused';
const IDLE_MS = 5 * 60_000; // polling stops after this long without a command
const RETRY_MS = 3000;
const MAX_RETRY_MS = 60_000;
const OFF_TEXT = 'Let an AI agent work on this model [C]';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** The handover message a user pastes to their AI agent. */
function agentPrompt(session) {
  const url = new URL(API_URL, location.href).href;
  return `Connect to the Block Builder API at ${url} and read its instructions (open that address first). `
    + `My session ID is ${session}. Use it to create and edit 3D block models as I ask, `
    + 'checking the current model before you change it. '
    + 'If you get NO_ACTIVE_SESSION, ask me to switch Connect back on.';
}

function fit(results) {
  if (JSON.stringify(results).length <= MAX_RESULT) return results;
  return [{ ok: false, error: {
    code: 'RESULT_TOO_LARGE',
    message: 'The commands ran, but the result is too large to return. Query a smaller box or export with optimize.',
  } }];
}

export function setupAgentBridge({ container, execute }) {
  const row = document.createElement('div');
  row.id = 'agent-row';
  row.innerHTML = `
    <label id="agent-label">
      <span class="switch">
        <input type="checkbox" role="switch" id="agent-toggle">
        <span class="slider"></span>
      </span>
      <span id="agent-text">Connect</span>
    </label>
    <button id="agent-copy" hidden>Copy prompt</button>
    <span id="agent-announce" class="visually-hidden" role="status"></span>
  `;
  container.appendChild(row);

  const toggle = row.querySelector('#agent-toggle');
  const copy = row.querySelector('#agent-copy');
  const text = row.querySelector('#agent-text');
  const label = row.querySelector('#agent-label');
  const announce = row.querySelector('#agent-announce');
  setTooltip(copy, 'Copy a message to send your AI agent');
  let active = null; // { session, abort } while enabled

  const post = (body, signal) => fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  function setStatus(status, description) {
    // Spoken only for changes the user did not make themselves.
    if (status !== row.dataset.status) {
      announce.textContent = status === 'paused' || status === 'error' ? description.replace(/[[\]]/g, '') : '';
    }
    row.dataset.status = status;
    setTooltip(label, description, toggle);
    text.textContent = status === 'paused' ? 'Connect (paused)' : 'Connect';
  }

  async function run({ session, abort }) {
    let result; // outcome of the last command, sent with the next poll
    let lastCommand = Date.now();
    let retry = RETRY_MS;
    while (!abort.signal.aborted) {
      // Checked between polls, and never while a result is waiting to be sent.
      if (!result && Date.now() - lastCommand > IDLE_MS) return pause();
      try {
        const res = await post({ session, action: 'poll', result }, abort.signal);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const { command } = await res.json();
        result = undefined;
        if (abort.signal.aborted) return;
        setStatus('connected', 'Your AI agent can edit this model');
        retry = RETRY_MS;
        if (command) {
          result = { id: command.id, results: fit(execute(command.commands)) };
          lastCommand = Date.now();
        }
      } catch (err) {
        if (abort.signal.aborted) return;
        console.warn('Agent bridge:', err.message);
        setStatus('error', "Can't reach the agent service. Retrying.");
        if (result && Date.now() - lastCommand > IDLE_MS) result = undefined; // long expired
        await sleep(retry);
        retry = Math.min(retry * 2, MAX_RETRY_MS);
      }
    }
  }

  function enable() {
    let session = sessionStorage.getItem(STORAGE_KEY);
    if (!session) {
      session = crypto.randomUUID();
      sessionStorage.setItem(STORAGE_KEY, session);
    }
    sessionStorage.removeItem(PAUSED_KEY);
    active = { session, abort: new AbortController() };
    toggle.checked = true;
    copy.hidden = false;
    setStatus('connecting', 'Your AI agent can edit this model');
    run(active);
  }

  function stop() {
    const { session, abort } = active;
    abort.abort();
    active = null;
    toggle.checked = false;
    copy.hidden = true;
    post({ session, action: 'disconnect' }).catch(() => {});
  }

  function disable() {
    stop();
    sessionStorage.removeItem(PAUSED_KEY);
    sessionStorage.removeItem(STORAGE_KEY); // re-enabling issues a new ID, revoking the old one
    setStatus('off', OFF_TEXT);
  }

  // Unlike disable, keeps the session ID so the agent can carry on after re-ticking.
  function pause() {
    stop();
    sessionStorage.setItem(PAUSED_KEY, '1');
    setStatus('paused', 'Paused after 5 minutes of inactivity. Switch on to resume [C]');
  }

  toggle.onchange =() => (toggle.checked ? enable() : disable());

  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(agentPrompt(active.session));
      copy.textContent = 'Copied';
      announce.textContent = 'Prompt copied';
      setTimeout(() => { copy.textContent = 'Copy prompt'; announce.textContent = ''; }, 1500);
    } catch {
      window.prompt('Copy this prompt for your AI agent', agentPrompt(active.session));
    }
  };

  if (sessionStorage.getItem(PAUSED_KEY)) setStatus('paused', 'Paused. Switch on to resume [C]');
  else if (sessionStorage.getItem(STORAGE_KEY)) enable();
  else setStatus('off', OFF_TEXT);
}
