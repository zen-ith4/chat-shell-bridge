const $ = (id) => document.getElementById(id);
const messagesEl = $('messages');
const inputEl = $('input');

let state = { messages: [], ready: false, generating: false, url: '', connected: true };
let gotState = false;
let stick = true;
let renderedSig = '';
const outputs = new Map();
const openThink = new Set();
const codes = new Map();

const STICK_PX = 72;

function scrollTo(v) {
  messagesEl.scrollTop = v;
}

function atBottom() {
  const gap = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  return gap <= STICK_PX;
}

function jumpVisible(show) {
  $('jump').classList.toggle('hidden', !show);
}

messagesEl.addEventListener('scroll', () => {
  stick = atBottom();
  jumpVisible(!stick);
});

// The moment the reader takes over with the wheel, stop following - even if a
// render is landing in the same frame.
messagesEl.addEventListener(
  'wheel',
  () => {
    stick = false;
    jumpVisible(true);
  },
  { passive: true }
);

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function emptyHtml() {
  return `<div class="empty">
    <div class="empty-logo"></div>
    <h1>Where would you like to begin?</h1>
    <p>This window is a thin client for your DeepSeek account, plus a local agent.</p>
  </div>`;
}

function renderThread() {
  const keep = stick;
  const prevTop = messagesEl.scrollTop;
  const parts = [];
  const msgs = Array.isArray(state.messages) ? state.messages : [];

  if (!msgs.length) parts.push(emptyHtml());

  msgs.forEach((m, i) => {
    if (m.role === 'user') {
      parts.push(`<div class="msg user"><div class="bubble-user">${esc(m.text || '')}</div></div>`);
      return;
    }
    const think = m.thinking
      ? `<details class="think" data-think="${i}" ${openThink.has(i) ? 'open' : ''}>
           <summary><span class="chev">▶</span> ${esc(m.thinkTitle || 'Thought process')}</summary>
           <div class="reason">${esc(m.thinking)}</div>
         </details>`
      : '';

    const blocks = (m.blocks || [])
      .map((b, j) => {
        const key = `${i}:${j}`;
        codes.set(key, b.code);
        const out = outputs.get(key);
        return `<div class="code">
          <div class="code-head">
            <span>${esc(b.lang || 'bash')}</span>
            <div class="code-actions">
              <button data-copy="${key}">Copy</button>
              <button class="run" data-run="${key}">Run</button>
            </div>
          </div>
          <pre>${esc(b.code)}</pre>
          <div class="out ${out ? (out.err ? 'err' : '') : 'hidden'}" data-out="${key}">${out ? esc(out.text) : ''}</div>
        </div>`;
      })
      .join('');

    parts.push(`<div class="msg"><div class="assistant">${think}<div class="body">${esc(m.text)}</div>${blocks}</div></div>`);
  });

  messagesEl.innerHTML = parts.join('');

  // Only follow the conversation when the reader is already at the bottom.
  // Otherwise restore their exact position - no yanking while they read.
  if (keep) scrollTo(messagesEl.scrollHeight);
  else scrollTo(prevTop);
}

function renderChrome() {
  const connected = state.connected !== false;
  const ready = !!state.ready && connected;
  $('dot').className = 'dot ' + (connected ? (state.generating ? 'busy' : 'on') : 'off');
  $('status-text').textContent = !connected
    ? 'reconnecting…'
    : ready
      ? (state.generating ? 'DeepSeek is replying…' : 'connected')
      : 'not signed in';
  $('generating').classList.toggle('hidden', !state.generating);

  const m = state.url && state.url.match(/\/a\/chat\/s\/([0-9a-f-]{8})/);
  $('chat-title').textContent = m ? `chat ${m[1]}` : 'chat.deepseek.com';

  const showOverlay = gotState && connected && !state.ready;
  $('login').classList.toggle('hidden', !showOverlay);
  $('send').disabled = !ready;
}

function apply(s) {
  const sig = JSON.stringify(s.messages || []) + '|' + outputs.size;
  state = s;
  gotState = true;
  if (sig === renderedSig) {
    renderChrome();
    return;
  }
  renderedSig = sig;
  try {
    renderThread();
    renderChrome();
  } catch (e) {
    console.error('render failed', e);
  }
}

window.ds.onState(apply);

window.ds.onActivity((a) => {
  if (a.kind === 'start') {
    $('activity').textContent = 'running: ' + a.code.split('\n')[0].slice(0, 48);
    $('dot').className = 'dot busy';
  } else if (a.kind === 'end') {
    $('activity').textContent = `exit ${a.result.code} in ${a.result.ms}ms`;
  } else if (a.kind === 'deliver') {
    $('activity').textContent = a.bytes
      ? `attaching ${(a.bytes / 1024).toFixed(1)} KB output (${a.count} cmd)`
      : `sending ${a.count} result${a.count === 1 ? '' : 's'} in one message`;
  } else if (a.kind === 'file') {
    $('activity').textContent = `attached ${(a.bytes / 1024).toFixed(1)} KB log, temp file deleted`;
  } else if (a.kind === 'blocked') {
    $('activity').textContent = `blocked (${a.why}): ` + a.code.split('\n')[0].slice(0, 40);
    $('dot').className = 'dot off';
  } else if (a.kind === 'armed') {
    $('activity').textContent = 'agent armed — only replies after this point will run';
    $('dot').className = 'dot';
  } else if (a.kind === 'wait') {
    $('activity').textContent = a.message;
    $('dot').className = 'dot busy';
  } else if (a.kind === 'error') {
    $('activity').textContent = 'agent error: ' + a.message;
  }
});

// ---------------------------------------------------------------- composer --
function autosize() {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 220) + 'px';
}
inputEl.addEventListener('input', autosize);

async function send() {
  const text = inputEl.value.trim();
  if (!text) return;
  inputEl.value = '';
  autosize();
  stick = true;
  try {
    await window.ds.send(text);
  } catch (e) {
    inputEl.value = text;
    $('activity').textContent = e.message;
  }
}

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
$('send').addEventListener('click', send);

// ------------------------------------------------------------- interactions --
messagesEl.addEventListener('click', async (e) => {
  const runKey = e.target?.dataset?.run;
  const copyKey = e.target?.dataset?.copy;

  if (copyKey) {
    await navigator.clipboard.writeText(codes.get(copyKey) || '');
    e.target.textContent = 'Copied';
    setTimeout(() => (e.target.textContent = 'Copy'), 900);
    return;
  }

  if (runKey) {
    const btn = e.target;
    const outEl = messagesEl.querySelector(`[data-out="${runKey}"]`);
    btn.disabled = true;
    btn.textContent = 'Running…';
    outEl.classList.remove('hidden');
    outEl.textContent = '…';
    try {
      const text = await window.ds.run(codes.get(runKey));
      outputs.set(runKey, { text, err: /exit code [1-9]/.test(text) });
      outEl.textContent = text;
      outEl.classList.toggle('err', /exit code [1-9]/.test(text));
    } catch (err) {
      outEl.textContent = String(err);
      outEl.classList.add('err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run';
    }
  }
});

messagesEl.addEventListener(
  'toggle',
  (e) => {
    const d = e.target;
    if (d && d.dataset && d.dataset.think !== undefined) {
      const i = Number(d.dataset.think);
      d.open ? openThink.add(i) : openThink.delete(i);
    }
  },
  true
);

$('new-chat').addEventListener('click', () => window.ds.newChat());
$('open-driver').addEventListener('click', () => window.ds.showDriver());
$('login-open').addEventListener('click', () => window.ds.showDriver());
$('login-check').addEventListener('click', () => {
  $('activity').textContent = 'checking…';
});
$('jump').addEventListener('click', () => {
  stick = true;
  scrollTo(messagesEl.scrollHeight);
  jumpVisible(false);
});

$('agent-toggle').addEventListener('change', async (e) => {
  const on = await window.ds.setAgent(e.target.checked);
  $('agent-state').textContent = on
    ? 'On — bash blocks run automatically in ' + (window.__cwd || '~')
    : 'Off — replies are shown only.';
  $('agent-state').classList.toggle('on', on);
});

window.ds.info().then((i) => {
  window.__cwd = i.cwd;
  $('cwd').textContent = i.cwd;
  $('cwd').title = i.cwd;
});

autosize();
