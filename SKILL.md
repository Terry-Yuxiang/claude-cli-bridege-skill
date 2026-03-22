# Skill: Claude Team — Multi-Agent Orchestration via tmux + iTerm2

Spawn and manage a team of Claude Code workers. Each worker runs as a real interactive `claude` CLI session in its own iTerm2 tab. Send tasks programmatically and get replies back. A supervisor daemon auto-respawns crashed workers.

## Prerequisites

- `tmux` installed (`brew install tmux`)
- `claude` CLI installed and authenticated (`claude` should work in terminal)
- Node.js installed
- macOS with iTerm2 (falls back to Terminal.app if iTerm2 not installed)

## Setup

No npm install needed — zero external dependencies.

Copy these files into your project directory:

```
claude-session.js     # Core: controls one Claude worker via tmux
claude-team.js        # CLI: spawn / list / send / kill workers
claude-supervisor.js  # Daemon: health check every 5s + auto-respawn
```

**Important:** Workers `cd` into the directory where `claude-session.js` lives and run Claude there. Place these files in the root of the project you want workers to operate on.

## Quick Start

```bash
# 1. Spawn workers (each opens a real iTerm2 tab with Claude Code running)
node claude-team.js spawn backend-dev backend
node claude-team.js spawn frontend-dev frontend

# 2. Check your team
node claude-team.js list

# 3. Send a task and get a reply
node claude-team.js send backend-dev "Create src/api.js with a GET /users Express route"

# 4. Optionally start the supervisor (auto-respawns crashed workers)
node claude-supervisor.js &
```

## Commands

```bash
node claude-team.js spawn <name> [role]   # Open iTerm2 tab + start Claude (~15s)
node claude-team.js list                  # Show all workers + status
node claude-team.js send <name> "<task>"  # Send task, wait for reply
node claude-team.js attach [name]         # Re-open iTerm2 tab for existing worker
node claude-team.js kill <name>           # Close one worker + its tab
node claude-team.js killall               # Close all workers + tabs
```

## How It Works

```
You (orchestrator)
    │
    │  node claude-team.js send worker-1 "task"
    ▼
claude-session.js
    │  tmux send-keys  →  types task into the worker's terminal
    │  tmux pipe-pane  →  captures output stream to temp file
    ▼
iTerm2 tab: tmux session "worker-1"
    │  running: claude --dangerously-skip-permissions
    │  (you can watch it work in the tab)
    ▼
Claude Code processes task (reads/writes files, runs bash, etc.)
    │
    └─ reply extracted and returned to caller
```

On `kill`: tmux session is destroyed → shell gets control back → `exit` is sent to the shell → iTerm2 tab closes automatically.

## Programmatic Use

```javascript
const { start, send, kill } = require('./claude-session');

await start('my-worker');                             // opens iTerm2 tab (~15s)
const reply = await send('my-worker', 'Say hello');  // sends task, waits for reply
console.log(reply);
await kill('my-worker');                             // closes tab
```

## Passing Context Between Workers

Each `send` call is a fresh message — workers don't share memory. Pass context explicitly:

```bash
# Step 1: backend builds something
node claude-team.js send backend-dev "Create src/db.js with getUserById(id) function"

# Step 2: tell frontend what backend built
node claude-team.js send frontend-dev "Backend created src/db.js with getUserById(id). Now create src/user-page.html that calls it."
```

## Supervisor API

```bash
# Start supervisor in background
node claude-supervisor.js &

# Check team status
curl http://localhost:3002/team
```

The supervisor:
- Checks worker health every 5s
- Auto-respawns any worker whose tmux session dies
- Tracks respawn count per worker
- Prints team table every 30s

## Runtime Files

These files are created automatically — do not edit manually:

| File | Purpose |
|------|---------|
| `.team-registry.json` | Worker names, roles, start times |
| `.tab-ids.json` | iTerm2 session IDs for tab management |

## Key Design Decisions

| Decision | Reason |
|----------|--------|
| One tmux session per worker | Isolated environment, visible in iTerm2 tab |
| `--dangerously-skip-permissions` | Workers never block waiting for confirmations |
| `pipe-pane` for output capture | Captures exact new output stream cleanly |
| iTerm2 session unique ID | Reliable tab close even after title changes |
| `exit` to close tab | Shell exits naturally; no forced close needed |
| Supervisor daemon | Detects crashed workers and respawns automatically |
