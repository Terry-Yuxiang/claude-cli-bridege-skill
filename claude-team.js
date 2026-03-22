#!/usr/bin/env node
'use strict';

/**
 * claude-team.js — Manage a team of Claude Code workers in tmux sessions
 *
 * Commands:
 *   node claude-team.js spawn <name> [role]     Open new terminal + start claude
 *   node claude-team.js list                    Show all running claude workers
 *   node claude-team.js send <name> "<task>"    Send task to one worker
 *   node claude-team.js kill <name>             Close a worker
 *   node claude-team.js killall                 Close all workers
 */

const fs   = require('fs');
const path = require('path');
const { start, send, kill, openTab, sessionExists, listSessions } = require('./claude-session');

const REGISTRY = path.join(__dirname, '.team-registry.json');

// ── Registry (persists across calls) ─────────────────────────────────────────

function loadRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY, 'utf8')); }
  catch { return {}; }
}

function saveRegistry(reg) {
  fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2));
}

function addMember(name, role) {
  const reg = loadRegistry();
  reg[name] = { name, role: role || 'worker', startedAt: new Date().toISOString() };
  saveRegistry(reg);
}

function removeMember(name) {
  const reg = loadRegistry();
  delete reg[name];
  saveRegistry(reg);
}

// ── Commands ──────────────────────────────────────────────────────────────────

async function cmdSpawn(name, role) {
  if (!name) { console.error('Usage: spawn <name> [role]'); process.exit(1); }
  if (sessionExists(name)) {
    console.log(`⚠  Session "${name}" already running`);
    return;
  }
  console.log(`🚀 Spawning worker "${name}" (${role || 'worker'})...`);
  await start(name);
  addMember(name, role);
  console.log(`✓  Worker "${name}" is online and ready`);
}

function cmdList() {
  const reg      = loadRegistry();
  const sessions = listSessions();
  // Sync: remove stale entries
  for (const name of Object.keys(reg)) {
    if (!sessions.includes(name)) removeMember(name);
  }
  const alive = sessions.filter(s => loadRegistry()[s]);
  const reg2  = loadRegistry();

  if (alive.length === 0) {
    console.log('No workers running. Use: node claude-team.js spawn <name>');
    return;
  }

  console.log('\n╔══════════════════════════════════════════╗');
  console.log('║  Claude Team                             ║');
  console.log('╠══════════════════════════════════════════╣');
  for (const name of alive) {
    const m    = reg2[name] || {};
    const role = (m.role || 'worker').padEnd(12);
    const age  = m.startedAt ? timeSince(m.startedAt) : '?';
    console.log(`║  ● ${name.padEnd(16)} ${role} ${age.padStart(8)} ║`);
  }
  console.log('╚══════════════════════════════════════════╝\n');
}

async function cmdSend(name, task) {
  if (!name || !task) { console.error('Usage: send <name> "<task>"'); process.exit(1); }
  if (!sessionExists(name)) {
    console.error(`✗  Worker "${name}" is not running. Spawn it first.`);
    process.exit(1);
  }
  console.log(`\n→ Sending to ${name}: ${task}\n`);
  const reply = await send(name, task);
  console.log('─── Reply ───────────────────────────────────────────────');
  console.log(reply);
  console.log('─────────────────────────────────────────────────────────\n');
}

function cmdAttach(name) {
  const reg      = loadRegistry();
  const sessions = listSessions();
  const targets  = name ? [name] : Object.keys(reg).filter(n => sessions.includes(n));
  if (targets.length === 0) { console.log('No running workers to attach'); return; }
  for (const n of targets) {
    openTab(n);
    console.log(`✓  Opened tab for "${n}"`);
  }
}

async function cmdKill(name) {
  if (!name) { console.error('Usage: kill <name>'); process.exit(1); }
  await kill(name);
  removeMember(name);
  console.log(`✓  Worker "${name}" closed`);
}

async function cmdKillAll() {
  const reg = loadRegistry();
  for (const name of Object.keys(reg)) await kill(name);
  saveRegistry({});
  console.log('✓  All workers closed');
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function timeSince(iso) {
  const secs = Math.floor((Date.now() - new Date(iso)) / 1000);
  if (secs < 60)  return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs/60)}m ago`;
  return `${Math.floor(secs/3600)}h ago`;
}

// ── Main ──────────────────────────────────────────────────────────────────────

const [,, cmd, ...args] = process.argv;

(async () => {
  switch (cmd) {
    case 'spawn':   await cmdSpawn(args[0], args[1]); break;
    case 'list':    cmdList(); break;
    case 'attach':  cmdAttach(args[0]); break;
    case 'send':    await cmdSend(args[0], args.slice(1).join(' ')); break;
    case 'kill':    await cmdKill(args[0]); break;
    case 'killall': await cmdKillAll(); break;
    default:
      console.log(`
Usage:
  node claude-team.js spawn <name> [role]    Open iTerm2 tab + start claude
  node claude-team.js list                   Show all running workers
  node claude-team.js attach [name]          Re-open iTerm2 tab(s) for worker(s)
  node claude-team.js send <name> "<task>"   Send task to a worker
  node claude-team.js kill <name>            Close a worker
  node claude-team.js killall                Close all workers
`);
  }
})().catch(console.error);
