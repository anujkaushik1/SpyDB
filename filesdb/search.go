package filesdb

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Search this Mac / PC (⌘P in Files): data files anywhere on the computer,
// by name and folder. On a Mac, Spotlight's index answers (mdfind: what
// Finder searches with). Elsewhere, and on a Mac without Spotlight, SpyDB
// keeps an index of its own: the disks walked once in the background, in
// parallel, system and hidden folders left out, data files only; a search
// is then a scan of that list in memory. It is walked again when older
// than indexMaxAge.

// FoundFile is one file a search found.
type FoundFile struct {
	Path     string `json:"path"`
	Name     string `json:"name"`
	Folder   string `json:"folder"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"` // Unix milliseconds
}

// FileSearch is what SearchFiles found, and how.
type FileSearch struct {
	Files    []FoundFile `json:"files"`
	Source   string      `json:"source"`   // "spotlight" or "index"
	Indexing bool        `json:"indexing"` // the index is still being built: more may come
	Indexed  int         `json:"indexed"`  // data files in the index so far
}

const (
	maxFound    = 60
	indexMaxAge = 10 * time.Minute
)

// searchKinds: the kinds a search lists (FileKind's, less the too general
// ones: .txt, .db, .gz).
var searchKinds = map[string]bool{".csv": true, ".tsv": true, ".tab": true, ".psv": true, ".parquet": true, ".pq": true,
	".json": true, ".jsonl": true, ".ndjson": true, ".xlsx": true, ".xlsm": true, ".duckdb": true, ".ddb": true}

// skipAnywhere: folders never walked, at any depth (any case): tools' own
// files, where no one keeps data to open.
var skipAnywhere = map[string]bool{
	"node_modules": true, "__pycache__": true, "site-packages": true, "venv": true,
	"library": true, // macOS: ~/Library and /Library, the apps' own data
	"appdata": true, // Windows: C:\Users\<name>\AppData, the same
}

// skipAtRoot: a system's own folders, skipped only at the top of a disk,
// so that a project's own "lib" or "tmp" folder is still searched.
var skipAtRoot = map[string]bool{
	"proc": true, "sys": true, "dev": true, "run": true, "snap": true, "usr": true, "bin": true, "sbin": true,
	"lib": true, "lib32": true, "lib64": true, "libx32": true, "boot": true, "etc": true, "var": true,
	"tmp": true, "lost+found": true, "srv": true, // Linux
	"applications": true, "system": true, "private": true, "cores": true, "volumes": true, // macOS
	"windows": true, "program files": true, "program files (x86)": true, "programdata": true, "$recycle.bin": true,
	"system volume information": true, "recovery": true, "$windows.~bt": true, "$windows.~ws": true, "perflogs": true, // Windows
}

type fileIndex struct {
	mu       sync.Mutex
	files    []indexed
	building bool
	built    time.Time
	count    atomic.Int64
}

type indexed struct {
	path  string
	lower string // the path in lower case, for matching
}

var index fileIndex

// SearchFiles finds data files whose path holds every word of query, in
// any order (on a Mac, from Spotlight: whose name does). An empty query
// finds nothing.
func (s *Service) SearchFiles(query string) (FileSearch, error) {
	if !s.CanSearchFiles() {
		return FileSearch{}, errors.New("The browser build doesn't search the server's disks: type the file's full path instead.")
	}
	words := strings.Fields(strings.ToLower(query))
	spot := runtime.GOOS == "darwin" && os.Getenv(rootsEnv) == ""
	if len(words) == 0 && spot {
		return FileSearch{Files: []FoundFile{}, Source: "spotlight"}, nil
	}
	if spot {
		if found, err := spotlight(words); err == nil {
			return FileSearch{Files: found, Source: "spotlight"}, nil
		}
	}
	index.refresh()
	if len(words) == 0 {
		return FileSearch{Files: []FoundFile{}, Source: "index", Indexing: index.isBuilding(), Indexed: int(index.count.Load())}, nil
	}
	index.mu.Lock()
	files := index.files
	building := index.building
	index.mu.Unlock()
	return FileSearch{Files: rank(matchIndex(files, words), words), Source: "index", Indexing: building, Indexed: int(index.count.Load())}, nil
}

// rootsEnv: folders to search instead of the whole computer (the system's
// list separator between them). It turns search on in the browser build
// too (the end-to-end tests: their own folder), and on a Mac uses the index,
// not Spotlight.
const rootsEnv = "SPYDB_SEARCH_ROOTS"

// CanSearchFiles: ⌘P can search files here. The desktop app can; the
// browser build only with SPYDB_SEARCH_ROOTS set.
func (s *Service) CanSearchFiles() bool { return canSearch || os.Getenv(rootsEnv) != "" }

// spotlight asks Spotlight (mdfind) for files named with every word, and
// keeps the data files. (Spotlight can't match a folder: kMDItemPath isn't
// searchable. The kinds are checked here, not in the query: a long OR in
// the query makes it several times slower.)
func spotlight(words []string) ([]FoundFile, error) {
	if len(words) == 0 {
		return []FoundFile{}, nil
	}
	terms := make([]string, len(words))
	for i, w := range words {
		terms[i] = `kMDItemFSName == "*` + mdEscape(w) + `*"cd`
	}
	q := strings.Join(terms, " && ")
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "mdfind", "-0", q)
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	var paths []string
	sc := bufio.NewScanner(out)
	sc.Buffer(make([]byte, 64*1024), 1<<20)
	sc.Split(func(data []byte, atEOF bool) (int, []byte, error) {
		if i := bytes.IndexByte(data, 0); i >= 0 {
			return i + 1, data[:i], nil
		}
		if atEOF && len(data) > 0 {
			return len(data), data, nil
		}
		return 0, nil, nil
	})
	for seen := 0; sc.Scan() && seen < 20000 && len(paths) < 2000; seen++ {
		if p := sc.Text(); p != "" && searchKinds[strings.ToLower(filepath.Ext(p))] && !hiddenPath(p) {
			paths = append(paths, p)
		}
	}
	cancel()
	cmd.Wait()
	if ctx.Err() == context.DeadlineExceeded && len(paths) == 0 {
		return nil, ctx.Err()
	}
	items := make([]indexed, len(paths))
	for i, p := range paths {
		items[i] = indexed{path: p, lower: strings.ToLower(p)}
	}
	return rank(items, words), nil
}

// mdEscape keeps a word literal in an mdfind query: no quotes, no wildcards.
func mdEscape(w string) string {
	return strings.NewReplacer(`\`, `\\`, `"`, `\"`, `*`, `\*`, `?`, `\?`).Replace(w)
}

// hiddenPath: a path through a hidden folder (.git, .cache, …) or a
// skipped one (Library, node_modules, …): left out of a search.
func hiddenPath(p string) bool {
	for _, part := range strings.Split(filepath.ToSlash(filepath.Dir(p)), "/") {
		if part != "" && (strings.HasPrefix(part, ".") || skipAnywhere[strings.ToLower(part)]) {
			return true
		}
	}
	return false
}

func matchIndex(files []indexed, words []string) []indexed {
	var out []indexed
	for _, f := range files {
		ok := true
		for _, w := range words {
			if !strings.Contains(f.lower, w) {
				ok = false
				break
			}
		}
		if ok {
			out = append(out, f)
		}
	}
	return out
}

// rank orders matches: every word in the file's name first, then a name
// starting with the first word, then the newest; at most maxFound, each
// with its size and date. Only the best maxStat by name are looked at on
// disk, so that a short word matching half the disk stays fast.
func rank(items []indexed, words []string) []FoundFile {
	const maxStat = 400
	type scored struct {
		it    indexed
		score int
		f     FoundFile
	}
	list := make([]scored, 0, len(items))
	for _, it := range items {
		lname := strings.ToLower(filepath.Base(it.path))
		score := 0
		inName := len(words) > 0
		for _, w := range words {
			if !strings.Contains(lname, w) {
				inName = false
			}
		}
		if inName {
			score += 2
		}
		if len(words) > 0 && strings.HasPrefix(lname, words[0]) {
			score++
		}
		list = append(list, scored{it: it, score: score})
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].score > list[j].score })
	if len(list) > maxStat {
		list = list[:maxStat]
	}
	kept := list[:0]
	for _, c := range list {
		st, err := os.Stat(c.it.path)
		if err != nil || st.IsDir() {
			continue
		}
		c.f = FoundFile{Path: c.it.path, Name: filepath.Base(c.it.path), Folder: filepath.Dir(c.it.path), Size: st.Size(), Modified: st.ModTime().UnixMilli()}
		kept = append(kept, c)
	}
	sort.SliceStable(kept, func(i, j int) bool {
		if kept[i].score != kept[j].score {
			return kept[i].score > kept[j].score
		}
		return kept[i].f.Modified > kept[j].f.Modified
	})
	out := make([]FoundFile, 0, min(len(kept), maxFound))
	for i := 0; i < len(kept) && i < maxFound; i++ {
		out = append(out, kept[i].f)
	}
	return out
}

func (x *fileIndex) isBuilding() bool {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.building
}

// refresh starts a walk when there is no index or it is old; searches meanwhile see what was found so far.
func (x *fileIndex) refresh() {
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.building || (!x.built.IsZero() && time.Since(x.built) < indexMaxAge) {
		return
	}
	x.building = true
	fresh := x.built.IsZero()
	go x.build(fresh, searchRoots())
}

// build walks every root with a pool of workers. A first build shows its
// files as they come; a later one replaces the old list when done.
func (x *fileIndex) build(fresh bool, roots []string) {
	var (
		mu    sync.Mutex
		found []indexed
		wg    sync.WaitGroup
	)
	var count atomic.Int64
	dirs := make(chan string, 4096)
	var pending sync.WaitGroup
	add := func(d string) {
		pending.Add(1)
		select {
		case dirs <- d:
		default:
			go func() { dirs <- d }() // never block a worker on a full queue
		}
	}
	top := map[string]bool{}
	for _, r := range roots {
		top[r] = true
	}
	workers := max(4, runtime.NumCPU()*2)
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for d := range dirs {
				entries, err := os.ReadDir(d)
				if err == nil {
					var mine []indexed
					for _, e := range entries {
						name := e.Name()
						if strings.HasPrefix(name, ".") {
							continue
						}
						if e.IsDir() {
							lower := strings.ToLower(name)
							if !skipAnywhere[lower] && !(top[d] && skipAtRoot[lower]) {
								add(filepath.Join(d, name))
							}
							continue
						}
						if e.Type()&fs.ModeSymlink != 0 {
							continue
						}
						if searchKinds[strings.ToLower(filepath.Ext(name))] {
							p := filepath.Join(d, name)
							mine = append(mine, indexed{path: p, lower: strings.ToLower(p)})
						}
					}
					if len(mine) > 0 {
						mu.Lock()
						found = append(found, mine...)
						if fresh {
							snapshot := found
							x.mu.Lock()
							x.files = snapshot
							x.mu.Unlock()
						}
						mu.Unlock()
						if n := count.Add(int64(len(mine))); fresh {
							x.count.Store(n)
						}
					}
				}
				pending.Done()
			}
		}()
	}
	for _, r := range roots {
		add(r)
	}
	pending.Wait()
	close(dirs)
	wg.Wait()
	x.mu.Lock()
	x.files = found
	x.count.Store(count.Load())
	x.built = time.Now()
	x.building = false
	x.mu.Unlock()
}

// searchRoots: where the walk starts (SPYDB_SEARCH_ROOTS, when set). Linux: / (the system's folders are
// skipped by name). macOS without Spotlight: the home folder and other
// disks. Windows: each fixed disk (search_windows.go).
func searchRoots() []string {
	if list := os.Getenv(rootsEnv); list != "" {
		var roots []string
		for _, r := range filepath.SplitList(list) {
			if abs, err := filepath.Abs(r); err == nil {
				roots = append(roots, abs)
			}
		}
		return roots
	}
	switch runtime.GOOS {
	case "windows":
		return windowsDrives()
	case "darwin":
		roots := []string{}
		if home, err := os.UserHomeDir(); err == nil {
			roots = append(roots, home)
		}
		if vols, err := os.ReadDir("/Volumes"); err == nil {
			for _, v := range vols {
				if p := filepath.Join("/Volumes", v.Name()); v.IsDir() && !isSymlink(p) {
					roots = append(roots, p)
				}
			}
		}
		return roots
	}
	return []string{"/"}
}

func isSymlink(p string) bool {
	st, err := os.Lstat(p)
	return err == nil && st.Mode()&fs.ModeSymlink != 0
}
