// The File actions in the end-to-end tests: the rail's More menu (New
// window, Import SQL file…, Copy connection string) and the SQL files to
// import. The server build has no native dialog, so the page picks a SQL
// file with its own file input (.sql-file-input); the tests set the file
// there as a person picks it in the dialog (setFiles).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// SQL files in a temporary folder of their own: name → text (a string, or
// bytes as they are). Always latin1.sql (not UTF-8) and huge.sql (one byte
// over 20 MB). remove() deletes the folder.
export function sqlFiles(files) {
  const dir = mkdtempSync(join(tmpdir(), 'spydb-e2e-sql-'))
  const all = {
    ...files,
    'latin1.sql': Buffer.from([...Buffer.from("SELECT 'caf"), 0xe9, 0x27]),
    'huge.sql': Buffer.alloc(20 * 1024 * 1024 + 1, 0x20),
  }
  const paths = {}
  for (const [name, data] of Object.entries(all)) {
    paths[name] = join(dir, name)
    writeFileSync(paths[name], data)
  }
  return { paths, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

// A UTF-8 file that starts with a byte order mark, as some Windows editors write it.
export const withBOM = (text) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])

export const appToast = `document.querySelector('.app-toast')?.innerText ?? ''`

// Opens the rail's More menu; its items: label, off or not, and the note under it.
export async function moreMenu(p) {
  await p.click(`document.querySelector('.rail-more')`)
  await p.waitFor(`document.querySelector('.row-menu')`)
  return p.evaluate(`[...document.querySelectorAll('.row-menu button')].map((b) => ({ label: b.firstChild?.textContent.trim(), disabled: b.disabled, note: b.nextElementSibling?.classList.contains('row-menu-note') ? b.nextElementSibling.innerText : '' }))`)
}

// Clicks an item of the open menu.
export const pick = (p, label) => p.click(`[...document.querySelectorAll('.row-menu button')].find((b) => b.firstChild?.textContent.trim() === ${JSON.stringify(label)})`)

// Waits until no message shows, so that the next one is a new one.
export const noToast = (p) => p.waitFor(`!document.querySelector('.app-toast')`, 6000)

// Import SQL file… from the More menu, then the file picked in the page's file input.
export async function importSqlFile(p, path) {
  await moreMenu(p)
  await pick(p, 'Import SQL file…')
  await p.setFiles('.sql-file-input', [path])
}

// The text in the shown tab's editor.
export const editorText = `(() => { const el = [...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelector('.cm-content'); return el?.cmTile?.view?.state.doc.toString() ?? el?.innerText ?? null })()`
