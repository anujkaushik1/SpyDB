// Redis keys on screen: the key tree (by ":"), types, TTLs, JSON values.
// No React or Wails imports, so the unit tests can load it.

export type KeyLike = { name: string; type: string; ttlMs: number }

// A node of the key tree: a folder (a name part shared by several keys,
// "user:" in user:1 and user:2) or a key.
export type TreeNode = { label: string; path: string; key?: KeyLike; children: TreeNode[]; count: number }

// keyTree groups keys by ":" into folders, folders first, then A to Z. A
// folder with one key in it shows the key itself (no folder of one).
export function keyTree(keys: KeyLike[], sep = ':'): TreeNode[] {
  const root: TreeNode = { label: '', path: '', children: [], count: 0 }
  for (const k of keys) {
    const parts = k.name.split(sep)
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join(sep) + sep
      let child = node.children.find((c) => !c.key && c.path === path)
      if (!child) { child = { label: parts[i] + sep, path, children: [], count: 0 }; node.children.push(child) }
      child.count++
      node = child
    }
    node.children.push({ label: parts[parts.length - 1] || k.name, path: k.name, key: k, children: [], count: 1 })
  }
  const tidy = (n: TreeNode): TreeNode => {
    let children = n.children.map(tidy).map((c) => (!c.key && c.children.length === 1 && c.children[0].key ? { ...c.children[0], label: c.children[0].key!.name.slice(n.path.length) } : c))
    children = children.sort((a, b) => Number(!!a.key) - Number(!!b.key) || a.label.localeCompare(b.label, undefined, { numeric: true }))
    return { ...n, children }
  }
  return tidy(root).children
}

export const TYPE_LABEL: Record<string, string> = { string: 'STR', hash: 'HASH', list: 'LIST', set: 'SET', zset: 'ZSET', stream: 'STREAM' }

// ttlText: "no expiry", "45s", "3m 12s", "2h 5m", "4d 3h".
export function ttlText(ms: number): string {
  if (ms < 0) return 'no expiry'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

// parseTTL reads an expiry as typed: "90" or "90s", "15m", "2h", "7d" (or
// "none" / empty for no expiry); null when it isn't one.
export function parseTTL(text: string): number | null | 'none' {
  const t = text.trim().toLowerCase()
  if (t === '' || t === 'none' || t === 'no expiry') return 'none'
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|d)?$/.exec(t)
  if (!m) return null
  const n = Number(m[1]) * ({ s: 1000, sec: 1000, m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[m[2] ?? 's']
  return n > 0 ? Math.round(n) : null
}

// prettyJSON is a JSON object or array text indented, or null when the text isn't one.
export function prettyJSON(text: string): string | null {
  const t = text.trim()
  if (!(t.startsWith('{') && t.endsWith('}')) && !(t.startsWith('[') && t.endsWith(']'))) return null
  try {
    return JSON.stringify(JSON.parse(t), null, 2)
  } catch {
    return null
  }
}

// bytesText: 512 → "512 B", 2048 → "2.0 kB".
export function bytesText(n: number): string {
  if (n < 0) return '—'
  const units = ['B', 'kB', 'MB', 'GB']
  let v = n, u = 0
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++ }
  return `${v.toFixed(u === 0 ? 0 : 1)} ${units[u]}`
}

// redisLabel: a connection as the sidebar lists it.
export function redisLabel(c: { host: string; port: number; username?: string; db?: number; ssh?: { enabled: boolean; host: string } }): string {
  const user = c.username ? `${c.username}@` : ''
  const via = c.ssh?.enabled && c.ssh.host ? ` via ${c.ssh.host}` : ''
  return `${user}${c.host}:${c.port}${c.db ? `/${c.db}` : ''}${via}`
}

export type CommandStatLike = { name: string; calls: number; usec: number }
export type BusyCommand = { name: string; calls: number; usec: number; avg: number; share: number }

// What each Monitor sample itself sends (redisdb/monitor.go): not the
// application's work, so it is taken out of the busiest commands.
export const MONITOR_OWN = ['INFO', 'SLOWLOG GET', 'CLIENT ID', 'CLIENT LIST']

// busiestCommands: the commands that took Redis's time between two samples
// (INFO commandstats, which only grow until a restart or CONFIG RESETSTAT:
// a counter that went down counts as 0). ownCalls is how many Monitor
// samples ran in between: their own calls (MONITOR_OWN, one of each per
// sample) are taken out, with their share of the time at the command's
// average. A command left with no calls is left out. Top 15 by time.
export function busiestCommands(first: CommandStatLike[], last: CommandStatLike[], ownCalls: number): BusyCommand[] {
  const before = new Map(first.map((c) => [c.name, c]))
  const rows = last.map((c) => {
    const f = before.get(c.name)
    let usec = f && c.usec >= f.usec ? c.usec - f.usec : 0
    let calls = f && c.calls >= f.calls ? c.calls - f.calls : 0
    if (MONITOR_OWN.includes(c.name) && calls > 0) {
      const own = Math.min(calls, ownCalls)
      usec -= Math.round((usec * own) / calls)
      calls -= own
    }
    return { name: c.name, usec, calls, avg: calls > 0 ? usec / calls : 0, share: 0 }
  }).filter((r) => r.calls > 0)
  const total = rows.reduce((s, r) => s + r.usec, 0)
  return rows.sort((a, b) => b.usec - a.usec || b.calls - a.calls).slice(0, 15).map((r) => ({ ...r, share: total > 0 ? (r.usec * 100) / total : 0 }))
}
