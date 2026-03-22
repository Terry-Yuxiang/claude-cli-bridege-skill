#!/usr/bin/env node
'use strict';

/**
 * claude-session.js
 *
 * Each worker runs in its own tmux session, opened as a tab in iTerm2
 * (falls back to a new Terminal window if iTerm2 is not available).
 *
 * Exports: start(name), send(name, msg, timeoutMs), kill(name), sessionExists(name)
 */

const { execSync } = require('child_process');
const path = require('path');
const fs   = require('fs');
const os   = require('os');

const WORKDIR   = path.resolve(__dirname);
const TAB_IDS_FILE = path.join(__dirname, '.tab-ids.json');

// ── Tab ID registry (persists iTerm2 session unique IDs) ─────────────────────

function loadTabIds() {
  try { return JSON.parse(fs.readFileSync(TAB_IDS_FILE, 'utf8')); }
  catch { return {}; }
}

function saveTabId(name, tabId) {
  const ids = loadTabIds();
  ids[name] = tabId;
  fs.writeFileSync(TAB_IDS_FILE, JSON.stringify(ids, null, 2));
}

function removeTabId(name) {
  const ids = loadTabIds();
  delete ids[name];
  fs.writeFileSync(TAB_IDS_FILE, JSON.stringify(ids, null, 2));
}

// ── tmux helpers ──────────────────────────────────────────────────────────────

function tmux(args) {
  return execSync(`tmux ${args}`, { encoding: 'utf8' }).trim();
}

function q(s) { return `'${s.replace(/'/g, "'\\''")}'`; }

function sessionExists(name) {
  try { tmux(`has-session -t ${q(name)}`); return true; } catch { return false; }
}

function listSessions() {
  try {
    return tmux('list-sessions -F "#{session_name}" 2>/dev/null')
      .split('\n').filter(Boolean);
  } catch { return []; }
}

function capture(name, lines = 300) {
  try { return tmux(`capture-pane -t ${q(name)} -p -S -${lines}`); }
  catch { return ''; }
}

// ── iTerm2 / Terminal opener ──────────────────────────────────────────────────

function hasIterm2() {
  try {
    execSync('osascript -e \'id of application "iTerm2"\'', { stdio: 'pipe' });
    return true;
  } catch { return false; }
}

function closeTabById(tabId, force = false) {
  if (!tabId) return;
  try {
    const script = path.join(os.tmpdir(), `close-tab-${tabId}.applescript`);
    // force=true: close tab directly (tmux still running, e.g. during re-attach)
    // force=false: send exit to shell (tmux already killed)
    fs.writeFileSync(script, force ? `
tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        try
          if unique id of s is "${tabId}" then
            close t
          end if
        end try
      end repeat
    end repeat
  end repeat
end tell
` : `
tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        try
          if unique id of s is "${tabId}" then
            tell s to write text "exit"
          end if
        end try
      end repeat
    end repeat
  end repeat
end tell
`);
    execSync(`osascript ${script}`, { stdio: 'pipe' });
    fs.unlinkSync(script);
  } catch {}
}

function openTab(name) {
  // Force-close existing tab for this worker if any (tmux may still be running)
  const existingId = loadTabIds()[name];
  if (existingId) closeTabById(existingId, true);

  const cmd = `tmux attach -t ${name}`;

  if (hasIterm2()) {
    const script = path.join(os.tmpdir(), `iterm-${name}.applescript`);
    fs.writeFileSync(script, `
tell application "iTerm2"
  activate
  if (count of windows) = 0 then
    create window with default profile
    tell current session of current window
      write text "${cmd}"
    end tell
    return unique id of current session of current window
  else
    tell current window
      create tab with default profile
      tell current session of current tab
        write text "${cmd}"
      end tell
      return unique id of current session of current tab
    end tell
  end if
end tell
`);
    try {
      const tabId = execSync(`osascript ${script}`, { encoding: 'utf8' }).trim();
      fs.unlinkSync(script);
      if (tabId) saveTabId(name, tabId);
      return tabId;
    } catch { try { fs.unlinkSync(script); } catch {} }
  }

  // Fallback: macOS Terminal (new window)
  execSync(`osascript -e 'tell application "Terminal" to activate' -e 'tell application "Terminal" to do script "${cmd}"'`);
  return null;
}

// ── Idle / ANSI helpers ───────────────────────────────────────────────────────

function isIdle(paneText) {
  const tail = paneText.split('\n').slice(-8).join('\n');
  return /[│|]\s*[>❯]/.test(tail) || /^\s*[>❯]\s*$/m.test(tail);
}

function stripAnsi(s) {
  return s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b[()][AB012]/g, '')
    .replace(/\x1b[=>]/g, '')
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── start(name) ───────────────────────────────────────────────────────────────

async function start(name) {
  if (sessionExists(name)) {
    console.log(`[session] "${name}" already running`);
    return;
  }

  // Create detached tmux session and launch claude
  tmux(`new-session -d -s ${q(name)} -x 220 -y 50`);
  tmux(`send-keys -t ${q(name)} "cd ${q(WORKDIR)} && claude --dangerously-skip-permissions" Enter`);

  // Open as a new iTerm2 tab (or Terminal window)
  openTab(name);

  // Wait for Claude to be ready, auto-confirm bypass-permissions dialog
  console.log(`[session] waiting for "${name}"...`);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const pane = capture(name);
    if (pane.includes('Yes, I accept') && pane.includes('No, exit')) {
      await sleep(300);
      tmux(`send-keys -t ${q(name)} "2" Enter`);
      await sleep(1000);
      continue;
    }
    if (isIdle(pane)) { console.log(`[session] "${name}" ready`); return; }
    await sleep(600);
  }
  console.log(`[session] warning: "${name}" may not be fully ready`);
}

// ── send(name, message) ───────────────────────────────────────────────────────

async function send(name, message, timeoutMs = 120_000) {
  const log = path.join(os.tmpdir(), `claude-session-${name}.log`);
  fs.writeFileSync(log, '');

  tmux(`pipe-pane -t ${q(name)} -O "cat >> ${log}"`);
  tmux(`send-keys -t ${q(name)} ${q(message)} Enter`);

  // Wait for output to start
  const startDeadline = Date.now() + 10_000;
  while (Date.now() < startDeadline) {
    await sleep(400);
    if (fs.statSync(log).size > message.length + 5) break;
  }

  // Wait for Claude to finish (stable + idle prompt)
  const deadline = Date.now() + timeoutMs;
  let prev = '', stableTicks = 0;
  while (Date.now() < deadline) {
    const pane = capture(name, 50);
    // Auto-dismiss LSP plugin recommendation dialogs
    if (/Would you like to install this LSP/i.test(pane) ||
        /WouldyouliketoinstallthisLSP/i.test(pane)) {
      await sleep(300);
      tmux(`send-keys -t ${q(name)} "2" Enter`);
      await sleep(500);
      continue;
    }
    if (pane === prev) {
      stableTicks++;
      if (stableTicks >= 5 && isIdle(pane)) break;
    } else { stableTicks = 0; prev = pane; }
    await sleep(500);
  }

  tmux(`pipe-pane -t ${q(name)}`);
  const raw = fs.readFileSync(log, 'utf8');
  try { fs.unlinkSync(log); } catch {}
  return extractReply(raw, message);
}

function extractReply(raw, sentMessage) {
  const clean    = stripAnsi(raw);
  const echoIdx  = clean.indexOf(sentMessage.slice(0, 30));
  const afterEcho = clean.slice(echoIdx >= 0 ? echoIdx + sentMessage.length : 0);
  const bulletIdx = afterEcho.indexOf('⏺');
  const promptIdx = afterEcho.lastIndexOf('❯');
  const replyRaw  = bulletIdx >= 0
    ? afterEcho.slice(bulletIdx + 1, promptIdx > bulletIdx ? promptIdx : afterEcho.length)
    : afterEcho;
  return replyRaw
    .split('\n')
    .map(l => {
      // Strip \r overwrite noise: actual content is before first \r
      const cr = l.indexOf('\r');
      if (cr >= 0) l = l.slice(0, cr);
      return l
        .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✢·✳✶✻✽⏺⏵⎿]/g, '')
        .replace(/\s+\S+….*$/u, '')            // strip trailing "Wrangling… ..." status
        .replace(/\s+esc\s*to\s*interrupt.*$/i, '')
        .trim();
    })
    .filter(l => l
      && !/^[\s╭╰│╮╯─┤├❯]+$/.test(l)
      && !/^\?.*shortc/.test(l)
      && !/^esc\s*to/i.test(l)
      && !/bypasspermission/i.test(l)
      && !/shift\+tab/i.test(l)
      && !/^Tip:/i.test(l)
      && !/Hypersp|Hashing|Thinking\.\.\./i.test(l)
      && !/^\S+…$/.test(l))
    .join('\n').trim();
}

// ── kill(name) ────────────────────────────────────────────────────────────────

async function kill(name) {
  if (sessionExists(name)) {
    tmux(`kill-session -t ${q(name)}`);
    console.log(`[session] "${name}" closed`);
  }
  // Wait until tmux session is fully gone before sending shell exit
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    await sleep(200);
    if (!sessionExists(name)) break;
  }
  await sleep(300); // give the shell a moment to appear at the prompt
  // Close the matching iTerm2 tab by stored session unique ID
  const ids = loadTabIds();
  const tabId = ids[name];
  if (tabId) {
    closeTabById(tabId);
    removeTabId(name);
  }
}

// ── CLI mode ──────────────────────────────────────────────────────────────────

if (require.main === module) {
  const [,, name, message] = process.argv;
  if (!name) { console.log('Usage: node claude-session.js <name> ["message"]'); process.exit(1); }
  (async () => {
    await start(name);
    if (message) {
      const reply = await send(name, message);
      console.log('─── Reply ───────────────────────────────');
      console.log(reply);
      console.log('─────────────────────────────────────────');
    }
  })().catch(console.error);
}

module.exports = { start, send, kill, openTab, sessionExists, listSessions };
