package main

import (
	"embed"
	"log"
	"os"
	"runtime"
	"slices"
	"time"

	"github.com/anujkaushik1/SpyDB/clickhouse"
	"github.com/anujkaushik1/SpyDB/dynamo"
	"github.com/anujkaushik1/SpyDB/filesdb"
	"github.com/anujkaushik1/SpyDB/mongodb"
	"github.com/anujkaushik1/SpyDB/postgres"
	"github.com/anujkaushik1/SpyDB/redisdb"
	"github.com/anujkaushik1/SpyDB/reopen"
	"github.com/anujkaushik1/SpyDB/share"
	"github.com/anujkaushik1/SpyDB/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// Wails uses Go's `embed` package to embed the frontend files into the binary.
// Any files in the frontend/dist folder will be embedded into the binary and
// made available to the frontend.
// See https://pkg.go.dev/embed for more information.

//go:embed all:frontend/dist
var assets embed.FS

// refreshTabEvent asks the window to reload the open table tab's rows, as
// its ↻ button does: View → Reload (⌘R) in the macOS menu sends it.
const refreshTabEvent = "spydb:refresh-tab"

// closeTabEvent asks the window to close its active tab (asking first when
// it has unsaved edits): File → Close Tab (⌘W) in the macOS menu sends it.
const closeTabEvent = "spydb:close-tab"

// openFilesEvent tells the window that files wait to open
// (filesdb.Service.PendingFiles): the system asked SpyDB to open them.
const openFilesEvent = "spydb:open-files"

func main() {
	keepLog()
	zoom := &ZoomService{} // gets the window below

	// Files the system asked SpyDB to open: on Linux (spydb %F in the
	// .desktop file) and Windows ("Open with" runs SpyDB.exe "file"), they
	// are the arguments; each opening starts its own SpyDB, as New window
	// does. macOS sends them as events instead (below). Arguments that
	// aren't files SpyDB opens are left alone.
	files := &filesdb.Service{}
	files.AddPending(os.Args[1:]...)
	// The connections open when SpyDB quit open again (reopen/), in the
	// window started as usual. A second window (New window) and a window
	// started for files (Open with SpyDB) start without them, and leave
	// the kept list alone.
	reopen.SetEnabled(!slices.Contains(os.Args[1:], newWindowArg) && !files.HasPending())

	// 'Services' is a list of Go struct instances. The frontend can call their
	// exported methods through the generated bindings.
	app := application.New(application.Options{
		Name:        "SpyDB",
		Description: "SpyDB",
		Services: []application.Service{
			application.NewService(&postgres.DBService{}),
			application.NewService(&dynamo.Service{}),
			application.NewService(&clickhouse.Service{}),
			application.NewService(&mongodb.Service{}),
			application.NewService(zoom),
			application.NewService(&ThemeService{}),
			application.NewService(&ShortcutService{}), // the keyboard shortcuts changed (shortcuts.go)
			application.NewService(&redisdb.Service{}), // Redis (redisdb/)
			application.NewService(files),              // CSV, Excel, Parquet, JSON files and DuckDB databases (filesdb/)
			application.NewService(&HistoryService{}),  // the queries you ran (history.go)
			application.NewService(&SessionService{}),  // the tabs to reopen (session.go)
			application.NewService(&MarkService{}),     // each server's colour and Production flag (marks.go)
			application.NewService(&share.Service{}),   // Nearby: send a query to SpyDB on the same network (share/)
			application.NewService(&FileService{}),
			application.NewService(&updater.Service{}),
		},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		Mac: application.MacOptions{
			ApplicationShouldTerminateAfterLastWindowClosed: true,
		},
		// Only for builds with the "server" tag (the app served to a browser,
		// no window). Its 30-second default cut off calls that wait for you,
		// like an AWS sign-in waiting in the browser.
		Server: application.ServerOptions{WriteTimeout: 30 * time.Minute},
	})

	setMenu(app) // macOS: ⌘R reloads the open tab's rows, not the window; the File items (menu_darwin.go)

	// macOS: Finder's Open With → SpyDB (and a file dropped on the Dock
	// icon) arrives as an event, at launch or while SpyDB runs; the
	// window takes the file when it is ready, or now if it is.
	app.Event.OnApplicationEvent(events.Common.ApplicationOpenedWithFile, func(e *application.ApplicationEvent) {
		files.AddPending(e.Context().Filename())
		app.Event.Emit(openFilesEvent)
		if zoom.window != nil {
			zoom.window.Show()
			zoom.window.Focus()
		}
	})

	zoom.window = app.Window.NewWithOptions(windowOptions(runtime.GOOS))

	// Run the application. This blocks until the application has been exited.
	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}

// windowOptions is SpyDB's one window. On macOS the title bar is hidden so
// the frontend's own header (.titlebar) sits under the traffic lights;
// InvisibleTitleBarHeight keeps it draggable. Linux and Windows keep the
// system title bar, and the frontend hides its header there (see main.tsx /
// style.css). Windows draws it dark, as macOS draws its own, to match the
// window.
//
// A pinch on a Mac trackpad magnifies the window around the fingers, as in
// Safari or Chrome, and a pinch back (or ⌘0) returns to 100%: WKWebView does
// it once allowed. WebView2 on Windows has pinch zoom on by default.
func windowOptions(goos string) application.WebviewWindowOptions {
	options := application.WebviewWindowOptions{
		Title:     "SpyDB",
		Width:     1120,
		Height:    720,
		MinWidth:  760, // room for the sidebar plus the editor
		MinHeight: 560,
		Mac: application.MacWindow{
			Appearance:              application.NSAppearanceNameDarkAqua,
			TitleBar:                application.MacTitleBarHiddenInset,
			InvisibleTitleBarHeight: 40,
		},
		Windows: application.WindowsWindow{
			Theme: application.Dark,
		},
		BackgroundColour: application.NewRGB(14, 14, 16),
		URL:              "/",
		Zoom:             startZoom(goos), // Linux and Windows: the zoom from last time (see zoom.go)
	}
	options.Mac.WebviewPreferences.AllowsMagnification.Set(true)
	return options
}
