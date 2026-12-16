// Nearby (Go's share/): the words and small sums its screens use. No React
// or Wails imports, so the unit tests can load it.

export type NearbyPerson = { id: string; name: string; computer: string; os: string }
export type SendStatus = 'sending' | 'waiting' | 'accepted' | 'rejected' | 'expired' | 'failed'
export type Sent = { offerId: string; to: NearbyPerson; status: SendStatus; error: string; at: number; preview: string }

// "AK" of "Anuj Kaushik", "VI" of "vishal@ubuntu", "?" of "".
export function initials(name: string): string {
  const words = name.replace(/@.*$/, '').split(/[\s._-]+/).filter((w) => /\p{L}|\p{N}/u.test(w))
  if (words.length === 0) return '?'
  const first = [...words[0]]
  if (words.length === 1) return (first[0] + (first[1] ?? '')).toUpperCase()
  return ([...words[0]][0] + [...words[words.length - 1]][0]).toUpperCase()
}

// A hue (0–359) for a person's avatar: the same ID always gets the same colour.
export function hue(id: string): number {
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return h % 360
}

export const OS_LABEL: Record<string, string> = { darwin: 'macOS', linux: 'Linux', windows: 'Windows' }
export const osLabel = (os: string) => OS_LABEL[os] ?? os

// The second line under a name: the computer, unless the name already
// says it ("vishal@ubuntu"), then the OS.
export function personDetail(p: NearbyPerson): string {
  const showComputer = p.computer && !p.name.toLowerCase().endsWith(`@${p.computer.toLowerCase()}`)
  return [showComputer ? p.computer : '', osLabel(p.os)].filter(Boolean).join(' · ')
}

// The first name, for short sentences: "Vishal accepted", "vishal accepted".
export function firstName(name: string): string {
  const base = name.replace(/@.*$/, '').trim()
  return base.split(/\s+/)[0] || name
}

export const lineCount = (sql: string) => (sql.trim() ? sql.trim().split('\n').length : 0)

// The first lines of a query, for a card: at most `lines` lines, each cut
// at `width` characters, with "…" when something was left out.
export function preview(sql: string, lines = 4, width = 120): string {
  const all = sql.trim().split('\n')
  const shown = all.slice(0, lines).map((l) => (l.length > width ? `${l.slice(0, width - 1)}…` : l))
  if (all.length > lines) shown.push('…')
  return shown.join('\n')
}

export const ENGINE_LABEL: Record<string, string> = { postgres: 'PostgreSQL', clickhouse: 'ClickHouse', duckdb: 'Files (DuckDB)' }

// The words for a send's status, and its tone for the pill.
export function statusText(s: Sent): { text: string; tone: 'busy' | 'wait' | 'ok' | 'muted' | 'bad' } {
  switch (s.status) {
    case 'sending': return { text: 'Sending…', tone: 'busy' }
    case 'waiting': return { text: 'Waiting for an answer', tone: 'wait' }
    case 'accepted': return { text: 'Accepted', tone: 'ok' }
    case 'rejected': return { text: 'Declined', tone: 'muted' }
    case 'expired': return { text: 'No answer', tone: 'muted' }
    case 'failed': return { text: s.error || 'Not sent', tone: 'bad' }
  }
}

// "just now", "2 min ago", for the cards.
export function since(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  return `${Math.round(m / 60)} h ago`
}

// "Send to Vishal", "Send to 3 people".
export function sendLabel(people: NearbyPerson[]): string {
  if (people.length === 0) return 'Send'
  if (people.length === 1) return `Send to ${firstName(people[0].name)}`
  return `Send to ${people.length} people`
}
