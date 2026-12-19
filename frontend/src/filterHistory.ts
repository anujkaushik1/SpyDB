// Remember applied conditions, never drafts. A pick replaces one row, so
// the other AND conditions in a multi-filter search stay intact.
export type Condition = { field: string; operator: string; value: string; type?: string }
export type RecentFilter = Condition & { scope: string; at: number }

const KEY = 'spydb.recentFilters.v1'
const MAX_TOTAL = 200
const MAX_PER_TABLE = 20

// In-memory Files workspaces reuse connection numbers after a restart.
// Keep those filters in this window alone.
let temporary: RecentFilter[] = []
const isTemporary = (scope: string) => scope.startsWith('["files|memory#')

function read(scope: string): RecentFilter[] {
  if (isTemporary(scope)) return temporary
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    if (!Array.isArray(rows)) return []
    return rows.filter((r) => r && typeof r.scope === 'string' && typeof r.field === 'string' &&
      typeof r.operator === 'string' && typeof r.value === 'string' &&
      (r.type === undefined || typeof r.type === 'string') && Number.isFinite(r.at))
  } catch { return [] }
}

function write(scope: string, rows: RecentFilter[]) {
  if (isTemporary(scope)) { temporary = rows; return }
  try {
    if (rows.length) localStorage.setItem(KEY, JSON.stringify(rows))
    else localStorage.removeItem(KEY)
  } catch { /* unavailable storage must never prevent Apply */ }
}

export function rememberFilters(scope: string, filters: Condition[]) {
  if (!filters.length) return
  const previous = read(scope)
  const recent: RecentFilter[] = []
  const now = Date.now()
  for (const r of [...filters.map((f) => ({ ...f, scope, at: now })), ...previous]) {
    if (r.scope !== scope || !r.field || r.value.length > 2048) continue
    if (recent.some((f) => f.field === r.field && f.operator === r.operator && f.value === r.value)) continue
    recent.push(r)
    if (recent.length >= MAX_PER_TABLE) break
  }
  write(scope, [...recent, ...previous.filter((r) => r.scope !== scope)].slice(0, MAX_TOTAL))
}

export function recentFilters(scope: string) {
  return read(scope).filter((r) => r.scope === scope)
}

export function clearFilterHistory(scope: string) {
  write(scope, read(scope).filter((r) => r.scope !== scope))
}

export function matchingFilters(rows: RecentFilter[], query: string) {
  const q = query.trim().toLowerCase()
  return rows.filter((r) => !q || r.field.toLowerCase().includes(q) || r.value.toLowerCase().includes(q))
}
