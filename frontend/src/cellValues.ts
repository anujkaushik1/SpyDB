// How a grid cell shows a Postgres text value (and the class that colours it).

// undefined: a field the document (a DynamoDB item) hasn't got.
export function cellClass(value: string | null | undefined, category: string) {
  if (value === null) return 'cell-null'
  if (value === undefined) return 'cell-absent'
  if (category === 'bool') return value === 't' || value === 'true' ? 'cell-bool-true' : 'cell-bool-false'
  return `cell-${category}`
}

// Text-format booleans arrive as "t" / "f".
export function cellText(value: string, category: string) {
  if (category === 'bool') return value === 't' ? 'true' : value === 'f' ? 'false' : value
  return value
}

// The most of a value a grid cell draws, and its tooltip shows: the rest is
// cut and marked with "…". Laying out megabytes of text in cells froze the
// window (a table of PDFs as base64). The value itself stays whole: editing,
// copying, the JSON view and saving use all of it. 1,000 characters fill a
// column dragged far wider than any screen.
export const CELL_TEXT_MAX = 1000

export function clipText(text: string, max = CELL_TEXT_MAX): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}
