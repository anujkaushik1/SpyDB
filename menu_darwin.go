//go:build darwin && !ios && !server

package main

import "github.com/wailsapp/wails/v3/pkg/application"

// setMenu puts up Wails' default macOS menu bar with these changes:
//
//   - View → Reload (⌘R) asks the window to reload the open table tab's rows
//     (refreshTabEvent) instead of reloading the whole page, which closed
//     every tab and went back to "Open a table". Force Reload (⇧⌘R), the
//     same page reload, is left out.
//   - File starts with New Window (⇧⌘N), Import SQL File… (⌘O), Copy
//     Connection String and Copy Connection String with Password. Each one
//     asks the window to do it (fileActionEvent), for the database on
//     screen, as the rail's More menu does. The page also catches ⇧⌘N and
//     ⌘O; it does one action once when the key and the menu both fire.
//   - File → Close (⌘W), which closed the whole window, is Close Tab: it asks
//     the window to close its active tab (closeTabEvent), as in a browser.
//     Close Window moves to ⇧⌘W.
//
// Everything else (zoom, Edit, Window…) is as it was.
func setMenu(app *application.App) {
	menu := application.DefaultApplicationMenu()
	if reload := menu.FindByLabel("Reload"); reload != nil {
		reload.OnClick(func(*application.Context) { app.Event.Emit(refreshTabEvent) })
	}
	if force := menu.FindByLabel("Force Reload"); force != nil {
		menu.RemoveMenuItem(force)
	}
	if file := menu.FindByRole(application.FileMenu); file != nil && file.GetSubmenu() != nil {
		file.GetSubmenu().Prepend(fileMenuItems(app))
		if closer := file.GetSubmenu().FindByLabel("Close"); closer != nil {
			closer.SetLabel("Close Tab").SetAccelerator("CmdOrCtrl+W").
				OnClick(func(*application.Context) { app.Event.Emit(closeTabEvent) })
			file.GetSubmenu().Add("Close Window").SetAccelerator("CmdOrCtrl+Shift+W").OnClick(func(*application.Context) {
				if w := app.Window.Current(); w != nil {
					w.Close()
				}
			})
		}
	}
	app.Menu.Set(menu)
}

// fileMenuItems are SpyDB's items at the top of the File menu, before
// Close Window.
func fileMenuItems(app *application.App) *application.Menu {
	items := application.NewMenu()
	add := func(label, accelerator, action string) {
		item := items.Add(label).OnClick(func(*application.Context) { app.Event.Emit(fileActionEvent, action) })
		if accelerator != "" {
			item.SetAccelerator(accelerator)
		}
	}
	add("New Window", "CmdOrCtrl+Shift+N", actionNewWindow)
	add("Import SQL File…", "CmdOrCtrl+O", actionImportSQL)
	items.AddSeparator()
	add("Copy Connection String", "", actionCopyConnection)
	add("Copy Connection String with Password", "", actionCopyPassword)
	items.AddSeparator()
	return items
}
