// Triggers (Postgres): how the Triggers panel says when a trigger fires, and
// what a new one starts with. No React or Wails imports, so the unit tests
// can load it.

// The parts of the bindings' Trigger that these use.
export type TriggerLike = {
  name: string
  timing: string // BEFORE, AFTER, INSTEAD OF
  events: string[] | null // INSERT, UPDATE, DELETE, TRUNCATE
  columns: string[] | null // UPDATE OF these
  forEach: string // ROW, STATEMENT
  when: string
  enabled: string // enabled, disabled, replica, always
  constraint: boolean
}

// firesWhen says when a trigger fires, as its CREATE TRIGGER does:
// "AFTER UPDATE OF status", "BEFORE INSERT OR UPDATE".
export function firesWhen(t: TriggerLike): string {
  const events = (t.events ?? []).map((e) => (e === 'UPDATE' && (t.columns ?? []).length > 0 ? `UPDATE OF ${(t.columns ?? []).join(', ')}` : e))
  return `${t.timing} ${events.join(' OR ')}`
}

// level says for what it runs, in words.
export const level = (t: TriggerLike) => (t.forEach === 'ROW' ? 'for each row' : 'once per statement')

// stateLabel is a trigger's state for its pill; "enabled" needs none.
export function stateLabel(t: TriggerLike): string {
  switch (t.enabled) {
    case 'disabled': return 'disabled'
    case 'replica': return 'replication only'
    case 'always': return 'always (replication too)'
  }
  return ''
}

// A name as SQL writes it: as it is when it can be, else in double quotes.
const KEYWORDS = new Set(['user', 'order', 'table', 'select', 'group', 'from', 'where', 'to', 'all', 'end', 'limit', 'check', 'default', 'column', 'primary', 'references', 'when', 'case', 'trigger', 'function'])
export function quoteName(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) && !KEYWORDS.has(name) ? name : `"${name.replace(/"/g, '""')}"`
}

// newTrigger is what a new trigger of schema.table starts with: a function
// (made with it) and the trigger that runs it, after an UPDATE, for each row.
export function newTrigger(schema: string, table: string): { functionSql: string; triggerSql: string } {
  const base = `${table}_after_update`.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^([0-9])/, '_$1').slice(0, 55)
  const fn = `${quoteName(schema)}.${quoteName(base)}`
  return {
    functionSql: `CREATE FUNCTION ${fn}() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- NEW is the row after the change; OLD is the row before it (UPDATE and DELETE).
  -- For example: PERFORM pg_notify('${base}', row_to_json(NEW)::text);
  RETURN NEW;
END
$$;`,
    triggerSql: `CREATE TRIGGER ${quoteName(base)}
AFTER UPDATE ON ${quoteName(schema)}.${quoteName(table)}
FOR EACH ROW
EXECUTE FUNCTION ${fn}();`,
  }
}

// changeVerb is the confirm button's word for a change.
export function changeVerb(action: string): string {
  switch (action) {
    case 'enable': return 'Enable'
    case 'disable': return 'Disable'
    case 'drop': return 'Delete trigger'
    case 'create': return 'Create trigger'
    case 'edit-function': return 'Save function'
    default: return 'Save trigger'
  }
}
