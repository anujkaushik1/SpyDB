// A colour and a Production flag for each server (Go's MarkService,
// marks.json). One mark covers every database, login and saved connection
// on a server, so its key is the engine and the server only. No React or
// Wails imports, so the unit tests can load it.

export type MarkColour = 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'purple' | 'pink'
export type ConnMark = { colour: string; production: boolean } // colour: a MarkColour, or '' for none
export type Marks = Record<string, ConnMark>

export const NO_MARK: ConnMark = { colour: '', production: false }

// The colours, in the picker's order. Each reads on a dark and a light theme.
export const MARK_COLOURS: { id: MarkColour; label: string; hex: string }[] = [
  { id: 'red', label: 'Red', hex: '#ef4444' },
  { id: 'orange', label: 'Orange', hex: '#f97316' },
  { id: 'yellow', label: 'Yellow', hex: '#eab308' },
  { id: 'green', label: 'Green', hex: '#22c55e' },
  { id: 'teal', label: 'Teal', hex: '#14b8a6' },
  { id: 'blue', label: 'Blue', hex: '#3b82f6' },
  { id: 'purple', label: 'Purple', hex: '#a855f7' },
  { id: 'pink', label: 'Pink', hex: '#ec4899' },
]

// The colour a mark shows in: its own, or red for a production server
// with none; null when it has neither.
export function markHex(mark: ConnMark | undefined): string | null {
  if (!mark) return null
  const own = MARK_COLOURS.find((c) => c.id === mark.colour)
  if (own) return own.hex
  return mark.production ? MARK_COLOURS[0].hex : null
}

export const isMarked = (mark: ConnMark | undefined) => !!mark && (mark.production || !!mark.colour)

// A host as typed and as each driver reports it: trimmed, lower case (a
// host name is the same in any case). An IPv6 address keeps its colons.
const host = (h: string) => h.trim().toLowerCase() || 'localhost'
const port = (p: number, fallback: number) => (Number.isFinite(p) && p > 0 ? p : fallback)
const via = (sshHost: string) => (sshHost.trim() ? `@${sshHost.trim().toLowerCase()}` : '')

// Each engine's key. The connect forms and the connected screens make the
// same key from what each has (a form's host and port; ConnectionInfo).
export const markKeys = {
  // Through an SSH tunnel, the tunnel's host is part of the key (as for
  // Redis): "localhost" on its far side is another server than this one.
  postgres: (h: string, p: number, sshHost = '') => `postgres|${host(h)}:${port(p, 5432)}${via(sshHost)}`,
  clickhouse: (h: string, p: number, sshHost = '') => `clickhouse|${host(h)}:${port(p, 8123)}${via(sshHost)}`,
  // MongoDB: the hosts as mongoTarget lists them ("a:27017,b:27017").
  mongo: (hosts: string) => `mongo|${hosts.trim().toLowerCase()}`,
  // Redis through an SSH tunnel is a server on the tunnel's far side: the
  // tunnel's host is part of the key, as "localhost" there is another server.
  redis: (h: string, p: number, sshHost = '') => `redis|${host(h)}:${port(p, 6379)}${via(sshHost)}`,
  // DynamoDB: the AWS profile (or saved keys) signed in with.
  dynamo: (profile: string) => `dynamo|${profile}`,
}

// The tunnel host in a ConnectionInfo's ssh ("user@host" or "user@host:port"; Redis, Postgres, ClickHouse).
export const sshHostOf = (ssh: string) => (ssh ? ssh.slice(ssh.lastIndexOf('@') + 1).replace(/:\d+$/, '') : '')

// What a mark says, for a title or a screen reader: "Production · Red".
export function markText(mark: ConnMark | undefined): string {
  if (!isMarked(mark)) return 'No mark'
  const colour = MARK_COLOURS.find((c) => c.id === mark!.colour)?.label
  return [mark!.production ? 'Production' : '', colour ?? ''].filter(Boolean).join(' · ')
}
