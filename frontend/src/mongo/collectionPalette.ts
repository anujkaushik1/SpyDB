// ⌘P for MongoDB: a collection in any database the user may use, not only
// the one the sidebar shows. No React or Wails imports, so the unit tests
// can load it.

import type { SchemaInfo, TableInfo } from '../../bindings/github.com/anujkaushik1/SpyDB/postgres'

// A collection as the bindings give it (CollectionInfo).
export type CollectionLike = { name: string; kind: string; count?: number | null }
// One database's collections, as ListAllCollections gives them.
export type DatabaseCollectionsLike = { database: string; collections: CollectionLike[] | null; error: string }

// MongoDB's own collections (system.views, system.profile…): not offered.
const internal = (name: string) => name.startsWith('system.')

const asTable = (database: string, c: CollectionLike): TableInfo => ({
  schema: database, name: c.name, kind: c.kind === 'view' ? 'view' : 'table',
  qualifiedName: `${database}.${c.name}`, estimatedRows: c.count ?? null,
} as TableInfo)

// otherDatabases are the databases other than the sidebar's that could be
// listed, A to Z, each with its collections (system.* left out).
export function otherDatabases(current: string, all: DatabaseCollectionsLike[] | null): { database: string; collections: CollectionLike[] }[] {
  return (all ?? []).filter((d) => d.database !== current && !d.error)
    .map((d) => ({ database: d.database, collections: (d.collections ?? []).filter((c) => !internal(c.name)) }))
}

// paletteGroups is what ⌘P lists: the sidebar's database first, with the
// counts the sidebar has, then each other database, A to Z. Until every
// database is listed (all is null), only the sidebar's.
export function paletteGroups(current: string, currentCollections: CollectionLike[] | null, all: DatabaseCollectionsLike[] | null): SchemaInfo[] {
  const groups: SchemaInfo[] = [{
    name: current,
    tables: (currentCollections ?? []).filter((c) => !internal(c.name)).map((c) => asTable(current, c)),
  } as SchemaInfo]
  for (const d of otherDatabases(current, all)) groups.push({ name: d.database, tables: d.collections.map((c) => asTable(d.database, c)) } as SchemaInfo)
  return groups
}

export type Elsewhere = { database: string; name: string; kind: string }

// elsewhereMatches is the sidebar filter's "In other databases": the other
// databases' collections whose name (or "database.name") has the query,
// those whose name starts with it first, then A to Z; at most max.
export function elsewhereMatches(others: { database: string; collections: CollectionLike[] }[], query: string, max = 100): Elsewhere[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const scored: { hit: Elsewhere; score: number }[] = []
  for (const d of others) {
    for (const c of d.collections) {
      const name = c.name.toLowerCase()
      const score = name.startsWith(q) ? 0 : name.includes(q) ? 1 : `${d.database}.${name}`.toLowerCase().includes(q) ? 2 : -1
      if (score >= 0) scored.push({ hit: { database: d.database, name: c.name, kind: c.kind }, score })
    }
  }
  return scored.sort((a, b) => a.score - b.score || a.hit.name.localeCompare(b.hit.name) || a.hit.database.localeCompare(b.hit.database))
    .slice(0, max).map((s) => s.hit)
}

// paletteNote is the palette's line under the list: what is still on its way,
// or which databases couldn't be listed.
export function paletteNote(all: DatabaseCollectionsLike[] | null, loading: boolean, error: string | null): string {
  if (loading && !all) return 'Listing the other databases…'
  if (error) return `Only this database: ${error}`
  const refused = (all ?? []).filter((d) => d.error).map((d) => d.database)
  if (refused.length === 0) return ''
  const named = refused.slice(0, 3).join(', ') + (refused.length > 3 ? ` and ${refused.length - 3} more` : '')
  return `Couldn’t list ${named}`
}

// collectionTabId is a collection tab's id: with its database, so orders of
// two databases are two tabs (a database name can't hold a dot).
export const collectionTabId = (workspace: string, database: string, collection: string) =>
  `${workspace}|collection:${database}.${collection}`
