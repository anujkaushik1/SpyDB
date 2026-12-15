// Which OS the app runs on, for labels: ⌘ and Finder on macOS, Ctrl and
// "folder" on Linux, Ctrl and File Explorer on Windows. The shortcuts
// themselves accept both ⌘ and Ctrl everywhere. No React or Wails imports, so
// the unit tests can load it.

// WebKit reports "MacIntel" on macOS and e.g. "Linux x86_64" on Ubuntu.
export function detectMac(platform: string, userAgent = '') {
  return /mac/i.test(platform) || (!platform && /Macintosh|Mac OS X/i.test(userAgent))
}

// WebView2 (Edge) reports "Win32" on Windows, 64-bit too.
export function detectWindows(platform: string, userAgent = '') {
  return /^win/i.test(platform) || (!platform && /Windows NT/i.test(userAgent))
}

export const isMac = typeof navigator !== 'undefined' && detectMac(navigator.platform ?? '', navigator.userAgent ?? '')
export const isWindows = typeof navigator !== 'undefined' && detectWindows(navigator.platform ?? '', navigator.userAgent ?? '')

// The modifier key's label: "⌘" or "Ctrl".
export const modKey = (mac = isMac) => (mac ? '⌘' : 'Ctrl')

// A shortcut's label: "⌘S" on macOS, "Ctrl+S" elsewhere.
export const shortcut = (key: string, mac = isMac) => (mac ? `⌘${key}` : `Ctrl+${key}`)

// Where "Show in …" opens a file.
export const fileManager = (mac = isMac, windows = isWindows) => (mac ? 'Finder' : windows ? 'File Explorer' : 'folder')

// Where ⌘P's file search (Files) looks: "this Mac", "this PC" or "this computer".
export const thisComputer = (mac = isMac, windows = isWindows) => (mac ? 'this Mac' : windows ? 'this PC' : 'this computer')
