const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const MAX_OUT = 4000;
const FULL_CAP = 200000;
const INLINE_LIMIT = 6000;
const TIMEOUT = 120000;
const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'console', 'terminal', '']);

// The agent will happily run whatever bash the model writes, and a model in the
// middle of a "disk is full" chat writes sudo commands. Those must never run
// silently: they are blocked and reported back instead of executed.
const RISKY = [
  { re: /(^|[\s;&|(])(sudo|doas|pkexec)\b/, why: 'needs root privileges' },
  { re: /(^|[\s;&|(])su(\s|$)/, why: 'needs a login shell' },
  { re: /(^|[\s;&|(])mkfs(\.\w+)?\b/, why: 'formats a filesystem' },
  { re: /\bdd\b[^|;&]*\bof=\/dev\//, why: 'writes raw data to a device' },
  { re: /\b(fdisk|parted|sgdisk|wipefs|blkdiscard)\b/, why: 'changes partitions' },
  { re: /(^|\s)(>|>>)\s*\/etc\//, why: 'overwrites a file in /etc' },
  { re: /\btee\s+(-a\s+)?\/etc\//, why: 'overwrites a file in /etc' },
  { re: /\b(sed|perl)\s+-i[^|;&]*\/etc\//, why: 'edits a file in /etc' },
  { re: /\b(cp|mv|install|ln)\b[^|;&]*\s\/etc\//, why: 'changes a file in /etc' },
  { re: /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(\/|~|\$HOME)(\s|$)/, why: 'deletes a root or home path' },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/, why: 'powers off or reboots' },
  { re: /\bchmod\s+(-R\s+)?[0-7]{3,4}\s+\/(\s|$)/, why: 'changes root permissions' },
  { re: /\bchown\s+(-R\s+)?\S+\s+\/(\s|$)/, why: 'changes root ownership' },
  { re: /:\s*\(\s*\)\s*\{.*\}\s*;\s*:/, why: 'fork bomb' },
  { re: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba)?sh\b/, why: 'pipes a download into a shell' },
];

function riskyReason(cmd) {
  const hit = RISKY.find((r) => r.re.test(cmd));
  return hit ? hit.why : '';
}
const CDP_PORT = Number(process.env.DS_CDP_PORT || 9222);
const CDP = `http://127.0.0.1:${CDP_PORT}`;
const PROFILE =
  process.env.DS_PROFILE || path.join(os.homedir(), '.cache', 'deepseek-chrome-profile');
const CHROME = process.env.DS_CHROME || '/usr/bin/google-chrome-stable';
const URL = 'https://chat.deepseek.com';

let ui = null;
let cdp = null;
let chromeChild = null;
let agentOn = false;
let busy = false;
let state = { url: '', ready: false, generating: false, messages: [] };
let handledHash = '';
let stableTicks = 0;
let lastSig = '';
const seen = new Set();
// Assistant replies that existed before the agent was armed. Without this the
// virtual list can re-expose an old reply and its blocks run again as if new.
const baselined = new Set();
const cwd = process.env.HOME || '/home';

app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Runs in the DeepSeek tab. String.raw keeps \n literal for the page.
const EXTRACT = String.raw`(() => {
  const out = [];
  for (const m of document.querySelectorAll('.ds-message')) {
    const userEl = m.querySelector('.fbb737a4');
    const md = m.querySelector('.ds-assistant-message-main-content');
    const thinkEl = m.querySelector('.ds-think-content');
    if (!md && !userEl) continue;
    if (md) {
      const blocks = [...md.querySelectorAll('.md-code-block')].map((b) => ({
        lang: (((b.querySelector('.md-code-block-banner') || {}).innerText) || '').split('\n')[0].trim().toLowerCase(),
        code: (((b.querySelector('pre') || {}).innerText) || '').trim(),
      }));
      const clone = md.cloneNode(true);
      clone.querySelectorAll('.md-code-block').forEach((x) => x.remove());
      let thinkTitle = '';
      for (const el of m.querySelectorAll('div,span')) {
        if (el.children.length) continue;
        const t = (el.innerText || '').trim();
        if (/^Thought for\b/i.test(t)) { thinkTitle = t; break; }
      }
      out.push({ role: 'assistant', text: clone.innerText.trim(), thinking: thinkEl ? thinkEl.innerText.trim() : '', thinkTitle, blocks });
    } else {
      out.push({ role: 'user', text: userEl.innerText.trim(), thinking: '', blocks: [] });
    }
  }
  return {
    url: location.href,
    ready: !!document.querySelector('textarea[placeholder="Message DeepSeek"]'),
    generating: (() => {
      const btn = document.querySelector('.ds-button.ds-button--primary.ds-button--circle');
      if (!btn) return false;
      const icon = btn.querySelector('svg path');
      const d = icon ? icon.getAttribute('d') || '' : '';
      // While a reply streams, the send arrow is replaced by a stop square.
      if (d.startsWith('M2 4.88')) return true;
      const ta = document.querySelector('textarea[placeholder="Message DeepSeek"]');
      const active = !String(btn.className).includes('ds-button--disabled');
      const typed = !!(ta && ta.value.trim());
      return active && !typed;
    })(),
    notice: [...document.querySelectorAll('[role=alert],[class*=toast],[class*=Toast],[class*=dialog],[class*=Dialog]')]
      .map((el) => (el.innerText || '').trim())
      .filter((t) => t && t.length < 240)
      .join(' | '),
    messages: out,
  };
})()`;

const FILL = (text) => `(() => {
  const el = document.querySelector('textarea[placeholder="Message DeepSeek"]');
  if (!el) return false;
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(text)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`;

const ENTER = `(() => {
  const el = document.querySelector('textarea[placeholder="Message DeepSeek"]');
  if (!el) return false;
  el.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
  }));
  return true;
})()`;

// ------------------------------------------------------------------- CDP -----
async function cdpUp() {
  try {
    const r = await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch {
    return false;
  }
}

function launchChrome() {
  if (chromeChild) return;
  if (!fs.existsSync(PROFILE)) {
    throw new Error(`Chrome profile not found: ${PROFILE}`);
  }
  chromeChild = spawn(
    CHROME,
    [
      `--user-data-dir=${PROFILE}`,
      `--remote-debugging-port=${CDP_PORT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--start-maximized',
      // Keep the page rendering while it is occluded/backgrounded: DeepSeek's
      // virtual message list renders nothing when the tab reports itself hidden.
      '--disable-features=CalculateNativeWinOcclusion',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      'about:blank',
    ],
    { detached: true, stdio: 'ignore' }
  );
  chromeChild.unref();
}

async function ensureChrome() {
  if (await cdpUp()) return;
  launchChrome();
  for (let i = 0; i < 60; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Chrome did not open its debug port');
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const api = {
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const mid = ++id;
          pending.set(mid, { res, rej });
          ws.send(JSON.stringify({ id: mid, method, params }));
        });
      },
      close() {
        try {
          ws.close();
        } catch {}
      },
    };
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    });
    ws.addEventListener('open', () => resolve(api));
    ws.addEventListener('error', () => reject(new Error('CDP socket error')));
  });
}

async function attachPage() {
  const list = await (await fetch(`${CDP}/json/list`)).json();
  let page = list.find((p) => p.type === 'page' && (p.url || '').includes('chat.deepseek.com'));
  if (!page) {
    const r = await fetch(`${CDP}/json/new?${encodeURIComponent(URL)}`, { method: 'PUT' });
    page = await r.json();
  }
  cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send('Page.enable').catch(() => {});
  const cur = await evalIn('location.href').catch(() => '');
  if (!cur || !cur.includes('chat.deepseek.com')) {
    await cdp.send('Page.navigate', { url: URL }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function evalIn(expression) {
  if (!cdp) throw new Error('not connected');
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval failed');
  return r.result.value;
}

// -------------------------------------------------------------- chat glue ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// DeepSeek throttles rapid turns. Keep a gap between messages and space out retries.
const MIN_GAP = Number(process.env.DS_MIN_GAP || 2500);
const LIMIT_RE =
  /(too many requests|requests? (are )?(too|so) frequent|rate.?limit|try again later|请求过于频繁|操作太频繁|请稍后再试|服务器繁忙|生成过于频繁)/i;
let lastSendAt = 0;

async function textareaEmpty() {
  return evalIn(`(() => {
    const el = document.querySelector('textarea[placeholder="Message DeepSeek"]');
    return el ? el.value.trim() === '' : false;
  })()`);
}

// Did our message actually land in the transcript?
async function echoed(text) {
  const want = JSON.stringify(text.slice(0, 80));
  return evalIn(`(() => {
    const nodes = [...document.querySelectorAll('.fbb737a4')].slice(-3);
    return nodes.some((n) => (n.innerText || '').trim().startsWith(${want}));
  })()`);
}

async function countUsers() {
  return evalIn(`document.querySelectorAll('.fbb737a4').length`).catch(() => -1);
}

const GENERATING = `(() => {
  const btn = document.querySelector('.ds-button.ds-button--primary.ds-button--circle');
  if (!btn) return false;
  const icon = btn.querySelector('svg path');
  const d = icon ? icon.getAttribute('d') || '' : '';
  if (d.startsWith('M2 4.88')) return true;
  const ta = document.querySelector('textarea[placeholder="Message DeepSeek"]');
  const active = !String(btn.className).includes('ds-button--disabled');
  const typed = !!(ta && ta.value.trim());
  return active && !typed;
})()`;

async function waitIdle(maxMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (!(await evalIn(GENERATING).catch(() => false))) return true;
    await sleep(1000);
  }
  return false;
}

async function noticeText() {
  return evalIn(`(() => {
    const els = [...document.querySelectorAll('[role=alert],[class*=toast],[class*=Toast],[class*=dialog],[class*=Dialog]')];
    return els.map((e) => (e.innerText || '').trim()).filter(Boolean).join(' | ');
  })()`).catch(() => '');
}

// Is the file already sitting in the composer (chips render the filename)?
async function attachmentChip(name) {
  return evalIn(`(() => {
    const ta = document.querySelector('textarea[placeholder="Message DeepSeek"]');
    if (!ta) return false;
    // Walk up only while the ancestor still excludes the transcript, so a chip
    // in an older message can never be mistaken for one in the composer.
    let node = ta;
    while (node.parentElement && !node.parentElement.querySelector('.ds-message')) {
      node = node.parentElement;
    }
    return node.innerText.includes(${JSON.stringify(name)});
  })()`).catch(() => false);
}

async function attachFile(file) {
  await cdp.send('DOM.enable').catch(() => {});
  const { root } = await cdp.send('DOM.getDocument', { depth: 1 });
  const { nodeId } = await cdp.send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: 'input[type=file]',
  });
  if (!nodeId) throw new Error('DeepSeek file input not found');
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] });
}

// Sends one message and waits until it is visibly in the chat. Retries with
// backoff instead of hammering the server (which is what got us throttled).
async function deliver(text, file = null) {
  let backoff = 0;
  const name = file ? path.basename(file) : '';
  console.log('[deliver]', { file: name || null, chars: text.length });
  for (let attempt = 1; attempt <= 4; attempt++) {
    const gap = MIN_GAP - (Date.now() - lastSendAt);
    if (gap > 0) await sleep(gap);

    // Posting while the previous reply is still streaming makes DeepSeek drop
    // or duplicate turns. Wait for it to finish first.
    if (!(await waitIdle())) throw new Error('DeepSeek stayed busy for 2 minutes');

    if (file && !(await attachmentChip(name))) {
      await attachFile(file);
      let ready = false;
      for (let i = 0; i < 20; i++) {
        if (await attachmentChip(name)) {
          ready = true;
          break;
        }
        await sleep(400);
      }
      if (!ready) throw new Error('DeepSeek did not accept the file attachment');
    }

    const before = await countUsers();
    const ok = await evalIn(FILL(text));
    if (!ok) throw new Error('Not signed in to DeepSeek');
    await sleep(120);
    await evalIn(ENTER);
    await sleep(500);

    // Enter was swallowed (e.g. focus on a button): click the real send control.
    if (!(await textareaEmpty())) {
      await evalIn(`(() => {
        const btn = document.querySelector('.ds-button.ds-button--primary.ds-button--circle');
        if (btn && !String(btn.className).includes('ds-button--disabled')) { btn.click(); return true; }
        return false;
      })()`);
      await sleep(400);
    }

    // Accepted = our text shows up, or the transcript gained a user bubble.
    // Both are checked over a long window: a slow queued turn used to look like
    // a failure, and the retry posted the same message twice.
    let landed = false;
    for (let i = 0; i < 25; i++) {
      if ((await echoed(text)) || (before >= 0 && (await countUsers()) > before)) {
        landed = true;
        break;
      }
      await sleep(800);
    }
    if (landed) {
      lastSendAt = Date.now();
      return true;
    }

    const note = await noticeText();
    const limited = LIMIT_RE.test(note) || LIMIT_RE.test(text);
    backoff = limited ? Math.min(15000 * 2 ** (attempt - 1), 120000) : 6000 * attempt;
    console.warn('[deliver] not accepted', { attempt, limited, note: note.slice(0, 120), backoff });
    announce({
      kind: 'wait',
      message: limited
        ? `DeepSeek throttled us — waiting ${Math.round(backoff / 1000)}s`
        : `Message not accepted — retrying in ${Math.round(backoff / 1000)}s`,
    });
    await sleep(backoff);
  }
  throw new Error('DeepSeek did not accept the message after 4 tries');
}

async function sendToDeepSeek(text) {
  return deliver(text);
}

// --------------------------------------------------------------- executor ----
function runShell(cmd) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('bash', ['-lc', cmd], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let out = '';
    let err = '';
    let truncated = false;
    const cap = (s) => {
      if (s.length > MAX_OUT) {
        truncated = true;
        return s.slice(0, MAX_OUT);
      }
      return s;
    };
    // Full copies (bounded) for the message / log file.
    let fullOut = '';
    let fullErr = '';
    let fullCut = false;
    const keep = (s) => {
      if (s.length <= FULL_CAP) return s;
      fullCut = true;
      return s.slice(0, FULL_CAP);
    };
    child.stdout.on('data', (d) => {
      const t = d.toString();
      out = cap(out + t);
      fullOut = keep(fullOut + t);
    });
    child.stderr.on('data', (d) => {
      const t = d.toString();
      err = cap(err + t);
      fullErr = keep(fullErr + t);
    });
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, TIMEOUT);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code: code ?? `signal ${signal}`,
        out,
        err,
        truncated,
        fullOut,
        fullErr,
        fullCut,
        ms: Date.now() - started,
      });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({
        code: 'spawn error',
        out: '',
        err: String(e),
        truncated,
        fullOut,
        fullErr,
        fullCut,
        ms: Date.now() - started,
      });
    });
  });
}

function fence(text) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

function formatResult(r) {
  let body = `Command finished in ${r.ms}ms with exit code ${r.code}.`;
  if (r.truncated) body += `\n(Output truncated to ${MAX_OUT} chars.)`;
  const f = fence('');
  if (r.out) body += `\n\nstdout:\n${f}\n${r.out}\n${f}`;
  if (r.err) body += `\n\nstderr:\n${f}\n${r.err}\n${f}`;
  if (!r.out && !r.err) body += '\n\n(no stdout/stderr — the command produced no output)';
  return body;
}

const hashOf = (m) =>
  crypto
    .createHash('sha1')
    .update(m.role + '|' + m.text + '|' + (m.thinking || '') + '|' + JSON.stringify(m.blocks))
    .digest('hex');
const announce = (e) => ui?.webContents.send('activity', e);

// DeepSeek unmounts messages that scroll out of view, so the raw DOM list is a
// moving window, not a transcript. Keep an append-only copy: merge what is
// visible into it, and update the last assistant bubble in place while it streams.
let transcript = [];
let chatKey = '';

function mergeTranscript(incoming, url) {
  const key = (String(url || '').match(/\/a\/chat\/s\/([0-9a-f-]+)/) || [])[1] || 'new';
  // A freshly created conversation moves from / to /a/chat/s/<id>: same thread.
  const created = chatKey === 'new' && key !== 'new';
  if (key !== chatKey && !created) {
    transcript = [];
  }
  chatKey = key;
  const seenKeys = new Set(transcript.map(hashOf));

  for (const m of incoming) {
    const key2 = hashOf(m);
    const last = transcript[transcript.length - 1];
    const sameBubble =
      last &&
      last.role === 'assistant' &&
      m.role === 'assistant' &&
      (m.text.startsWith(last.text) || last.text.startsWith(m.text));

    if (sameBubble) {
      if (key2 !== hashOf(last)) transcript[transcript.length - 1] = m;
      continue;
    }
    if (seenKeys.has(key2)) continue;

    // A shorter/earlier variant of the same streaming reply: ignore it.
    if (last && last.role === 'assistant' && m.role === 'assistant' && last.text.startsWith(m.text)) continue;

    transcript.push(m);
    seenKeys.add(key2);
  }
  return transcript;
}

// A one-line label for a command. Shebangs and leading comments are useless as
// headers ("### 1. `#!/usr/bin/env bash`"), so pick the first real statement.
function labelOf(code, max = 90) {
  const lines = String(code).split('\n').map((l) => l.trim());
  const pick =
    lines.find((l) => l && !l.startsWith('#') && !l.startsWith('//')) ||
    lines.find((l) => l) ||
    '(empty)';
  return pick.length > max ? pick.slice(0, max - 1) + '…' : pick;
}

// One message with every result, instead of N messages one after another —
// the burst is what made DeepSeek throttle us mid-run.
function formatBatch(results) {
  const blocked = results.filter((r) => r.blocked).length;
  const ran = results.length - blocked;
  const parts = [
    blocked
      ? `${ran} command${ran === 1 ? '' : 's'} finished, ${blocked} blocked.`
      : `All ${results.length} command${results.length === 1 ? '' : 's'} finished.`,
  ];
  results.forEach((r, i) => {
    if (r.blocked) {
      parts.push(
        `\n\n### ${i + 1}. \`${labelOf(r.code)}\`\n` +
          `BLOCKED — ${r.blocked}. Not executed; a human has to run this.`
      );
      return;
    }
    const f = fence('');
    let body = `\n\n### ${i + 1}. \`${labelOf(r.code)}\`\nexit ${r.res.code} in ${r.res.ms}ms`;
    if (r.res.fullOut) body += `\n\nstdout:\n${f}\n${r.res.fullOut}\n${f}`;
    if (r.res.fullErr) body += `\n\nstderr:\n${f}\n${r.res.fullErr}\n${f}`;
    if (!r.res.fullOut && !r.res.fullErr) body += '\n\n(no output)';
    if (r.res.fullCut) body += `\n(output cut at ${FULL_CAP} chars)`;
    parts.push(body);
  });
  return parts.join('');
}

// Full, untruncated log of every command in this turn.
function formatLog(results, stamp) {
  const lines = [
    `DeepSeek Desk command log`,
    `generated: ${new Date().toISOString()}`,
    `working dir: ${cwd}`,
    `commands: ${results.length}`,
    '',
  ];
  results.forEach((r, i) => {
    lines.push(`${'='.repeat(72)}`);
    lines.push(`[${i + 1}] ${labelOf(r.code, 200)}`);
    lines.push(`${'='.repeat(72)}`);
    if (r.blocked) {
      lines.push(`BLOCKED — ${r.blocked}. Not executed.`);
      lines.push('');
      return;
    }
    lines.push(`exit ${r.res.code} in ${r.res.ms}ms`);
    lines.push('--- command ---');
    lines.push(r.code);
    lines.push('--- output ---');
    lines.push(r.res.fullOut || '(no stdout)');
    if (r.res.fullErr) {
      lines.push('--- stderr ---');
      lines.push(r.res.fullErr);
    }
    if (r.res.fullCut) lines.push(`(log cut at ${FULL_CAP} chars)`);
    lines.push('');
  });
  return lines.join('\n');
}

const outDir = path.join(os.tmpdir(), 'deepseek-desk');

function writeLog(results) {
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(outDir, `output-${stamp}.txt`);
  const text = formatLog(results, stamp);
  fs.writeFileSync(file, text);
  return { file, bytes: Buffer.byteLength(text) };
}

async function maybeAgent() {
  if (!agentOn || busy || !state.ready || state.generating) return;
  const msgs = state.messages;
  const msg = [...msgs].reverse().find((m) => m.role === 'assistant' && (m.text || m.blocks.length));
  if (!msg || !msg.blocks.length) return;

  // Only an answer to the newest user turn is new work. DeepSeek's virtual list
  // unmounts and remounts old messages; without this an old reply's commands
  // run again as if the model had just written them.
  let lastUser = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user') {
      lastUser = i;
      break;
    }
  }
  if (msgs.lastIndexOf(msg) <= lastUser) return;
  if (baselined.has(hashOf(msg))) return;

  const sig = hashOf(msg);
  if (sig === lastSig) stableTicks++;
  else {
    lastSig = sig;
    stableTicks = 0;
    return;
  }
  // Wait for the reply to stop changing: two 1s ticks, no streaming, no stop icon.
  if (stableTicks < 2 || sig === handledHash) return;

  const blocks = msg.blocks.filter((b) => SHELL_LANGS.has(b.lang) && b.code);
  if (!blocks.length) return;

  handledHash = sig;
  baselined.add(sig);
  busy = true;
  try {
    const results = [];
    for (const block of blocks) {
      const key = `${sig}:${block.code}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const why = riskyReason(block.code);
      if (why) {
        announce({ kind: 'blocked', code: block.code, why });
        results.push({ code: block.code, blocked: why });
        continue;
      }
      announce({ kind: 'start', code: block.code });
      const res = await runShell(block.code);
      announce({ kind: 'end', code: block.code, result: res });
      results.push({ code: block.code, res });
    }
    if (!results.length) return;

    const inline = formatBatch(results);
    if (inline.length <= INLINE_LIMIT) {
      announce({ kind: 'deliver', count: results.length });
      await deliver(inline);
    } else {
      // Too big for a message: drop the full log in a temp file, attach it, and
      // delete the file once the message has actually landed.
      const { file, bytes } = writeLog(results);
      const kb = (bytes / 1024).toFixed(1);
      console.log('[batch] attach', file, bytes, 'bytes');
      announce({ kind: 'deliver', count: results.length, bytes });
      const codes = results.map((r, i) => `${i + 1}) ${r.res.code}`).join(', ');
      const summary =
        `All ${results.length} command${results.length === 1 ? '' : 's'} finished. ` +
        `Full output (${kb} KB, untruncated) is in the attached file.\n` +
        `Exit codes: ${codes}.`;
      try {
        await deliver(summary, file);
        fs.unlink(file, () => {});
        announce({ kind: 'file', bytes });
      } catch (e) {
        // Keep the file if it never made it, so nothing is silently lost.
        announce({ kind: 'error', message: `${e.message} (log kept at ${file})` });
        throw e;
      }
    }
  } catch (e) {
    announce({ kind: 'error', message: e.message });
  } finally {
    busy = false;
  }
}

// ------------------------------------------------------------------- poll ----
let lastPollOk = 0;
async function poll() {
  try {
    if (!cdp) {
      await ensureChrome();
      await attachPage();
    }
    const s = await evalIn(EXTRACT);
    const messages = mergeTranscript(s.messages || [], s.url);
    state = { ...s, messages };
    lastPollOk = Date.now();
    ui?.webContents.send('state', { ...state, connected: true });
    await maybeAgent();
  } catch (e) {
    cdp = null; // reconnect on next tick
    if (Date.now() - lastPollOk > 4000) {
      // Tell the UI, instead of leaving a stale "connected" badge on screen.
      ui?.webContents.send('state', {
        ...state,
        ready: false,
        generating: false,
        connected: false,
        error: e.message,
      });
    }
  }
}

// ------------------------------------------------------------------- ipc -----
ipcMain.handle('chat:send', async (_e, text) => {
  await sendToDeepSeek(text);
  return true;
});
ipcMain.handle('chat:new', async () => {
  // `seen` and `baselined` intentionally survive: an old reply reappearing in
  // the new chat's DOM must not be re-executed.
  lastSig = '';
  handledHash = '';
  stableTicks = 0;
  await cdp?.send('Page.navigate', { url: URL }).catch(() => {});
  return true;
});
ipcMain.handle('driver:show', async () => {
  try {
    await cdp?.send('Page.bringToFront');
  } catch {}
  const names = ['DeepSeek', 'chat.deepseek.com', 'Google Chrome'];
  for (const n of names) {
    execFile('wmctrl', ['-a', n], () => {});
  }
  return true;
});
ipcMain.handle('agent:set', (_e, on) => {
  agentOn = !!on;
  if (agentOn) {
    // Everything already on screen is history, not a request. Baseline it so
    // arm/ disarm/ virtual-list reshuffles can never replay old commands.
    for (const m of state.messages) if (m.role === 'assistant') baselined.add(hashOf(m));
    const msg = [...state.messages].reverse().find((m) => m.role === 'assistant');
    handledHash = msg ? hashOf(msg) : '';
    lastSig = handledHash;
    stableTicks = 0;
    announce({ kind: 'armed', cwd });
  }
  return agentOn;
});
ipcMain.handle('agent:run', async (_e, code) => {
  announce({ kind: 'start', code });
  const res = await runShell(code);
  announce({ kind: 'end', code, result: res });
  return formatResult(res);
});
ipcMain.handle('app:info', () => ({ cwd, home: process.env.HOME, chrome: CHROME, profile: PROFILE }));

// ------------------------------------------------------------------ boot ----
function createUI() {
  ui = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 820,
    minHeight: 560,
    backgroundColor: '#0d0f12',
    title: 'DeepSeek Desk',
    icon: path.join(__dirname, 'ui', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  ui.loadFile(path.join(__dirname, 'ui', 'index.html'));
  ui.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      ui.webContents.toggleDevTools();
    }
  });
  ui.on('closed', () => {
    ui = null;
    app.quit();
  });
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createUI();
  setInterval(poll, 800);
  poll();
});

app.on('window-all-closed', () => app.quit());
