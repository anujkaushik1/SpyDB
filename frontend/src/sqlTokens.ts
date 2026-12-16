// SQL as tokens, for the checks that read a query's shape (dangerous.ts,
// indexHints.ts): words, quoted names and single characters, each at its
// parentheses depth. Comments go; a string literal or a $$ body becomes ''.
// No React or Wails imports, so the unit tests can load it.

export type Token = { text: string; upper: string; quoted: boolean; depth: number }

// Words, quoted names and single characters, at their parentheses depth.
// Comments and string literals are dropped (a string never names a table).
export function tokens(sql: string): Token[] {
  const out: Token[] = []
  let depth = 0
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    const next = sql[i + 1]
    if (/\s/.test(c)) { i++; continue }
    if (c === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      continue
    }
    if (c === '/' && next === '*') {
      let nest = 1
      i += 2
      while (i < sql.length && nest > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { nest++; i += 2 }
        else if (sql[i] === '*' && sql[i + 1] === '/') { nest--; i += 2 }
        else i++
      }
      continue
    }
    if (c === "'") {
      i++
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2
        else if (sql[i] === '\\' && sql[i + 1] !== undefined) i += 2 // ClickHouse escapes with a backslash
        else if (sql[i] === "'") { i++; break }
        else i++
      }
      out.push({ text: "''", upper: "''", quoted: false, depth })
      continue
    }
    if (c === '$' && /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i, i + 64))) {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64))![0]
      const end = sql.indexOf(tag, i + tag.length)
      i = end < 0 ? sql.length : end + tag.length
      out.push({ text: "''", upper: "''", quoted: false, depth })
      continue
    }
    if (c === '"' || c === '`') {
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === c && sql[j + 1] === c) j += 2
        else if (sql[j] === c) { j++; break }
        else j++
      }
      const text = sql.slice(i, j)
      out.push({ text, upper: text, quoted: true, depth })
      i = j
      continue
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1
      while (j < sql.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[j])) j++
      const text = sql.slice(i, j)
      out.push({ text, upper: text.toUpperCase(), quoted: false, depth })
      i = j
      continue
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1
      while (j < sql.length && /[0-9.eE]/.test(sql[j])) j++
      const text = sql.slice(i, j)
      out.push({ text, upper: text, quoted: false, depth })
      i = j
      continue
    }
    if (c === '(') { out.push({ text: c, upper: c, quoted: false, depth }); depth++; i++; continue }
    if (c === ')') { depth = Math.max(0, depth - 1); out.push({ text: c, upper: c, quoted: false, depth }); i++; continue }
    out.push({ text: c, upper: c, quoted: false, depth })
    i++
  }
  return out
}

// A quoted name without its quotes; a plain one as written. (Postgres folds
// plain names to lower case, but to_regclass gets the written name.)
export const unquote = (t: Token) => (t.quoted ? t.text.slice(1, -1).split(t.text[0] + t.text[0]).join(t.text[0]) : t.text)

export const isWord = (t: Token | undefined, ...words: string[]) => !!t && !t.quoted && words.includes(t.upper)
export const isName = (t: Token | undefined) => !!t && (t.quoted || /^[A-Za-z_\u0080-\uffff]/.test(t.text))

