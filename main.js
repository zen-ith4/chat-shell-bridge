const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const MAX_OUT = 4000;
const FULL_CAP = 200000;
// How long to keep pressing send while DeepSeek is still uploading an attachment.
const UPLOAD_WAIT_RAW = Number(process.env.DS_UPLOAD_WAIT || 180000);
const UPLOAD_WAIT =
  Number.isFinite(UPLOAD_WAIT_RAW) && UPLOAD_WAIT_RAW > 0 ? UPLOAD_WAIT_RAW : 180000;
const UPLOAD_RETRY = 2000;
const TIMEOUT = 120000;
// Only blocks the model explicitly labels as a shell. Unlabelled blocks are often
// sample output or a config file, and `console` blocks mix "$ " prompts with
// output; running either as bash is never what was meant.
const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh']);

// The agent runs whatever bash the model writes. This denylist is a speed bump,
// NOT a security boundary: the model reads files and web pages, so text planted
// there can phrase a command past any pattern. It catches the obvious foot-guns
// (a model in a "disk is full" chat writes sudo); real isolation needs a sandbox.
const HOME_RE = String.raw`(~|\$\{?HOME\}?)`;
const RISKY = [
  { re: /(^|[\s;&|(`])(sudo|doas|pkexec|run0)\b/, why: 'needs root privileges' },
  { re: /(^|[\s;&|(`])su(\s|$)/, why: 'needs a login shell' },
  { re: /(^|[\s;&|(`])mkfs(\.\w+)?\b/, why: 'formats a filesystem' },
  { re: /\bdd\b[^|;&\n]*\bof=\/dev\//, why: 'writes raw data to a device' },
  { re: /\b(fdisk|parted|sgdisk|wipefs|blkdiscard)\b/, why: 'changes partitions' },
  { re: /(^|\s)(>|>>)\s*\/etc\//, why: 'overwrites a file in /etc' },
  { re: /\btee\s+(-a\s+)?\/etc\//, why: 'overwrites a file in /etc' },
  { re: /\b(sed|perl)\s+-i[^|;&\n]*\/etc\//, why: 'edits a file in /etc' },
  { re: /\b(cp|mv|install|ln)\b[^|;&\n]*\s\/etc\//, why: 'changes a file in /etc' },
  // rm of / , /* , ~ , ~/ , ~/* , $HOME, "${HOME}/*" ... with any flags, quoted or not
  {
    re: new RegExp(String.raw`\brm\s+(\S+\s+)*["']?(\/|${HOME_RE})["']?\/?\*?["']?(\s|$|[;&|)])`),
    why: 'deletes a root or home path',
  },
  {
    re: new RegExp(String.raw`\bfind\s+["']?(\/|${HOME_RE})["']?\/?["']?(\s[^|;&\n]*)?\s(-delete|-exec\s+rm)\b`),
    why: 'deletes everything under a root or home path',
  },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/, why: 'powers off or reboots' },
  { re: /\bchmod\s+(-R\s+)?[0-7]{3,4}\s+\/(\s|$)/, why: 'changes root permissions' },
  { re: /\bchown\s+(-R\s+)?\S+\s+\/(\s|$)/, why: 'changes root ownership' },
  { re: /:\s*\(\s*\)\s*\{.*\}\s*;\s*:/, why: 'fork bomb' },
  {
    re: /\b(curl|wget)\b[^\n;&]*\|\s*(sudo\s+)?((ba|z|da|k)?sh|python[0-9.]*|perl|ruby|node|php)\b/,
    why: 'pipes a download into an interpreter',
  },
  {
    re: /(^|[\s;&|(])(source|\.|(ba|z|da)?sh|python[0-9.]*)\s+<\(\s*(curl|wget)\b/,
    why: 'runs a download through process substitution',
  },
  {
    re: /\bbase64\s+(-d|--decode)\b[^\n;&]*\|\s*((ba|z|da)?sh|python[0-9.]*|perl)\b/,
    why: 'runs hidden (encoded) code',
  },
  { re: /\beval\b[^\n]*\b(base64|xxd|openssl)\b/, why: 'evals hidden (encoded) code' },
];

// Undo the cheapest disguises before matching: "\sudo", "/usr/bin/sudo" or a
// line continuation would otherwise walk straight past the patterns above.
function normalizeCmd(cmd) {
  return String(cmd)
    .replace(/\\\n/g, ' ')
    .replace(/\\(?=[A-Za-z])/g, '')
    .replace(/(^|[;&|(`\n])(\s*)["']?\/(?:[\w.+-]+\/)+([\w.+-]+)["']?(?=\s|$)/g, '$1$2$3');
}

function riskyReason(cmd) {
  const norm = normalizeCmd(cmd);
  const hit = RISKY.find((r) => r.re.test(cmd) || r.re.test(norm));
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
// The raw, in-order window DeepSeek currently has mounted. The agent reads this,
// never the merged transcript: a remounted old reply can end up anywhere in the
// transcript, but it can't fake being the newest message on screen.
let rawMessages = [];
// A reply may only run if a new turn was seen to start after the agent was
// armed: we delivered a message, or DeepSeek's stop button appeared. An old
// reply being remounted by the virtual list does neither.
let pendingTurn = false;
let turnPrevId = '';
let lastSig = '';
let stableTicks = 0;
const cwd = process.env.HOME || '/home';

app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Is DeepSeek streaming? The stop square is the reliable signal. The loose
// fallback (send button active while the composer is empty) also fires when a
// file is attached and nothing is typed yet, so delivery uses the strict form.
const generatingExpr = (strict) => `(() => {
  const btn = document.querySelector('.ds-button.ds-button--primary.ds-button--circle');
  if (!btn) return false;
  const icon = btn.querySelector('svg path');
  const d = icon ? icon.getAttribute('d') || '' : '';
  if (d.startsWith('M2 4.88')) return true;${strict ? '\n  return false;' : ''}
  const ta = document.querySelector('textarea[placeholder="Message DeepSeek"]');
  const active = !String(btn.className).includes('ds-button--disabled');
  const typed = !!(ta && ta.value.trim());
  return active && !typed;
})()`;
const GENERATING = generatingExpr(false);
const GENERATING_STRICT = generatingExpr(true);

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
    generating: ${GENERATING},
    // Is DeepSeek's message list scrolled to the end? If not, the last mounted
    // message is an old one and must never be taken for the newest reply.
    atBottom: (() => {
      const first = document.querySelector('.ds-message');
      let el = first && first.parentElement;
      while (el && !(el.scrollHeight > el.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))) {
        el = el.parentElement;
      }
      if (!el) return true;
      return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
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
  const child = spawn(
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
  chromeChild = child;
  // Without these, a missing binary is an unhandled 'error' that crashes the
  // main process, and a Chrome the user closed is never relaunched because
  // chromeChild stays set forever.
  child.on('error', (e) => {
    console.error('[chrome] failed to start:', e.message);
    if (chromeChild === child) chromeChild = null;
  });
  child.on('exit', () => {
    if (chromeChild === child) chromeChild = null;
  });
  child.unref();
}

async function ensureChrome() {
  if (await cdpUp()) return;
  launchChrome();
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await cdpUp()) return;
    if (!chromeChild) throw new Error(`Chrome (${CHROME}) exited before opening its debug port`);
  }
  throw new Error('Chrome did not open its debug port');
}

// Errors that mean the socket itself is gone (closed, or a call never answered).
// Only these make poll() drop the connection; a failed evaluate does not.
function cdpDead(message) {
  const e = new Error(message);
  e.cdpDead = true;
  return e;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    let opened = false;
    const pending = new Map();
    // Every call gets a timeout, and a closed socket rejects everything still
    // waiting. Before, a Chrome that went away left these promises pending
    // forever, so deliver()/waitIdle() hung and `busy` never cleared.
    const failAll = (why) => {
      for (const { rej, timer } of pending.values()) {
        clearTimeout(timer);
        rej(cdpDead(why));
      }
      pending.clear();
    };
    const api = {
      closed: false,
      send(method, params = {}, timeoutMs = 20000) {
        if (api.closed) return Promise.reject(cdpDead('CDP socket closed'));
        return new Promise((res, rej) => {
          const mid = ++id;
          const timer = setTimeout(() => {
            pending.delete(mid);
            rej(cdpDead(`CDP ${method} timed out`));
          }, timeoutMs);
          pending.set(mid, { res, rej, timer });
          try {
            ws.send(JSON.stringify({ id: mid, method, params }));
          } catch (e) {
            clearTimeout(timer);
            pending.delete(mid);
            rej(cdpDead(String(e)));
          }
        });
      },
      close() {
        api.closed = true;
        failAll('CDP socket closed');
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
        const { res, rej, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    });
    ws.addEventListener('open', () => {
      opened = true;
      resolve(api);
    });
    ws.addEventListener('close', () => {
      api.closed = true;
      failAll('CDP socket closed');
      if (!opened) reject(cdpDead('CDP socket closed'));
    });
    ws.addEventListener('error', () => {
      if (!opened) reject(cdpDead('CDP socket error'));
    });
  });
}

async function attachPage() {
  const list = await (await fetch(`${CDP}/json/list`)).json();
  let page = list.find((p) => p.type === 'page' && (p.url || '').includes('chat.deepseek.com'));
  if (!page) {
    const r = await fetch(`${CDP}/json/new?${encodeURIComponent(URL)}`, { method: 'PUT' });
    page = await r.json();
  }
  if (cdp) cdp.close(); // never leave the previous socket open behind us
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
  const want = JSON.stringify(text.trim().slice(0, 80));
  return evalIn(`(() => {
    const nodes = [...document.querySelectorAll('.fbb737a4')].slice(-3);
    return nodes.some((n) => (n.innerText || '').includes(${want}));
  })()`);
}

async function countUsers() {
  return evalIn(`document.querySelectorAll('.fbb737a4').length`).catch(() => -1);
}

async function waitIdle(maxMs = 120000, strict = false) {
  const expr = strict ? GENERATING_STRICT : GENERATING;
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (!(await evalIn(expr).catch(() => false))) return true;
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
// One delivery at a time. The agent and the composer share DeepSeek's textarea;
// two interleaved FILL/ENTER sequences garbled or dropped both messages.
let sendChain = Promise.resolve();
function deliver(text, file = null) {
  const run = sendChain.then(() => deliverNow(text, file));
  sendChain = run.catch(() => {});
  return run;
}

async function deliverNow(text, file = null) {
  let backoff = 0;
  const name = file ? path.basename(file) : '';
  console.log('[deliver]', { file: name || null, chars: text.length });
  for (let attempt = 1; attempt <= 4; attempt++) {
    const gap = MIN_GAP - (Date.now() - lastSendAt);
    if (gap > 0) await sleep(gap);

    // Posting while the previous reply is still streaming makes DeepSeek drop
    // or duplicate turns. Wait for it to finish first.
    // Strict when a file is involved: on a retry the chip is still in the
    // composer, which the loose check reads as "streaming" for the full 2 min.
    if (!(await waitIdle(120000, !!file))) throw new Error('DeepSeek stayed busy for 2 minutes');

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
    const prev = lastAssistant(rawMessages);
    const prevId = prev ? hashOf(prev) : '';
    const ok = await evalIn(FILL(text));
    if (!ok) throw new Error('Not signed in to DeepSeek');
    await sleep(120);

    // Press send until DeepSeek takes it. While an attachment is still
    // uploading, Enter is ignored and the text just sits in the composer; that
    // used to count as a failed attempt (and after 4 of them, a lost batch).
    // Now: wait 2 s and press again, for as long as the upload can take.
    const t0 = Date.now();
    let submitted = false;
    for (let tries = 1; ; tries++) {
      await evalIn(ENTER);
      await sleep(500);
      if (!(await textareaEmpty())) {
        // Enter was swallowed (e.g. focus on a button): click the real send control.
        await evalIn(`(() => {
          const btn = document.querySelector('.ds-button.ds-button--primary.ds-button--circle');
          if (btn && !String(btn.className).includes('ds-button--disabled')) { btn.click(); return true; }
          return false;
        })()`);
        await sleep(400);
      }
      if (await textareaEmpty()) {
        submitted = true;
        break;
      }
      const waited = Date.now() - t0;
      if (!file || waited >= UPLOAD_WAIT) break;
      if (tries === 1 || tries % 5 === 0) {
        announce({
          kind: 'wait',
          message: `File still uploading — retrying send every ${UPLOAD_RETRY / 1000}s (${Math.round(waited / 1000)}s so far)`,
        });
      }
      await sleep(UPLOAD_RETRY);
    }

    // Accepted = our text shows up, or the transcript gained a user bubble.
    // Once the composer emptied, DeepSeek has the message: wait much longer for
    // it to show instead of posting it a second time.
    let landed = false;
    const checks = submitted ? 75 : 10;
    for (let i = 0; i < checks; i++) {
      if ((await echoed(text)) || (before >= 0 && (await countUsers()) > before)) {
        landed = true;
        break;
      }
      await sleep(800);
    }
    if (landed) {
      lastSendAt = Date.now();
      // Whatever DeepSeek writes next is the answer to this message.
      armTurn(prevId);
      return true;
    }

    const note = await noticeText();
    // Only DeepSeek's own notice counts. Our message is command output, and
    // "try again later" / "rate limit" in a log used to trigger a 2-minute backoff.
    const limited = LIMIT_RE.test(note);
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
    // Decode as a stream. chunk.toString() per chunk turned multi-byte UTF-8
    // characters (Persian, emoji, box drawing) split across two chunks into U+FFFD.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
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
    child.stdout.on('data', (t) => {
      out = cap(out + t);
      fullOut = keep(fullOut + t);
    });
    child.stderr.on('data', (t) => {
      err = cap(err + t);
      fullErr = keep(fullErr + t);
    });

    let done = false;
    let timedOut = false;
    let grace = null;
    const finish = (code, signal, spawnErr = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      // Background jobs may still hold the pipes: stop collecting, but keep
      // draining so their writes don't fail with EPIPE.
      for (const s of [child.stdout, child.stderr]) {
        s.removeAllListeners('data');
        s.resume();
      }
      if (spawnErr) {
        err = fullErr = String(spawnErr);
      }
      resolve({
        code: spawnErr ? 'spawn error' : timedOut ? 'timeout' : code ?? `signal ${signal}`,
        out,
        err,
        truncated,
        fullOut,
        fullErr,
        fullCut,
        timedOut,
        ms: Date.now() - started,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, TIMEOUT);
    // 'close' waits for every holder of the pipes. A backgrounded server
    // (`cmd &`) made every such command take the full 120 s, and a daemon that
    // left the process group (setsid) kept them open forever, so the agent
    // stayed busy for good. Once bash itself exits, give output a moment to
    // drain and move on.
    child.on('exit', (code, signal) => {
      grace = setTimeout(() => finish(code, signal), 1500);
    });
    child.on('close', (code, signal) => finish(code, signal));
    child.on('error', (e) => finish(null, null, e));
  });
}

// A fence longer than any backtick run inside the text, so output that itself
// contains ``` can't close the block early and spill into the message.
function fence(text) {
  const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

function fenced(label, text) {
  const f = fence(text);
  return `\n\n${label}:\n${f}\n${text}\n${f}`;
}

function formatResult(r) {
  let body = `Command finished in ${r.ms}ms with exit code ${r.code}.`;
  if (r.timedOut) body += `\n(Killed after the ${TIMEOUT / 1000}s timeout.)`;
  if (r.truncated) body += `\n(Output truncated to ${MAX_OUT} chars.)`;
  if (r.out) body += fenced('stdout', r.out);
  if (r.err) body += fenced('stderr', r.err);
  if (!r.out && !r.err) body += '\n\n(no stdout/stderr — the command produced no output)';
  return body;
}

// Identity of a message: role, visible text and code. Thinking is left out on
// purpose: its innerText changes when the block is collapsed or re-rendered, and
// a changed hash made the same reply look new, so its commands ran again.
const hashOf = (m) =>
  crypto
    .createHash('sha1')
    .update(m.role + '|' + m.text + '|' + JSON.stringify(m.blocks))
    .digest('hex');

function lastAssistant(list) {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].role === 'assistant') return list[i];
  return null;
}

// A new turn has started; prevId is the reply that was newest before it, which
// therefore can't be the answer.
function armTurn(prevId) {
  pendingTurn = true;
  turnPrevId = prevId;
  lastSig = '';
  stableTicks = 0;
}
const announce = (e) => ui?.webContents.send('activity', e);

// DeepSeek unmounts messages that scroll out of view, so the raw DOM list is a
// moving window, not a transcript. Keep an append-only copy: merge what is
// visible into it, and update the last assistant bubble in place while it streams.
let transcript = [];
let chatKey = '';

const codeOf = (m) => (m.blocks || []).map((b) => b.code).join('\n');
const prefixRel = (x, y) => x.startsWith(y) || y.startsWith(x);

// Is m an earlier/later frame of the same streaming assistant bubble as last?
// Text and code must both be compatible, and they must actually overlap: two
// code-only replies have empty text, and '' is a prefix of everything, which
// used to make any two of them "the same bubble" and overwrite one another.
function sameBubble(last, m) {
  if (!last || last.role !== 'assistant' || m.role !== 'assistant') return false;
  const a = last.text || '';
  const b = m.text || '';
  const ca = codeOf(last);
  const cb = codeOf(m);
  if (!prefixRel(a, b) || !prefixRel(ca, cb)) return false;
  const justStarted = (!a && !ca) || (!b && !cb);
  return justStarted || (a && b) || (ca && cb);
}

function mergeTranscript(incoming, url) {
  const key = (String(url || '').match(/\/a\/chat\/s\/([0-9a-f-]+)/) || [])[1] || 'new';
  // A freshly created conversation moves from / to /a/chat/s/<id>: same thread.
  const created = chatKey === 'new' && key !== 'new';
  if (key !== chatKey && !created) {
    transcript = [];
  }
  chatKey = key;

  // Messages DeepSeek remounts *above* the first one we already know (the user
  // scrolled up) belong before it, not at the end of the thread.
  const ids = transcript.map(hashOf);
  const firstKnown = incoming.findIndex((m) => ids.includes(hashOf(m)));
  let start = 0;
  if (firstKnown > 0) {
    const at = ids.indexOf(hashOf(incoming[firstKnown]));
    const older = incoming.slice(0, firstKnown).filter((m) => !ids.includes(hashOf(m)));
    transcript.splice(at, 0, ...older);
    start = firstKnown;
  }

  const seenIds = new Set(transcript.map(hashOf));
  for (const m of incoming.slice(start)) {
    const id = hashOf(m);
    if (seenIds.has(id)) continue;
    const last = transcript[transcript.length - 1];
    if (sameBubble(last, m)) {
      // Keep the longer frame; a shorter one is an earlier state of the stream.
      if (m.text.length + codeOf(m).length >= last.text.length + codeOf(last).length) {
        transcript[transcript.length - 1] = m;
      }
      seenIds.add(id);
      continue;
    }
    transcript.push(m);
    seenIds.add(id);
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

function summaryLine(results) {
  const blocked = results.filter((r) => r.blocked).length;
  const ran = results.length - blocked;
  return blocked
    ? `${ran} command${ran === 1 ? '' : 's'} finished, ${blocked} blocked.`
    : `All ${results.length} command${results.length === 1 ? '' : 's'} finished.`;
}

// The chat message that goes with the file: one line per command, each label
// cut short, and the whole thing capped, so a huge command can't bloat it.
function summaryMessage(results, name, kb) {
  const lines = [
    `${summaryLine(results)} Full output is in the attached file ${name} (${kb} KB).`,
    '',
  ];
  const MAX_LINES = 20;
  results.slice(0, MAX_LINES).forEach((r, i) => {
    const status = r.blocked ? 'BLOCKED' : r.res.timedOut ? 'timeout' : `exit ${r.res.code}`;
    lines.push(`${i + 1}. [${status}] ${labelOf(r.code, 60).replace(/`/g, "'")}`);
  });
  if (results.length > MAX_LINES) lines.push(`… and ${results.length - MAX_LINES} more (see the file).`);
  return lines.join('\n');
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
  const file = path.join(outDir, `command-output-${stamp}.txt`);
  const text = formatLog(results, stamp);
  fs.writeFileSync(file, text);
  return { file, bytes: Buffer.byteLength(text) };
}

async function maybeAgent() {
  if (!agentOn || busy || !pendingTurn || !state.ready || state.generating) return;
  // Scrolled up in DeepSeek: the last mounted message is an old one.
  if (state.atBottom === false) return;

  // Only the newest message actually on screen, in DeepSeek's own order, can be
  // the reply to the turn we are waiting for.
  const msg = rawMessages[rawMessages.length - 1];
  if (!msg || msg.role !== 'assistant') return;
  const sig = hashOf(msg);
  if (sig === turnPrevId) return; // still the reply from before this turn

  if (sig === lastSig) stableTicks++;
  else {
    lastSig = sig;
    stableTicks = 0;
    return;
  }
  // Wait for the reply to stop changing: three ticks (~2.4 s), no stop icon.
  if (stableTicks < 3) return;

  // This turn is answered, whatever it contains. Nothing in it can run twice.
  pendingTurn = false;
  const blocks = msg.blocks.filter((b) => SHELL_LANGS.has(b.lang) && b.code);
  if (!blocks.length) return;

  busy = true;
  const results = [];
  try {
    // Every block runs, including a command the model repeats in one reply
    // (e.g. the same test before and after an edit).
    for (const block of blocks) {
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

    // Output always goes as an attached .txt file, never pasted into the chat:
    // big outputs flooded the composer and got truncated or rejected. The
    // message itself is just a short index of what ran.
    const { file, bytes } = writeLog(results);
    const kb = (bytes / 1024).toFixed(1);
    console.log('[batch] attach', file, bytes, 'bytes');
    announce({ kind: 'deliver', count: results.length, bytes });
    const summary = summaryMessage(results, path.basename(file), kb);
    try {
      await deliver(summary, file);
      fs.unlink(file, () => {});
      announce({ kind: 'file', bytes });
    } catch (e) {
      // Keep the file if it never made it, so nothing is silently lost.
      e.message = `${e.message} (log kept at ${file})`;
      throw e;
    }
  } catch (e) {
    let message = e.message;
    if (results.length && !/log kept at/.test(message)) {
      try {
        message += ` (log kept at ${writeLog(results).file})`;
      } catch {}
    }
    announce({ kind: 'error', message });
  } finally {
    busy = false;
  }
}

// ------------------------------------------------------------------- poll ----
let lastPollOk = 0;
async function poll() {
  try {
    if (!cdp || cdp.closed) {
      await ensureChrome();
      await attachPage();
    }
    const s = await evalIn(EXTRACT);
    const raw = s.messages || [];
    const prevChat = chatKey;
    const messages = mergeTranscript(raw, s.url);
    // Switched to another conversation: whatever we were waiting for is moot.
    if (chatKey !== prevChat && prevChat !== 'new') pendingTurn = false;
    // A reply that starts streaming is a new turn, even one typed in Chrome.
    if (s.generating && !state.generating && !pendingTurn) {
      const prev = lastAssistant(rawMessages);
      armTurn(prev ? hashOf(prev) : '');
    }
    rawMessages = raw;
    state = { ...s, messages };
    lastPollOk = Date.now();
    ui?.webContents.send('state', { ...state, connected: true });
    // Not awaited: commands take minutes and the UI must keep updating meanwhile.
    maybeAgent().catch((e) => announce({ kind: 'error', message: e.message }));
  } catch (e) {
    // Only drop the socket if it is really gone. A page navigation makes one
    // evaluate fail ("context destroyed"); tearing down the connection for that
    // leaked a socket per hiccup and broke a delivery in flight.
    if (!cdp || cdp.closed || e.cdpDead) {
      cdp?.close();
      cdp = null;
    }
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

// Sequential instead of setInterval: an async poll that outlived 800 ms
// overlapped the next one, which could open a second CDP socket and tab.
async function pollLoop() {
  for (;;) {
    const t0 = Date.now();
    await poll();
    await sleep(Math.max(0, 800 - (Date.now() - t0)));
  }
}

// ------------------------------------------------------------------- ipc -----
ipcMain.handle('chat:send', async (_e, text) => {
  await sendToDeepSeek(text);
  return true;
});
ipcMain.handle('chat:new', async () => {
  pendingTurn = false;
  lastSig = '';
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
    // Everything already on screen, including a reply still streaming, is
    // history. Only a turn that starts after this point is new work.
    pendingTurn = false;
    lastSig = '';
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
  pollLoop();
});

app.on('window-all-closed', () => app.quit());
