import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentMap, AgentRow, Blocker, NameEntry, Reservation, Thread } from '../types'

const PANE = 'agents'
const TITLE = 'Agents'
const TICK_MS = 2000
const STUCK_MS = 5 * 60 * 1000
// A live row with no tool call this long has ended, whatever the engine's list says (no one tool call waits this long).
const STALE_MS = 60 * 60 * 1000
// "Blocked on you" items go away by themselves after this long: commands read from a reply, and flagged items.
const REPLY_COMMAND_TTL_MS = 2 * 60 * 60 * 1000
const FLAG_TTL_MS = 24 * 60 * 60 * 1000
// A finished agent's name is free again this long after it ends.
const DONE_TTL_MS = 10 * 60 * 1000
// Finished rows leave the panel this long after they end (their pop-up already said how it went), and at most
// KEEP_PER_THREAD of them stay per thread; gone ones only add to the thread's counts.
const KEEP_MS = 5 * 60 * 1000
const KEEP_PER_THREAD = 8
const MAY_SPAWN =
  '\n\nYou may spawn your own subagents (Agent tool) for parts of this task that split cleanly; give each a precise brief.'

// Subagents are named for Vox Machina and their friends, in this order.
export const NAMES = [
  'kiki', 'vex', 'vax', 'grog', 'pike', 'scanlan', 'percy', 'tiberius', 'trinket', 'tary',
  'kima', 'allura', 'gilmore', 'cassandra', 'zahra', 'kashaw', 'doty', 'jarett', 'wilhand', 'syldor',
]

// Told to every loop that can spawn (main or subagent), so the rule travels with the mod.
const SPAWN_RULE =
  'Subagents may spawn their own subagents (Agent tool) for parts of their task that split cleanly. ' +
  'When you brief a subagent whose work may split, pick an agent type that has the Agent tool, and give each a precise brief. ' +
  'Always give every subagent a name in the Agent tool\'s `name`: the next free name from the list beside the user\'s ' +
  `latest message ("Next free subagent names"), taken in order; names are Vox Machina characters (${NAMES.join(', ')}), ` +
  'and all of them are used before any is used again. Do not write the name into the prompt or description: the agent is ' +
  'told its name. If the name was taken, the Agent result says which name the agent got: use that one from then on. ' +
  'Refer to each subagent by its name when you talk about it or message it; SendMessage to a name reaches the newest ' +
  'agent with that name. ' +
  'When a subagent\'s context grows big (about 200k tokens, many rounds of fixes or rebases, or it gets slow), retire it: ' +
  'make sure its committed work is pushed, note its uncommitted changes, stop it, and hand a fresh agent in the same ' +
  'worktree a tight brief plus that leftover work (the /retire command spells out the steps).'

const THREAD_TOOL = 'work_thread'
const THREAD_FULL = `mcp__agent-deck__${THREAD_TOOL}`

// Told to every loop; only the main conversation acts on it (a subagent's children join its thread by themselves).
const THREAD_RULE =
  'This terminal can carry several work threads (topics) at once, each with its own subagents, shown as dropdowns in the ' +
  `Agents panel. In the main conversation with the user (never as a subagent): before you spawn subagents for a request, ` +
  `make sure the current work thread fits it. When the user starts a new topic or goes back to an earlier one, call ` +
  `${THREAD_FULL} with a 2-5 word title (an existing title switches back to that thread). If it is unclear whether the ` +
  'request belongs to an existing thread or a new one, ask with AskUserQuestion: the likely existing threads as options, ' +
  'plus a suggested title for a new one. Do not ask when it is clear. If a thread has an auto title that does not fit ' +
  `its work, call ${THREAD_FULL} with \`rename: true\` and a better title.`

const BLOCK_TOOL = 'blocked_on_user'
const CLEAR_TOOL = 'unblocked'
const BLOCK_FULL = `mcp__agent-deck__${BLOCK_TOOL}`
const CLEAR_FULL = `mcp__agent-deck__${CLEAR_TOOL}`
export const KINDS = ['decision', 'command', 'access', 'review', 'other'] as const

// Told to every loop, so whatever stops on the user shows in the panel's lower half.
const BLOCK_RULE =
  `When progress needs something only the user can give, call ${BLOCK_FULL} once: kind "decision" (a choice that is theirs), ` +
  '"command" (a command only they can run, e.g. an interactive login; put it in `command`), "access" (a key, account, ' +
  'permission or invite), "review" (a sign-off before you go on) or "other"; `what` is one plain line. Still say it in your ' +
  `reply. Call ${CLEAR_FULL} with its id once it is resolved.`

const agents = atom({ plugin: 'agent-deck', key: 'agents' } as const, {})
const expanded = atom({ plugin: 'agent-deck', key: 'expanded' } as const, null)
const now = atom({ plugin: 'agent-deck', key: 'now' } as const, 0)
const opened = atom({ plugin: 'agent-deck', key: 'opened' } as const, false)
const blockers = atom({ plugin: 'agent-deck', key: 'blockers' } as const, [])
const reserved = atom({ plugin: 'agent-deck', key: 'reserved' } as const, [])
// A name handed to an Agent call is held this long, until its spawn is recorded.
const RESERVE_MS = 2 * 60 * 1000
const registry = atom({ plugin: 'agent-deck', key: 'registry' } as const, {})
// Store entries for sessions untouched this long are dropped at session start; a session keeps its newest MAX_NAMES.
const STORE_DAYS = 30
const MAX_NAMES = 2000
const blockerSeq = atom({ plugin: 'agent-deck', key: 'blockerSeq' } as const, 0)
const threads = atom({ plugin: 'agent-deck', key: 'threads' } as const, [])
const currentThread = atom({ plugin: 'agent-deck', key: 'currentThread' } as const, '')
// A dropdown the user opened or closed; others are open while current or running something.
const threadOpen = atom({ plugin: 'agent-deck', key: 'threadOpen' } as const, {})

// Estimated list prices, USD per million tokens [input, output]; cache reads 0.1x input, cache writes 1.25x.
const PRICES: [RegExp, number, number][] = [
  [/haiku/i, 1, 5],
  [/sonnet/i, 3, 15],
  [/opus|fable/i, 5, 25],
]

type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

export function costOf(model: string, u: Usage): number {
  const [, inp, out] = PRICES.find(([re]) => re.test(model)) ?? [/opus/, 5, 25]
  return (u.input_tokens * inp + u.cache_read_input_tokens * inp * 0.1 + u.cache_creation_input_tokens * inp * 1.25 + u.output_tokens * out) / 1e6
}

function short(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function tail(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : path
}

// Names held now: running agents (the panel's rows and the engine's list), names just handed to Agent calls, and names
// whose agent ended less than DONE_TTL_MS ago. An agent the registry knows from before a restart holds its name
// DONE_TTL_MS from its start, unless it ended.
export function heldNames(
  map: AgentMap,
  held: readonly Reservation[],
  listed: readonly { name?: string; status?: string }[],
  names: Record<string, NameEntry>,
  at: number,
): Set<string> {
  const out = new Set<string>()
  for (const r of Object.values(map)) if (r.name && (isLive(r) || at - (r.endedAt ?? r.lastActivity) <= DONE_TTL_MS)) out.add(r.name)
  for (const a of listed) if (a.name && (!a.status || ['running', 'pending', 'waiting'].includes(a.status))) out.add(a.name)
  for (const r of held) out.add(r.name)
  for (const n of Object.values(names)) if (at - (n.endedAt ?? n.startedAt) <= DONE_TTL_MS) out.add(n.name)
  return out
}

// When each name was last free: its newest agent's end (or start, when its end was never seen).
function lastUsed(names: Record<string, NameEntry>): Map<string, number> {
  const last = new Map<string, number>()
  for (const n of Object.values(names)) last.set(n.name, Math.max(last.get(n.name) ?? 0, n.endedAt ?? n.startedAt))
  return last
}

// The next name: one never used yet, in list order; else the free one whose agent finished longest ago, so every
// character is used before any comes back. Only when all 20 are held: grog-2, kiki-2, ... by the same rule.
export function pickName(held: ReadonlySet<string>, names: Record<string, NameEntry>): string {
  const last = lastUsed(names)
  for (let round = 1; ; round++) {
    const free = NAMES.map(base => (round === 1 ? base : `${base}-${round}`)).filter(n => !held.has(n))
    const never = free.find(n => !last.has(n))
    if (never) return never
    if (free.length) return [...free].sort((a, b) => (last.get(a) ?? 0) - (last.get(b) ?? 0))[0]!
  }
}

// The next `k` names pickName would hand out, for the note beside each prompt.
export function nextNames(held: ReadonlySet<string>, names: Record<string, NameEntry>, k: number): string[] {
  const taken = new Set(held)
  const out: string[] = []
  for (let i = 0; i < k; i++) {
    const n = pickName(taken, names)
    out.push(n)
    taken.add(n)
  }
  return out
}

// The newest agent a name was given to: where a SendMessage by that name goes.
export function newestId(names: Record<string, NameEntry>, name: string): string | undefined {
  const want = name.trim().toLowerCase()
  let best: [string, number] | undefined
  for (const [id, n] of Object.entries(names)) if (n.name.toLowerCase() === want && (!best || n.startedAt >= best[1])) best = [id, n.startedAt]
  return best?.[0]
}

// Every whole-word mention of one name in a brief, swapped for another ("kiki" in "report as kiki", not in "kikis").
export function renameIn(text: string, from: string, to: string): string {
  if (!from || from === to) return text
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(`(?<![\\w-])${esc}(?![\\w-])`, 'gi'), to)
}

const NAME_RE = new RegExp(`^\\s*You are (${NAMES.join('|')})(-\\d+)?\\b`, 'i')
// A description that opens with a name: "kiki: deploy Vingo agent".
const DESC_NAME_RE = new RegExp(`^\\s*(${NAMES.join('|')})(-\\d+)?\\s*[:—–-]\\s`, 'i')

// A name a brief gives itself in its first words ("You are tary-3. ..."), for calls that leave out `name`.
export function claimedName(prompt: string, description = ''): string {
  const m = NAME_RE.exec(prompt) ?? DESC_NAME_RE.exec(description)
  return m ? `${m[1]!.toLowerCase()}${m[2] ?? ''}` : ''
}

// The name in the line namedPrompt ends a brief with, when the brief ends with it: the call is one the deck already
// named, sent again (after a permission check asked for the exact rewritten input), not a new call.
const RESENT_RE = new RegExp(`\\n\\nYour name in this session is (${NAMES.join('|')})(-\\d+)?\\.\\s*$`, 'i')
export function resentName(prompt: string): string {
  const m = RESENT_RE.exec(prompt)
  return m ? `${m[1]!.toLowerCase()}${m[2] ?? ''}` : ''
}

// The prompt with its "You are X" opening naming the agent's real name, and a line saying it.
export function namedPrompt(prompt: string, name: string): string {
  const fixed = claimedName(prompt) && claimedName(prompt) !== name ? prompt.replace(NAME_RE, m => m.replace(/You are \S+/i, `You are ${name}`)) : prompt
  const line = `Your name in this session is ${name}.`
  return fixed.includes(line) ? fixed : `${fixed}\n\n${line}`
}

// Agents for /agent and its autocomplete: running first, then newest; the panel's rows plus the engine's list.
export function agentsByName(map: AgentMap, listed: readonly AgentInfoLike[]): { id: string; name: string; description: string; status: string }[] {
  const rows = new Map<string, { id: string; name: string; description: string; status: string; at: number }>()
  listed.forEach((a, i) => a.name && rows.set(a.id, { id: a.id, name: a.name, description: a.description, status: a.status, at: -1 - i }))
  for (const r of Object.values(map)) if (r.name) rows.set(r.id, { id: r.id, name: r.name, description: r.description, status: r.status, at: r.startedAt })
  const live = (s: string) => Number(['running', 'pending', 'waiting'].includes(s))
  return [...rows.values()].sort((a, b) => live(b.status) - live(a.status) || b.at - a.at)
}

// Autocomplete rows for the name after /agent or /tell: the token being typed is the command's first argument.
export function agentSuggestions(text: string, start: number | undefined, token: string, agents: ReturnType<typeof agentsByName>) {
  if (start === undefined || !/^\s*\/(?:agent|tell|retire)\s+$/.test(text.slice(0, start))) return []
  const seen = new Set<string>()
  return agents
    .filter(a => a.name.toLowerCase().startsWith(token.toLowerCase()) && !seen.has(a.name) && seen.add(a.name))
    .slice(0, 12)
    .map(a => ({ text: `${a.name} `, label: a.name, description: `${STATUS_WORD[a.status] ?? a.status} · ${short(a.description, 50)}` }))
}

const STATUS_WORD: Record<string, string> = {
  running: 'running', pending: 'starting', waiting: 'waiting', idle: 'done', completed: 'done', failed: 'failed', killed: 'stopped',
}

const WRITES = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])

export function editedPath(tool: string, input: Record<string, unknown>): string | null {
  if (!WRITES.has(tool)) return null
  const p = input.file_path ?? input.notebook_path ?? input.path
  return typeof p === 'string' ? p : null
}

export function actionLabel(tool: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '')
  if (tool === 'Bash') return `Bash ${short(s('description') || s('command'), 48)}`
  if (tool === 'Agent') return `Agent: spawn ${s('name') || short(s('description'), 40)}`
  const path = s('file_path') || s('notebook_path') || s('path')
  if (path) return `${tool} ${tail(path)}`
  const q = s('pattern') || s('query') || s('url')
  return q ? `${tool} ${short(q, 40)}` : tool
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

export function isLive(row: AgentRow): boolean {
  return row.status === 'running' || row.status === 'pending' || row.status === 'waiting'
}

export function glyph(row: AgentRow, at: number): string {
  if (isLive(row) && at - row.lastActivity > STUCK_MS) return '⚠'
  return (
    { running: '◐', pending: '○', waiting: '⏸', idle: '✓', completed: '✓', failed: '✗', killed: '■' } as Record<string, string>
  )[row.status] ?? '·'
}

export type TreeLine = { row: AgentRow; lead: string; cont: string; subtreeCost: number }

// Depth-first rows: live roots first, then newest; children under their parent with ├─ └─ guides.
export function treeLines(map: AgentMap): TreeLine[] {
  const all = Object.values(map)
  const kids = new Map<string | null, AgentRow[]>()
  for (const row of all) {
    const parent = row.parentId && map[row.parentId] ? row.parentId : null
    kids.set(parent, [...(kids.get(parent) ?? []), row])
  }
  const order = (a: AgentRow, b: AgentRow) => Number(isLive(b)) - Number(isLive(a)) || b.startedAt - a.startedAt
  const cost = (row: AgentRow): number => row.costUsd + (kids.get(row.id) ?? []).reduce((sum, k) => sum + cost(k), 0)
  const out: TreeLine[] = []
  const walk = (parent: string | null, indent: string) => {
    const list = [...(kids.get(parent) ?? [])].sort(order)
    list.forEach((row, i) => {
      const last = i === list.length - 1
      const lead = parent === null ? '' : `${indent}${last ? '└─ ' : '├─ '}`
      const next = parent === null ? '' : `${indent}${last ? '   ' : '│  '}`
      out.push({ row, lead, cont: next, subtreeCost: cost(row) })
      walk(row.id, next)
    })
  }
  walk(null, '')
  return out
}

function money(usd: number): string {
  return usd < 0.005 ? '' : `≈$${usd.toFixed(2)}`
}

function tokens(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n)
}

// Drops finished agents that ended more than `keep` ago, and past the newest `perThread` finished roots of a thread,
// keeping any with a running agent under them.
export function pruneFinished(map: AgentMap, at: number, keep = DONE_TTL_MS, perThread = Infinity): AgentMap {
  const liveUnder = (id: string): boolean =>
    Object.values(map).some(r => r.parentId === id && (isLive(r) || liveUnder(r.id)))
  const rootOf = (r: AgentRow): AgentRow => (r.parentId && map[r.parentId] ? rootOf(map[r.parentId]!) : r)
  const finishedRoots = new Map<string, string[]>()
  for (const r of Object.values(map).filter(r => !r.parentId || !map[r.parentId]).sort((a, b) => b.startedAt - a.startedAt)) {
    if (isLive(r) || liveUnder(r.id)) continue
    finishedRoots.set(r.thread, [...(finishedRoots.get(r.thread) ?? []), r.id])
  }
  const overCap = new Set([...finishedRoots.values()].flatMap(ids => ids.slice(perThread)))
  return Object.fromEntries(
    Object.entries(map).filter(([id, r]) => {
      if (isLive(r) || liveUnder(id)) return true
      return at - (r.endedAt ?? r.lastActivity) <= keep && !overCap.has(rootOf(r).id)
    }),
  )
}

// A title from a few words of a task: "Fix e2e tests group A" stays, long ones are cut at a word.
export function autoTitle(text: string): string {
  const words = text.replace(/[`*_#>]/g, '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  let out = ''
  for (const w of words) {
    if ((out ? `${out} ${w}` : w).length > 32) break
    out = out ? `${out} ${w}` : w
  }
  return out || 'Untitled work'
}

// Dropdown order: the current thread, then threads running something, then the most recently active.
export function threadOrder(list: readonly Thread[], map: AgentMap, current: string): Thread[] {
  const live = (t: Thread) => Number(Object.values(map).some(r => r.thread === t.id && isLive(r)))
  return [...list].sort((a, b) => Number(b.id === current) - Number(a.id === current) || live(b) - live(a) || b.lastAt - a.lastAt)
}

// The thread an existing title names, matched loosely ("vingo agent" finds "Vingo agent").
export function findThread(list: readonly Thread[], title: string): Thread | undefined {
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return list.find(t => norm(t.title) === norm(title))
}

export function newRow(over: Partial<AgentRow> & { id: string }, at: number): AgentRow {
  return {
    name: '', description: '', type: '', parentId: null, model: '', status: 'running', prompt: '',
    startedAt: at, endedAt: null, lastActivity: at, tools: 0, current: '', recent: [], files: [],
    tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, result: '',
    alerted: false, stuckAlerted: false, joinedLate: false, thread: '', ...over,
  }
}

// Makes `title` the current thread: an existing one by title, else a new one; with `rename`, the current one is
// renamed instead (an auto title that turned out wrong).
async function setThread($: EngineInterface, title: string, opts: { rename?: boolean; auto?: boolean } = {}): Promise<Thread> {
  const at = await $.clock.now()
  const list = await read($, threads)
  const curId = await read($, currentThread)
  const cur = list.find(t => t.id === curId)
  const clean = title.replace(/\s+/g, ' ').trim().slice(0, 48) || 'Untitled work'
  let picked: Thread
  if (opts.rename && cur && !findThread(list, clean)) {
    picked = { ...cur, title: clean, auto: false, lastAt: at }
    await update($, threads, l => l.map(t => (t.id === cur.id ? picked : t)))
  } else {
    const found = findThread(list, clean)
    picked = found
      ? { ...found, lastAt: at }
      : { id: `t${list.length + 1}-${at.toString(36)}`, title: clean, auto: !!opts.auto, createdAt: at, lastAt: at, archived: { done: 0, failed: 0, cost: 0 } }
    await update($, threads, l => (found ? l.map(t => (t.id === found.id ? picked : t)) : [...l, picked]))
  }
  await update($, currentThread, () => picked.id)
  return picked
}

// The thread a new agent joins: its parent's, else the current one, else a new one titled from its task.
async function threadFor($: EngineInterface, parentId: string | null, description: string): Promise<string> {
  const parent = parentId ? (await read($, agents))[parentId] : undefined
  if (parent?.thread) return parent.thread
  const id = await read($, currentThread)
  if (id && (await read($, threads)).some(t => t.id === id)) return id
  return (await setThread($, autoTitle(description), { auto: true })).id
}

// What `clear` keeps: the current thread and any thread with a live agent. Removed threads take their (ended) rows
// with them, and ended rows under "Other" go as well.
export function clearThreads(list: readonly Thread[], map: AgentMap, current: string): { kept: Thread[]; removed: Thread[]; rows: string[] } {
  const live = new Set(Object.values(map).filter(isLive).map(r => r.thread))
  const kept = list.filter(t => t.id === current || live.has(t.id))
  const removed = list.filter(t => !kept.includes(t))
  // Ended rows outside the kept threads go too, those under "Other" (no thread, or one already gone) included.
  const keep = new Set(kept.map(t => t.id))
  const rows = Object.values(map).filter(r => !keep.has(r.thread) && !isLive(r)).map(r => r.id)
  return { kept, removed, rows }
}

// Applies clearThreads to the state and says what went and what is left.
async function clearOld($: EngineInterface): Promise<string> {
  const cur = await read($, currentThread)
  const res = clearThreads(await read($, threads), await read($, agents), cur)
  const gone = new Set(res.removed.map(t => t.id))
  const rows = new Set(res.rows)
  await update($, threads, l => l.filter(t => !gone.has(t.id)))
  await update($, agents, m => Object.fromEntries(Object.entries(m).filter(([id]) => !rows.has(id))))
  await update($, threadOpen, o => Object.fromEntries(Object.entries(o).filter(([id]) => !gone.has(id))))
  const at = await $.clock.now()
  await update($, now, () => at)
  const left = res.kept.map(t => `${t.id === cur ? '* ' : '  '}${t.title}`).join('\n')
  const cleared = res.removed.length
    ? `Cleared ${res.removed.length} thread${res.removed.length === 1 ? '' : 's'} (${res.removed.map(t => `"${t.title}"`).join(', ')}) and ${res.rows.length} finished agent row${res.rows.length === 1 ? '' : 's'}.`
    : res.rows.length
      ? `Cleared ${res.rows.length} finished agent row${res.rows.length === 1 ? '' : 's'}.`
      : 'No old threads to clear.'
  return `${cleared}\nThreads left${res.kept.length ? `:\n${left}` : ': none'}`
}

// Rows leaving the panel still count in their thread's header.
async function archive($: EngineInterface, gone: readonly AgentRow[]): Promise<void> {
  if (!gone.length) return
  await update($, threads, l =>
    l.map(t => {
      const mine = gone.filter(r => r.thread === t.id)
      if (!mine.length) return t
      const failed = mine.filter(r => r.status === 'failed' || r.status === 'killed').length
      return {
        ...t,
        archived: {
          done: t.archived.done + mine.length - failed,
          failed: t.archived.failed + failed,
          cost: t.archived.cost + mine.reduce((s, r) => s + r.costUsd, 0),
        },
      }
    }),
  )
}

// A row after the engine's list says `status`. The list may say "running" long after a turn ended (an agent with a
// background shell or Monitor left behind is listed as running for good: 8 Nov 2026, five finished agents showed as
// running for a day). So the list may end a row, but never brings an ended one back; only new work does (a tool
// call after the end, see markActive). A live row with no activity for STALE_MS is taken as ended too.
export function syncedRow(row: AgentRow, status: string, at: number): AgentRow {
  const live = (s: string) => ['running', 'pending', 'waiting'].includes(s)
  if (!isLive(row)) return row
  if (!live(status)) return row.status === status ? row : { ...row, status, endedAt: row.endedAt ?? at }
  if (at - row.lastActivity > STALE_MS) return { ...row, status: 'idle', endedAt: row.lastActivity, current: '' }
  return row.status === status ? row : { ...row, status }
}

// A tool call from an ended row is a resumed agent (SendMessage, or its own background work woke it): live again.
export function markActive(row: AgentRow, at: number): AgentRow {
  return isLive(row) ? row : { ...row, status: 'running', endedAt: null, stuckAlerted: false, lastActivity: at }
}

// Agents this mod never saw spawn (they started before it loaded): add them from the engine's list.
export function adoptRows(map: AgentMap, listed: readonly AgentInfoLike[], at: number): AgentRow[] {
  return listed
    .filter(info => !map[info.id] && ['running', 'pending', 'waiting'].includes(info.status))
    .map(info =>
      newRow(
        {
          id: info.id,
          name: info.name ?? '',
          description: info.description,
          type: info.type,
          parentId: info.parentId ?? null,
          status: info.status,
          current: 'started before the panel loaded',
          alerted: !['running', 'pending', 'waiting', 'idle'].includes(info.status),
          joinedLate: true,
        },
        at,
      ),
    )
}

export type AgentInfoLike = { id: string; name?: string; description: string; type: string; status: string; parentId?: string }

// Commands a reply hands the user to run themselves: lines that start with "! " (Claude Code's run-it-yourself prefix),
// in prose or in code blocks. Inside a code block the lines after a "! " line, up to a blank line, the fence or the
// next "! " line, belong to the same command; outside one, only after a line ending in a backslash. Each command's
// "what" is the nearest real line above it (a heading or a numbered step), never a fence.
const FENCE = /^\s*(```|~~~)/

function labelLine(raw: string): string {
  if (FENCE.test(raw) || /^[\s`~>#*_-]*$/.test(raw)) return ''
  return raw.replace(/^[\s>#*-]+/, '').replace(/\*\*/g, '').replace(/[:：]\s*$/, '').trim()
}

export function userCommands(text: string): { command: string; what: string }[] {
  const out: { command: string; what: string }[] = []
  const lines = text.split('\n')
  let inFence = false
  let lastLabel = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (FENCE.test(line)) {
      inFence = !inFence
      continue
    }
    const m = /^\s*(?:[-*]\s+|\d+[.)]\s+)?(`)?!\s+(.+?)\s*$/.exec(line)
    if (!m || !m[2] || m[2].length < 2) {
      const label = labelLine(line)
      if (label) lastLabel = label
      continue
    }
    let first = m[2]
    let what = lastLabel
    if (m[1]) {
      // `! cmd`: what it does, all on one line: the command ends at the closing backtick.
      const close = first.indexOf('`')
      if (close >= 0) {
        const after = first.slice(close + 1).replace(/^[\s:：—–-]+/, '').trim()
        first = first.slice(0, close)
        if (after) what = after
      }
    }
    const parts = [first.trim()]
    while (i + 1 < lines.length) {
      const nextLine = lines[i + 1] ?? ''
      const prev = parts[parts.length - 1] ?? ''
      const continues = inFence
        ? nextLine.trim() !== '' && !FENCE.test(nextLine) && !/^\s*!\s/.test(nextLine)
        : /\\\s*$/.test(prev) && nextLine.trim() !== ''
      if (!continues) break
      parts.push(nextLine.trim())
      i++
    }
    out.push({ command: parts.join('\n').trim(), what: short(what || 'Run this command', 140) })
  }
  return out
}

export function commandKey(command: string): string {
  let h = 0
  for (const ch of command.replace(/\s+/g, ' ').trim()) h = (h * 31 + ch.charCodeAt(0)) | 0
  return `cmd-${(h >>> 0).toString(36)}`
}

// What the user ran with "!" (bash mode), however the prompt carries it.
export function ranCommand(text: string): string | null {
  const tagged = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(text)
  if (tagged && tagged[1]) return tagged[1].trim()
  const bang = /^\s*!\s*([\s\S]+)$/.exec(text)
  return bang && bang[1] ? bang[1].trim() : null
}

// Beside each prompt, unseen by the user: the names the next Agent calls should use, so the brief, the panel and
// SendMessage start out agreeing instead of being renamed after the call.
async function namesNote($: EngineInterface): Promise<string> {
  let listed: AgentInfoLike[] = []
  try {
    listed = await $.agent.list()
  } catch {}
  const at = await $.clock.now()
  const fresh = (await read($, reserved)).filter(r => at - r.at < RESERVE_MS)
  const names = await read($, registry)
  return `Next free subagent names, in order: ${nextNames(heldNames(await read($, agents), fresh, listed, names, at), names, 5).join(', ')}. Do not mention this note.`
}

// Beside each prompt, unseen by the user: the threads there are, so the model switches or asks when the topic changes.
export function threadsNote(list: readonly Thread[], current: string): string {
  if (!list.length) return ''
  const cur = list.find(t => t.id === current)
  const others = list.filter(t => t.id !== current).sort((a, b) => b.lastAt - a.lastAt).slice(0, 8).map(t => `"${t.title}"`)
  return (
    `Work threads in the Agents panel: current ${cur ? `"${cur.title}"${cur.auto ? ' (auto title)' : ''}` : 'none'}` +
    `${others.length ? `; others ${others.join(', ')}` : ''}. If this message moves to another topic, switch with ` +
    `${THREAD_FULL} before spawning subagents (ask with options when unsure). Do not mention this note.`
  )
}

export function openItemsNote(open: readonly Blocker[]): string {
  const lines = open.map(b => `- ${b.id} (${b.kind}): ${b.what}${b.command ? ` — command: ${short(b.command.replace(/\s+/g, ' '), 120)}` : ''}`)
  return (
    'Open items in the user\'s "Blocked on you" panel:\n' + lines.join('\n') + '\n' +
    `If this message settles any of them (an answer, a choice, pasted output, "done", or something you can now see is ` +
    `done), call ${CLEAR_FULL} with each settled id before you go on. Leave the rest. Do not mention this list.`
  )
}

const KIND_LABEL: Record<string, string> = {
  decision: 'Decide', command: 'Run', access: 'Access', review: 'Review', other: 'Needs you',
  question: 'Answer', plan: 'Approve plan', permission: 'Allow', waiting: 'Waiting',
}

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? 'Needs you'
}

async function addBlocker($: EngineInterface, item: Omit<Blocker, 'id' | 'since'> & { id?: string }): Promise<Blocker> {
  const seq = (await read($, blockerSeq)) + 1
  await update($, blockerSeq, () => seq)
  const id = item.id ?? `b${seq}`
  const existing = (await read($, blockers)).find(b => b.id === id)
  const full: Blocker = { ...item, id, since: existing?.since ?? (await $.clock.now()) }
  await update($, blockers, list => (existing ? list.map(b => (b.id === id ? full : b)) : [...list, full]))
  if (!(await read($, opened))) await openPane($)
  return full
}

async function dropBlocker($: EngineInterface, test: (b: Blocker) => boolean): Promise<number> {
  const before = (await read($, blockers)).length
  await update($, blockers, list => list.filter(b => !test(b)))
  return before - (await read($, blockers)).length
}

// Setup steps that fail go to the debug log (claude --debug), never stop the rest.
async function note($: EngineInterface, line: string): Promise<void> {
  $.ui.log(`agent-deck: ${line}`, { to: 'debug' })
}

async function patch($: EngineInterface, id: string, fn: (row: AgentRow) => AgentRow): Promise<void> {
  await update($, agents, map => (map[id] ? { ...map, [id]: fn(map[id]) } : map))
}

async function openPane($: EngineInterface): Promise<void> {
  await update($, opened, () => true)
  let result
  try {
    result = await $.ui.open({ id: PANE, title: TITLE, columns: 56 })
  } catch {
    return
  }
  // Opened by itself (not by /deck) a pane only docks on a wide terminal; say how to see it.
  if (!result.isPlaced) $.ui.toast('Subagents are being tracked: type /deck to show the panel')
}

async function alert($: EngineInterface, row: AgentRow, at: number): Promise<void> {
  if (row.alerted || isLive(row)) return
  await patch($, row.id, r => ({ ...r, alerted: true }))
  const mark = row.status === 'completed' ? '✓' : row.status === 'killed' ? '■ stopped' : '✗ failed'
  const cost = money(row.costUsd)
  $.ui.toast(`${mark} ${row.name || short(row.description, 50)} · ${elapsed((row.endedAt ?? at) - row.startedAt)}${cost ? ` · ${cost}` : ''}`)
}

// The registry lives in $.store under the session's id, so a restart or `--resume` of the same session keeps it.
async function storeKey($: EngineInterface): Promise<string> {
  return `names:${await $.session.id()}`
}

async function persist($: EngineInterface): Promise<void> {
  try {
    const all = Object.entries(await read($, registry)).sort((a, b) => b[1].startedAt - a[1].startedAt).slice(0, MAX_NAMES)
    await $.store.set(await storeKey($), { touched: await $.clock.now(), entries: Object.fromEntries(all) })
  } catch (err) {
    await note($, `FAIL persist names: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function remember($: EngineInterface, id: string, entry: Partial<NameEntry>): Promise<void> {
  const cur = (await read($, registry))[id]
  if (!cur && !entry.name) return
  const next: NameEntry = { name: '', startedAt: 0, endedAt: null, ...cur, ...entry }
  if (cur && cur.name === next.name && cur.startedAt === next.startedAt && cur.endedAt === next.endedAt) return
  await update($, registry, r => ({ ...r, [id]: next }))
  await persist($)
}

async function loadNames($: EngineInterface): Promise<void> {
  const at = await $.clock.now()
  const key = await storeKey($)
  for (const k of await $.store.keys()) {
    if (!k.startsWith('names:') || k === key) continue
    const v = (await $.store.get(k)) as { touched?: number } | undefined
    if (!v?.touched || at - v.touched > STORE_DAYS * 24 * 60 * 60 * 1000) await $.store.delete(k)
  }
  const saved = (await $.store.get(key)) as { entries?: Record<string, NameEntry> } | undefined
  if (saved?.entries) await update($, registry, r => ({ ...saved.entries, ...r }))
}

async function prune($: EngineInterface, at: number): Promise<void> {
  const before = await read($, agents)
  const kept = pruneFinished(before, at, KEEP_MS, KEEP_PER_THREAD)
  if (Object.keys(kept).length === Object.keys(before).length) return
  await update($, agents, cur => Object.fromEntries(Object.entries(cur).filter(([id]) => kept[id] || !before[id])))
  await archive($, Object.values(before).filter(r => !kept[r.id]))
  await update($, now, () => at)
}

async function tick($: EngineInterface): Promise<void> {
  // Finished rows leave first, whatever the engine's list does: a failed list call used to skip this, so they stayed.
  await prune($, await $.clock.now())
  let listed: AgentInfoLike[] = []
  try {
    listed = await $.agent.list()
  } catch {
    return
  }
  const map = await read($, agents)
  const at = await $.clock.now()
  const adopted = adoptRows(map, listed, at)
  for (const r of adopted) {
    r.thread = await threadFor($, r.parentId, r.description)
    if (r.name) await remember($, r.id, { name: r.name, startedAt: (await read($, registry))[r.id]?.startedAt ?? at, endedAt: null })
  }
  if (adopted.length) {
    await update($, agents, cur => ({ ...cur, ...Object.fromEntries(adopted.map(r => [r.id, r])) }))
    if (!(await read($, opened))) await openPane($)
  }
  const waitingOn = await read($, blockers)
  if (waitingOn.length) {
    await dropBlocker($, b => !b.auto && at - b.since > (b.id.startsWith('cmd-') ? REPLY_COMMAND_TTL_MS : FLAG_TTL_MS))
    await update($, now, () => at)
  }
  await prune($, at)
  const rows = Object.values(await read($, agents))
  if (!rows.some(isLive)) return
  await update($, now, () => at)
  for (const info of listed) {
    const row = (await read($, agents))[info.id]
    if (!row) continue
    const next = syncedRow(row, info.status, at)
    if (next === row) continue
    await patch($, info.id, () => next)
    await remember($, info.id, { endedAt: next.endedAt })
  }
  // A row still running whose agent the engine no longer lists has ended; without this it stayed in the panel for good.
  const ids = new Set(listed.map(info => info.id))
  for (const row of Object.values(await read($, agents))) {
    if (isLive(row) && !ids.has(row.id) && at - row.startedAt > 60 * 1000) {
      await patch($, row.id, r => ({ ...r, status: 'completed', endedAt: r.endedAt ?? at, current: '' }))
      await remember($, row.id, { endedAt: row.endedAt ?? at })
    }
  }
  for (const row of Object.values(await read($, agents))) {
    await alert($, row, at)
    if (isLive(row) && !row.stuckAlerted && at - row.lastActivity > STUCK_MS) {
      await patch($, row.id, r => ({ ...r, stuckAlerted: true }))
      $.ui.toast(`⚠ ${row.name || short(row.description, 50)}: no activity for ${elapsed(at - row.lastActivity)}`)
    }
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await note($, 'session.start')
    const step = async (name: string, fn: () => Promise<unknown>) => {
      try {
        await fn()
        await note($, `ok ${name}`)
      } catch (err) {
        await note($, `FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    await step('command deck', () => $.command.register({ name: 'deck', description: 'Show or hide the Agents panel; /deck clear removes finished agents', argumentHint: '[clear]' }))
    await step('command agent', () => $.command.register({
      name: 'agent',
      description: 'Jump to a subagent by name in the Agents panel (/tell <name> <message> to message it)',
      argumentHint: '<name>',
    }))
    await step('tool blocked_on_user', () => $.tool.register({
      name: BLOCK_TOOL,
      description:
        'Show the user, in the Agents panel under "Blocked on you", something only they can give before work can go on: ' +
        'a decision, a command only they can run, access or credentials, or a review. Returns the item id.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: [...KINDS] },
          what: { type: 'string', description: 'One plain line: what you need from the user and why.' },
          command: { type: 'string', description: 'For kind "command": the exact command for them to run.' },
        },
        required: ['kind', 'what'],
      },
      isDeferred: false,
    }))
    await step('tool unblocked', () => $.tool.register({
      name: CLEAR_TOOL,
      description: 'Remove an item from "Blocked on you" in the Agents panel once it is resolved.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      isDeferred: false,
    }))
    await step('command thread', () => $.command.register({
      name: 'thread',
      description: 'Switch work thread (topic) for new subagents, or list them: /thread [title]; /thread clear removes old ones',
      argumentHint: '[title | clear]',
    }))
    await step('tool work_thread', () => $.tool.register({
      name: THREAD_TOOL,
      description:
        'Set the work thread (topic) that new subagents belong to; the Agents panel groups agents by thread. A title that ' +
        'matches an existing thread switches back to it, a new title starts one, `rename: true` renames the current one, ' +
        '`clear: true` (no title needed) removes every thread but the current one and those with a running agent, with ' +
        'their finished agents. Returns every thread.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '2-5 words naming the topic, e.g. "Vingo WhatsApp agent".' },
          rename: { type: 'boolean', description: 'Rename the current thread instead of switching.' },
          clear: { type: 'boolean', description: 'Remove old threads: all but the current one and those with a running agent.' },
        },
      },
      isDeferred: false,
    }))
    await step('load names', () => loadNames($))
    $.clock.every(TICK_MS, () => {
      void tick($)
    })
    if (await read($, opened)) void openPane($)
    void tick($)
    return result
  })

  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    const added = [{ id: 'agent-deck:blocked', text: BLOCK_RULE, scope: 'session' as const }]
    if (e.tools.includes('Agent')) {
      added.unshift({ id: 'agent-deck:threads', text: THREAD_RULE, scope: 'session' as const })
      added.unshift({ id: 'agent-deck:spawn', text: SPAWN_RULE, scope: 'session' as const })
    }
    return { sections: [...result.sections, ...added] }
  })

  on('prompt.submit', async ($, e, next) => {
    const ran = ranCommand(e.text)
    if (ran) {
      const norm = (t: string) => t.replace(/\s+/g, ' ').trim()
      const head = norm(ran).slice(0, 60)
      await dropBlocker($, b => b.kind === 'command' && !!b.command && (norm(b.command) === norm(ran) || norm(b.command).startsWith(head)))
      return next(e)
    }
    // Anything the user's message settles (an answer, pasted output, "done") is cleared by the model: it gets the
    // open items beside the prompt, unseen by the user.
    const open = (await read($, blockers)).filter(b => !b.auto)
    const notes = [await namesNote($), threadsNote(await read($, threads), await read($, currentThread)), open.length ? openItemsNote(open) : ''].filter(Boolean)
    if (!notes.length) return next(e)
    return next({ ...e, context: [...(e.context ?? []), ...notes] })
  })

  on('command.run', { command: 'deck' }, async ($, e) => {
    if (e.args.trim() === 'clear') {
      // Finished agents now, instead of an hour after they end; live ones and their parents stay.
      await tick($)
      const at = await $.clock.now()
      const before = await read($, agents)
      const kept = pruneFinished(before, at, 0)
      const gone = Object.values(before).filter(r => !kept[r.id])
      await update($, agents, cur => Object.fromEntries(Object.entries(cur).filter(([id]) => kept[id] || !before[id])))
      await archive($, gone)
      await update($, now, () => at)
      return { text: gone.length ? `Cleared ${gone.length} finished agent${gone.length === 1 ? '' : 's'}.` : 'No finished agents to clear.' }
    }
    const open = (await $.ui.panes()).some(p => p.id === PANE)
    if (open) {
      await update($, opened, () => false)
      await $.ui.close({ id: PANE })
      return { text: 'Agents pane closed.' }
    }
    await openPane($)
    return { text: 'Agents pane opened.' }
  }).catch(() => ({ text: 'Agents pane: could not toggle.' }))

  on('command.run', { command: 'agent' }, async ($, e) => {
    let listed: AgentInfoLike[] = []
    try {
      listed = await $.agent.list()
    } catch {}
    const map = await read($, agents)
    const all = agentsByName(map, listed)
    const [want = ''] = e.args.trim().split(/\s+/)
    const roster = () => all.map(a => `${a.name} (${STATUS_WORD[a.status] ?? a.status}): ${short(a.description, 50)}`).join('\n')
    if (!want) return { text: all.length ? `Subagents this session:\n${roster()}\nType /agent <name>.` : 'No subagents yet.' }
    const hit = all.find(a => a.name.toLowerCase() === want.toLowerCase())
    if (!hit) return { text: `No subagent named ${want}.${all.length ? `\n${roster()}` : ''}` }
    if (!map[hit.id]) {
      const info = listed.find(a => a.id === hit.id)
      const at = await $.clock.now()
      const thread = await read($, currentThread)
      if (info) await update($, agents, cur => ({ ...cur, [hit.id]: newRow({ id: info.id, name: info.name ?? '', description: info.description, type: info.type, parentId: info.parentId ?? null, status: info.status, endedAt: at, current: '', alerted: true, joinedLate: true, thread }, at) }))
    }
    await update($, expanded, () => hit.id)
    await openPane($)
    return { text: `${hit.name} (${STATUS_WORD[hit.status] ?? hit.status}): ${short(hit.description, 60)}. Opened in the Agents panel. Message it: /tell ${hit.name} <message>. Full transcript: /tasks, pick it, Enter.` }
  }).catch(() => ({ text: '/agent: could not open that agent.' }))

  on('prompt.autocomplete', async ($, e, next) => {
    const result = await next(e)
    let listed: AgentInfoLike[] = []
    try {
      listed = await $.agent.list()
    } catch {}
    const mine = agentSuggestions(e.text.slice(0, e.cursor ?? e.text.length), e.start, e.token ?? '', agentsByName(await read($, agents), listed))
    return mine.length ? { ...result, suggestions: [...mine, ...result.suggestions] } : result
  })

  on('agent.spawn', async ($, e, next) => {
    const prompt = e.prompt.includes(MAY_SPAWN.trim()) ? e.prompt : e.prompt + MAY_SPAWN
    const result = await next({ ...e, prompt })
    if (!result.agentId) return result
    const at = await $.clock.now()
    const row = newRow(
      {
        id: result.agentId,
        name: e.name ?? '',
        description: e.description,
        type: e.subagentType,
        parentId: e.parentAgentId ?? null,
        model: result.model ?? e.model ?? '',
        prompt: short(e.prompt, 300),
        current: 'starting',
        thread: await threadFor($, e.parentAgentId ?? null, e.description),
      },
      at,
    )
    await update($, agents, map => ({ ...map, [row.id]: row }))
    if (row.name) await remember($, row.id, { name: row.name, startedAt: at, endedAt: null })
    await update($, threads, l => l.map(t => (t.id === row.thread ? { ...t, lastAt: at } : t)))
    await update($, now, () => at)
    if (!(await read($, opened))) await openPane($)
    return result
  })

  on('tool.call', { tool: THREAD_FULL }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    if (e.agentId) return { result: 'Subagents stay in their parent\'s work thread; nothing changed.' }
    if (input.clear === true) return { result: await clearOld($) }
    const title = typeof input.title === 'string' ? input.title : ''
    if (!title.trim()) return { result: 'Give a title.' }
    const t = await setThread($, title, { rename: input.rename === true })
    const list = (await read($, threads)).map(x => `${x.id === t.id ? '* ' : '  '}${x.title}`).join('\n')
    return { result: `Current work thread: ${t.title}. New subagents join it.\nThreads:\n${list}` }
  })

  on('command.run', { command: 'thread' }, async ($, e) => {
    const title = e.args.trim()
    if (!title) {
      const list = await read($, threads)
      const cur = await read($, currentThread)
      return { text: list.length ? `Work threads:\n${list.map(t => `${t.id === cur ? '* ' : '  '}${t.title}`).join('\n')}\n/thread <title> switches or starts one.` : 'No work threads yet. /thread <title> starts one.' }
    }
    if (title === 'clear') return { text: await clearOld($) }
    const t = await setThread($, title)
    await update($, threadOpen, o => ({ ...o, [t.id]: true }))
    return { text: `Work thread: ${t.title}. New subagents join it.` }
  }).catch(() => ({ text: '/thread: could not switch.' }))

  on('tool.call', { tool: BLOCK_FULL }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '')
    const kind = (KINDS as readonly string[]).includes(str('kind')) ? str('kind') : 'other'
    const who = e.agentId ? (await read($, agents))[e.agentId]?.name ?? '' : ''
    const item = await addBlocker($, { kind, what: short(str('what') || 'Needs you', 200), command: str('command'), agent: who, auto: false })
    $.ui.toast(`Needs you: ${kindLabel(kind)} — ${short(item.what, 60)}`)
    return { result: `Shown to the user under "Blocked on you" as ${item.id}. Call ${CLEAR_FULL} with that id once it is resolved.` }
  })

  on('tool.call', { tool: CLEAR_FULL }, async ($, e) => {
    const id = String((e as unknown as Record<string, unknown>).id ?? '')
    const n = await dropBlocker($, b => b.id === id && !b.auto)
    return { result: n ? `Removed ${id}.` : `No open item ${id}.` }
  })

  on('tool.call', async ($, e, next) => {
    const map0 = await read($, agents)
    let call = e
    const input = e as unknown as Record<string, unknown>
    let renamed = ''
    if (e.tool === 'Agent') {
      // The deck hands out names: the call's `name` if it is free, else the name its brief gives itself ("You are
      // tary-3", "kiki: deploy ..."), else the next in rotation. Held names include ones just handed to parallel
      // calls in the same message, whose spawns are not recorded yet. Every mention of the wanted name in the brief
      // and description becomes the name it got, and the prompt ends saying it, so agent, panel, report and
      // SendMessage agree.
      const given = typeof input.name === 'string' ? input.name.trim() : ''
      const prompt = typeof input.prompt === 'string' ? input.prompt : ''
      const description = typeof input.description === 'string' ? input.description : ''
      const resent = resentName(prompt)
      const wanted = given || resent || claimedName(prompt, description)
      let listed: AgentInfoLike[] = []
      try {
        listed = await $.agent.list()
      } catch {}
      const at = await $.clock.now()
      const names = await read($, registry)
      let name = wanted
      let holder = ''
      await update($, reserved, list => {
        let fresh = list.filter(r => at - r.at < RESERVE_MS)
        // A resent call keeps the name it was given, which only its own reservation holds while no agent has it;
        // otherwise every resend would get a new name and never match the input the permission check approved.
        if (name && resent === name && !heldNames(map0, [], listed, names, at).has(name)) fresh = fresh.filter(r => r.name !== name)
        const held = heldNames(map0, fresh, listed, names, at)
        if (name && held.has(name)) holder = fresh.some(r => r.name === name) ? 'just given to another call' : 'running or finished under 10 minutes ago'
        if (!name || held.has(name)) name = pickName(held, names)
        return [...fresh, { name, at }]
      })
      const fixed = wanted && wanted !== name ? renameIn(prompt, wanted, name) : prompt
      call = {
        ...e,
        name,
        ...(prompt ? { prompt: namedPrompt(fixed, name) } : {}),
        ...(description && wanted && wanted !== name ? { description: renameIn(description, wanted, name) } : {}),
      } as typeof e
      if (name !== given) {
        const why = name === wanted ? 'taken from its brief; put it in `name` next time' : wanted ? `not ${wanted}: that name is ${holder}` : 'the call gave no name'
        renamed = `This subagent is named ${name} (${why}). Call it ${name} and message it as ${name}.`
        if (wanted && name !== wanted) $.ui.toast(`Agent named ${name} (${wanted} was ${holder})`)
      }
    }
    if (e.tool === 'SendMessage' && typeof input.to === 'string') {
      // A name goes to the newest agent given it, by id, so the engine never finds it ambiguous after a reuse.
      const to = input.to.trim()
      const target = /^[a-z][\w-]*$/i.test(to) && !/^a[0-9a-f]{16}$/.test(to) ? newestId(await read($, registry), to) : undefined
      if (target) call = { ...call, to: target } as typeof e
    }
    const id = e.agentId
    if (id && (await read($, agents))[id]) {
      const args = call as unknown as Record<string, unknown>
      const label = actionLabel(e.tool, args)
      const path = editedPath(e.tool, args)
      const at = await $.clock.now()
      await patch($, id, r => ({
        ...markActive(r, at),
        tools: r.tools + 1,
        current: label,
        recent: [...r.recent, label].slice(-5),
        files: path && !r.files.includes(path) ? [...r.files, path] : r.files,
        lastActivity: at,
        stuckAlerted: false,
      }))
    }
    const who = id ? (await read($, agents))[id]?.name ?? '' : ''
    const asks = e.tool === 'AskUserQuestion' ? 'question' : e.tool === 'ExitPlanMode' ? 'plan' : ''
    if (asks && e.tool_use_id) {
      const qs = (call as unknown as { questions?: { question?: string }[] }).questions
      const what = asks === 'plan' ? 'A plan is waiting for your approval' : short(qs?.[0]?.question ?? 'A question is waiting for you', 160)
      await addBlocker($, { id: `ask-${e.tool_use_id}`, kind: asks, what, command: '', agent: who, auto: true })
      try {
        return await next(call)
      } finally {
        await dropBlocker($, b => b.id === `ask-${e.tool_use_id}`)
      }
    }
    try {
      const res = await next(call)
      if (!renamed || (res as { deny?: unknown }).deny !== undefined) return res
      const ctx = (res as { context?: unknown }).context
      return { ...res, context: [...(Array.isArray(ctx) ? ctx : typeof ctx === 'string' ? [ctx] : []), renamed] } as typeof res
    } finally {
      // The call ran (or was refused): a permission prompt for this tool is over.
      await dropBlocker($, b => b.kind === 'permission' && b.id === `perm-${e.tool}${who ? `-${who}` : ''}`)
    }
  })

  on('classic.PermissionRequest', async ($, e, next) => {
    const input = (e.tool_input ?? {}) as Record<string, unknown>
    const who = e.agent_id ? (await read($, agents))[e.agent_id]?.name ?? '' : ''
    await addBlocker($, {
      id: `perm-${e.tool_name}${who ? `-${who}` : ''}`,
      kind: 'permission',
      what: actionLabel(e.tool_name, input),
      command: '',
      agent: who,
      auto: true,
    })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    const id = e.agentId
    if (!id) {
      await dropBlocker($, b => b.kind === 'permission' && !b.agent)
      // Fallback for replies that hand the user commands without flagging them.
      const found = userCommands(e.answer)
      if (found.length) {
        const keep = new Set(found.map(c => commandKey(c.command)))
        await dropBlocker($, b => b.id.startsWith('cmd-') && !keep.has(b.id))
      }
      const flagged = new Set((await read($, blockers)).filter(b => !b.id.startsWith('cmd-')).map(b => b.command.replace(/\s+/g, ' ').trim()))
      for (const c of found) {
        if (flagged.has(c.command.replace(/\s+/g, ' ').trim())) continue
        await addBlocker($, { id: commandKey(c.command), kind: 'command', what: c.what, command: c.command, agent: '', auto: false })
      }
    }
    if (!id || !(await read($, agents))[id]) return result
    const at = await $.clock.now()
    const u = e.usage
    const status = e.reason === 'error' ? 'failed' : e.isAborted ? 'killed' : 'completed'
    await patch($, id, r => ({
      ...r,
      status,
      endedAt: at,
      lastActivity: at,
      current: '',
      model: u?.model ?? r.model,
      tokensIn: r.tokensIn + (u?.input_tokens ?? 0),
      tokensOut: r.tokensOut + (u?.output_tokens ?? 0),
      cacheRead: r.cacheRead + (u?.cache_read_input_tokens ?? 0),
      cacheWrite: r.cacheWrite + (u?.cache_creation_input_tokens ?? 0),
      costUsd: r.costUsd + (u ? costOf(u.model, u) : 0),
      result: short(e.answer, 400),
    }))
    await update($, now, () => at)
    await remember($, id, { endedAt: at })
    const row = (await read($, agents))[id]
    if (row) await alert($, row, at)
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const map = await read($, agents)
    const open = await read($, expanded)
    const at = Math.max(await read($, now), ...Object.values(map).map(r => r.lastActivity))
    const rows = Object.values(map)
    const tlist = await read($, threads)
    const cur = await read($, currentThread)
    const openMap = await read($, threadOpen)
    // Rows whose thread is gone (or never set) show under "Other".
    const known = new Set(tlist.map(t => t.id))
    const threadOf = (r: AgentRow) => (known.has(r.thread) ? r.thread : '')
    const ordered = threadOrder(tlist, map, cur)
    if (rows.some(r => !threadOf(r))) ordered.push({ id: '', title: 'Other', auto: true, createdAt: 0, lastAt: 0, archived: { done: 0, failed: 0, cost: 0 } })
    const archived = tlist.reduce((acc, t) => ({ done: acc.done + t.archived.done, failed: acc.failed + t.archived.failed, cost: acc.cost + t.archived.cost }), { done: 0, failed: 0, cost: 0 })
    const total = rows.reduce((sum, r) => sum + r.costUsd, 0) + archived.cost
    const count = (s: string[], list: AgentRow[] = rows) => list.filter(r => s.includes(r.status)).length
    const summary = (list: AgentRow[], arch: Thread['archived'], usd: number) => [
      count(['running', 'pending', 'waiting'], list) ? `${count(['running', 'pending', 'waiting'], list)} running` : '',
      count(['completed', 'idle'], list) + arch.done ? `${count(['completed', 'idle'], list) + arch.done} done` : '',
      count(['failed', 'killed'], list) + arch.failed ? `${count(['failed', 'killed'], list) + arch.failed} failed` : '',
      money(usd),
    ].filter(Boolean).join(' · ')
    const head = summary(rows, archived, total) || '0 running'
    const blocked = await read($, blockers)
    const ORDER = ['decision', 'access', 'review', 'question', 'plan', 'permission', 'command', 'other', 'waiting']
    const rank = (b: Blocker) => (ORDER.indexOf(b.kind) + 1 || ORDER.length) * 2 + Number(b.auto)
    const needs: Blocker[] = [
      ...[...blocked].sort((a, b) => rank(a) - rank(b) || a.since - b.since),
    ]
    const half = Math.max(6, Math.floor((e.props.scroll?.bodyRows ?? 24) / 2))
    const width = Math.max(24, e.props.bodyColumns ?? 56)
    const fit = (text: string, room: number) => (text.length > room ? `${text.slice(0, Math.max(1, room - 1))}…` : text)
    // Rows never shrink: they are cut whole. Every thread gets its header line first; then open threads fill the rest
    // in order. Running agents take two lines, finished ones one, an open row its details.
    let budget = half - 2
    const cost = (r: AgentRow) =>
      (isLive(r) ? 2 : 1) + (open === r.id ? 4 + r.files.length + (r.result ? 2 : 0) : 0)
    const heads = ordered.slice(0, Math.max(1, budget))
    const hiddenThreads = ordered.length - heads.length
    budget -= heads.length + (hiddenThreads ? 1 : 0)
    const groups = heads.map(t => {
      const mine = rows.filter(r => threadOf(r) === t.id)
      const isOpenThread = openMap[t.id] ?? (t.id === cur || mine.some(isLive))
      const shown: TreeLine[] = []
      let hidden = 0
      if (isOpenThread) {
        for (const line of treeLines(Object.fromEntries(mine.map(r => [r.id, r])))) {
          const need = cost(line.row)
          if (need > budget && !(isLive(line.row) && need <= budget + 2)) {
            hidden++
            continue
          }
          shown.push(line)
          budget -= need
        }
      }
      const usd = mine.reduce((sum, r) => sum + r.costUsd, 0) + t.archived.cost
      return { t, mine, isOpenThread, shown, hidden, stats: summary(mine, t.archived, usd) }
    })
    const color = (r: AgentRow) => {
      const g = glyph(r, at)
      return g === '⚠' ? 'warning' : g === '✓' ? 'success' : g === '✗' || g === '■' ? 'error' : 'claude'
    }

    return (
      <Box flexDirection="column">
       <Box flexDirection="column" height={half} overflow="hidden" flexShrink={0}>
        {rows.length === 0 ? (
          <Text dimColor>No subagents yet. They show here by work thread when one starts.</Text>
        ) : (
          <Text bold>{head}</Text>
        )}
        {groups.map(g => (
          <Box key={`thread-${g.t.id || 'other'}`} flexDirection="column" flexShrink={0}>
            <Box flexDirection="row" flexShrink={0}>
              <Text color={g.t.id === cur ? 'claude' : undefined}>{g.isOpenThread ? '▾ ' : '▸ '}</Text>
              <Button
                key={`thread-btn-${g.t.id || 'other'}`}
                plain
                label={fit(`${g.t.title}${g.stats ? ` · ${g.stats}` : ''}${g.hidden ? ` · +${g.hidden} hidden` : ''}`, width - 3)}
                onPress={() => update($, threadOpen, o => ({ ...o, [g.t.id]: !g.isOpenThread }))}
              />
            </Box>
          {g.shown.map(({ row, lead, cont, subtreeCost }) => {
            const isOpen = open === row.id
            const took = `${row.joinedLate ? '≥' : ''}${elapsed((row.endedAt ?? at) - row.startedAt)}`
            const files = row.files.length ? `${row.files.length} file${row.files.length === 1 ? '' : 's'}` : ''
            const label = row.name ? `${row.name} — ${short(row.description, 44)}` : short(row.description, 56)
            const live = isLive(row)
            const stats = live
              ? [took, `${row.tools} tools`, files, money(subtreeCost), row.current].filter(Boolean).join(' · ')
              : [took, files, money(subtreeCost)].filter(Boolean).join(' · ')
            const room = Math.max(12, width - lead.length - 4)
            const line1 = fit(live ? label : `${label} · ${stats}`, room)
            return (
              <Box key={row.id} flexDirection="column" flexShrink={0}>
                <Box flexDirection="row" flexShrink={0}>
                  <Text dimColor>{`  ${lead}`}</Text>
                  <Text color={color(row)}>{glyph(row, at)} </Text>
                  <Button key={`row-${row.id}`} plain dimColor={!live} label={line1} onPress={() => update($, expanded, cur => (cur === row.id ? null : row.id))} />
                </Box>
                {live && <Text dimColor>{fit(`  ${cont}  ${stats}`, width)}</Text>}
                {isOpen && (
                  <Box flexDirection="column" flexShrink={0}>
                    <Text dimColor wrap="truncate-end">{cont}  {[row.type, row.model.replace(/^claude-/, '')].filter(Boolean).join(' · ')} · {row.tools} tools</Text>
                    <Text wrap="wrap">{cont}  Task: {short(row.prompt.replace(MAY_SPAWN, ''), 200)}</Text>
                    <Text dimColor>
                      {cont}  Tokens: {tokens(row.tokensIn + row.cacheRead + row.cacheWrite)} in · {tokens(row.tokensOut)} out
                    </Text>
                    {row.files.length > 0 && <Text>{cont}  Files changed:</Text>}
                    {row.files.map(f => (
                      <Text key={`${row.id}-${f}`} color="diffAdded" wrap="truncate-start">
                        {cont}    {tail(f)}
                      </Text>
                    ))}
                    {row.recent.length > 0 && <Text dimColor wrap="truncate-end">{cont}  Last: {row.recent.slice(-3).join(' → ')}</Text>}
                    {row.result && <Text wrap="wrap">{cont}  Result: {short(row.result, 300)}</Text>}
                  </Box>
                )}
              </Box>
            )
          })}
          </Box>
        ))}
        {hiddenThreads > 0 && <Text dimColor>+{hiddenThreads} more threads · /thread lists them</Text>}
       </Box>
       <Text bold color={needs.length ? 'warning' : undefined}>
         {needs.length ? `Blocked on you (${needs.length})` : 'Blocked on you'}
       </Text>
       {needs.length === 0 && <Text dimColor>Nothing. Claude can keep going.</Text>}
       {needs.map(b => {
         const lines = b.command.split('\n')
         const first = lines[0] ?? ''
         const more = lines.length > 1 ? ` (+${lines.length - 1} lines)` : ''
         return (
           <Box key={b.id} flexDirection="column" marginTop={1}>
             <Box flexDirection="row" justifyContent="space-between">
               <Text wrap="truncate-end">
                 <Text color="warning" bold>{kindLabel(b.kind)}</Text>
                 {b.agent ? <Text dimColor> · {b.agent}</Text> : null}
               </Text>
               <Text dimColor>{elapsed(at - b.since)} ago</Text>
             </Box>
             <Text wrap="wrap">{b.what}</Text>
             {b.command ? (
               <Text dimColor wrap="truncate-end">
                 $ {first}
                 {more}
               </Text>
             ) : null}
             {!b.auto || b.command ? (
               <Box flexDirection="row" gap={2}>
                 {b.command ? (
                   <Button key={`copy-${b.id}`} label="Copy" onPress={() => void $.ui.copy({ text: `! ${b.command}`, surface: e.surface })} />
                 ) : null}
                 {!b.auto ? (
                   <Button key={`done-${b.id}`} label="Done" onPress={() => void dropBlocker($, x => x.id === b.id)} />
                 ) : null}
               </Box>
             ) : null}
           </Box>
         )
       })}
      </Box>
    )
  })
}
