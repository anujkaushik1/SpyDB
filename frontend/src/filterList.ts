// The value of an "in" or "not in" filter is a list: values separated by
// commas, which the engine splits (inlist.Split in Go). A value with a
// comma in it goes in double quotes, with a quote inside it doubled.
export const LIST_OPERATORS = new Set(['in', 'not_in'])

// linesAsList turns pasted text with several lines (a column copied from a
// spreadsheet) or tab-separated cells (a row of one) into one list. Text
// without a line break or a tab comes back as it is, so an ordinary paste
// changes nothing.
export function linesAsList(text: string): string {
  if (!/[\t\r\n]/.test(text)) return text
  return text.split(/[\t\r\n]+/).map((v) => v.trim()).filter((v) => v !== '').map(quoted).join(', ')
}

// quoted puts a value in double quotes when the split would otherwise read
// it wrong: a comma inside it, or a quote at its start.
const quoted = (v: string) => (/,/.test(v) || /^["']/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
