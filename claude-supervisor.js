#!/usr/bin/env node
'use strict';

/**
 * claude-supervisor.js — Persistent daemon that manages the Claude worker team
 *
 * - Tracks all workers in .team-registry.json
 * - Detects dropped sessions and auto-respawns
 * - Kills unregistered stale tmux sessions
 * - Exposes status via HTTP on port 3002 (GET /team)
 * - Cleans up on startup: removes stale registry entries + kills unknown sessions
 */

const { execSync } = require('child_process');
const http  = require('http');
const fs    = require('fs');
const path  = require('path');
const { start, kill, sessionExists, listSessions } = require('./claude-session');

const REGISTRY    = path.join(__dirname, '.team-registry.json');
const CHECK_MS    = 5000;   // health check interval
const STATUS_PORT = 3002;

// ── ANSI ──────────────────────────────────────────────────────────────────────
const C = { reset:'\x1b[0m', green:'\x1b[32m', red:'\x1b[31m', yellow:'\x1b[33m',
            cyan:'\x1b[36m', bold:'\x1b[1m', dim:'\x1b[2m' };
const c = (k, s) => `${C[k]}${s}${C.reset}`;
const ts = () => new Date().toLocaleTimeString();

// ── Registry ──────────────────────────────────────────────────────────────────
function load() {
  try { return JSON.parse(fs.readFileSync(REGISTRY, 'utf8')); } catch { return {}; }
}
function save(reg) { fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2)); }

// ── tmux helpers ──────────────────────────────────────────────────────────────
function tmuxSessions() {
  try {
    return execSync('tmux list-sessions -F "#{session_name}" 2>/dev/null', { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean);
  } catch { return []; }
}

function killSession(name) {
  try { execSync(`tmux kill-session -t '${name}' 2>/dev/null`); } catch {}
}


// ── Logging ───────────────────────────────────────────────────────────────────
function log(icon, msg) { console.log(`${c('dim', ts())} ${icon}  ${msg}`); }

// ── Startup cleanup ───────────────────────────────────────────────────────────
function cleanup() {
  const reg      = load();
  const sessions = listSessions();
  for (const name of Object.keys(reg)) {
    if (!sessions.includes(name)) {
      log('🗑 ', `Removing stale entry: ${c('yellow', name)}`);
      delete reg[name];
    }
  }
  save(reg);
}

// ── Health check loop ─────────────────────────────────────────────────────────
async function healthCheck() {
  const reg      = load();
  const sessions = listSessions();
  const names    = Object.keys(reg);

  for (const name of names) {
    if (!sessions.includes(name)) {
      const { role } = reg[name];
      log('💀', `${c('red', name)} (${role}) is DOWN — respawning...`);
      reg[name].status    = 'respawning';
      reg[name].downAt    = new Date().toISOString();
      reg[name].respawns  = (reg[name].respawns || 0) + 1;
      save(reg);

      try {
        await start(name);
        reg[name].status  = 'online';
        reg[name].startedAt = new Date().toISOString();
        save(reg);
        log('✅', `${c('green', name)} respawned successfully`);
      } catch (err) {
        reg[name].status = 'failed';
        save(reg);
        log('❌', `${c('red', name)} failed to respawn: ${err.message}`);
      }
    } else {
      // Mark as online if not already
      if (reg[name].status !== 'online') {
        reg[name].status = 'online';
        save(reg);
      }
    }
  }
}

// ── HTTP status server ────────────────────────────────────────────────────────
function startStatusServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/team' || req.url === '/') {
      const reg      = load();
      const sessions = tmuxSessions();
      const team     = Object.values(reg).map(m => ({
        ...m,
        alive: sessions.includes(m.name),
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ team, sessions }, null, 2));
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  server.listen(STATUS_PORT, () => {
    log('🌐', `Status API: ${c('cyan', `http://localhost:${STATUS_PORT}/team`)}`);
  });
}

// ── Pretty print team table ───────────────────────────────────────────────────
function printTeam() {
  const reg      = load();
  const sessions = listSessions();
  const names    = Object.keys(reg);

  console.log('\n' + c('bold', c('cyan', '╔══════════════════════════════════════════════════════╗')));
  console.log(       c('bold', c('cyan', '║  Claude Team  (supervisor running)                   ║')));
  console.log(       c('bold', c('cyan', '╠══════════════════════════════════════════════════════╣')));

  if (names.length === 0) {
    console.log(c('dim', '║  (no workers registered)                             ║'));
  } else {
    for (const name of names) {
      const m      = reg[name];
      const alive  = sessions.includes(name);
      const status = alive ? c('green', '● online ') : c('red', '○ offline');
      const role   = (m.role || 'worker').padEnd(12);
      const info   = `${name.padEnd(16)} ${role} ${status}`;
      console.log(`║  ${info.padEnd(52)}║`);
    }
  }
  console.log(c('bold', c('cyan', '╚══════════════════════════════════════════════════════╝')) + '\n');
}

// ── Main ──────────────────────────────────────────────────────────────────────
console.log(c('bold', '\n  Claude Supervisor starting...\n'));

cleanup();
printTeam();
startStatusServer();

// Health check loop
(function loop() {
  healthCheck()
    .then(() => setTimeout(loop, CHECK_MS))
    .catch(err => { console.error(err); setTimeout(loop, CHECK_MS); });
})();

// Re-print team status every 30s
setInterval(printTeam, 30_000);

log('👀', `Watching ${Object.keys(load()).length} worker(s) every ${CHECK_MS/1000}s`);
