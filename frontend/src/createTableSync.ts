import type { NewColumn, NewForeignKey, NewTable } from '../bindings/github.com/anujkaushik1/SpyDB/postgres'

// The New table dialog keeps a form and the SQL in step, both ways
// (CreateTableDialog.tsx). The pure parts live here: which message the
// footer shows, and how a table read from the SQL (DBService.ReadCreateTable)
// takes the place of the form's rows without a change of their React keys.

// Which side changed last. After a form change Go writes the SQL again; after
// a SQL change SpyDB reads the SQL and updates the form, and the SQL text stays
// as typed.
export type Source = 'form' | 'sql'

// What the parser said about the SQL: its message and where the problem starts (1-based).
export type ParseProblem = { message: string; line: number; column: number }

export type Keyed<T> = T & { key: number }
export type Column = Keyed<NewColumn>
export type ForeignKey = Keyed<NewForeignKey> & { refCols: string[] } // refCols: the pointed-at table's columns, once read
export type Unique = { key: number; columns: string[] }
export type Check = { key: number; text: string }
export type FormRows = { columns: Column[]; uniques: Unique[]; checks: Check[]; fks: ForeignKey[] }

// A table the SQL can point at (from the sidebar's list).
export type KnownTable = { schema: string; name: string }

// The footer's message: the parser's, with where, when the SQL was edited last
// and does not read; otherwise what the form still needs (or null when nothing).
export function problemText(source: Source, parse: ParseProblem | null, form: string | null): string | null {
  if (source === 'sql' && parse) {
    const where = parse.line > 0 ? ` Line ${parse.line}, column ${parse.column}.` : ''
    return parse.message + where
  }
  return form
}

// The parsed rows take the place of the form's, row by row: row i keeps the
// key of the old row i, so React keeps its inputs (no flicker, no lost focus);
// rows past the old count get new keys.
export function mergeKeyed<T extends object>(rows: Keyed<T>[], parsed: T[], nextKey: () => number): Keyed<T>[] {
  return parsed.map((p, i) => ({ ...p, key: i < rows.length ? rows[i].key : nextKey() }))
}

// What the dialog knows of a table a foreign key can point at, once read
// (DBService.DescribeTable): its columns, and its primary key.
export type Described = { cols: string[]; pk: string[] }
export type Lookup = (schema: string, table: string) => Described | undefined

// A foreign key read from the SQL keeps the columns the SQL named. When the
// SQL names none (REFERENCES orders), Postgres uses the primary key of that
// table, so the form picks it too, if the table was read. The chips are the
// columns of the table when it was read; else those of the old row when it
// pointed at the same table; else empty, and the dialog reads the table.
export function mergeForeignKeys(rows: ForeignKey[], parsed: NewForeignKey[], nextKey: () => number, lookup: Lookup = () => undefined): ForeignKey[] {
  return parsed.map((p, i) => {
    const old = i < rows.length ? rows[i] : null
    const same = old !== null && old.refSchema === p.refSchema && old.refTable === p.refTable
    const known = p.refTable ? lookup(p.refSchema, p.refTable) : undefined
    const named = p.refColumns ?? []
    return {
      ...p,
      columns: p.columns ?? [],
      refColumns: named.length > 0 ? named : known?.pk ?? [],
      key: old?.key ?? nextKey(),
      refCols: known?.cols ?? (same ? old.refCols : []),
    }
  })
}

// The SQL named a table without a schema (REFERENCES orders): the schema of
// a known table of that name, the form's own schema first, then public, then
// any. "" when no known table has the name (the SQL stays as typed either way).
export function resolveRefSchema(fk: NewForeignKey, tables: KnownTable[], ownSchema: string): string {
  if (fk.refSchema) return fk.refSchema
  const named = tables.filter((t) => t.name === fk.refTable)
  const pick = named.find((t) => t.schema === ownSchema) ?? named.find((t) => t.schema === 'public') ?? named[0]
  return pick?.schema ?? ''
}

// The whole form from a parsed table, keys kept by position.
export function mergeParsed(rows: FormRows, parsed: NewTable, nextKey: () => number, tables: KnownTable[], ownSchema: string, lookup?: Lookup): FormRows {
  const fks = (parsed.foreignKeys ?? []).map((fk) => ({ ...fk, refSchema: resolveRefSchema(fk, tables, ownSchema) }))
  return {
    columns: mergeKeyed(rows.columns, parsed.columns ?? [], nextKey),
    uniques: mergeKeyed(rows.uniques, (parsed.uniques ?? []).map((u) => ({ columns: u ?? [] })), nextKey),
    checks: mergeKeyed(rows.checks, (parsed.checks ?? []).map((text) => ({ text })), nextKey),
    fks: mergeForeignKeys(rows.fks, fks, nextKey, lookup),
  }
}

// Create table waits until Go has answered for what is on the screen: the
// form checked (CreateTableSQL) and, after an edit in the SQL, the SQL read
// (ReadCreateTable). Until then the form can be one edit behind the SQL, and
// Create table would make the older table.
export function upToDate(source: Source, spec: string, checkedSpec: string, sql: string, readSql: string | null): boolean {
  return checkedSpec === spec && (source === 'form' || readSql === sql)
}
