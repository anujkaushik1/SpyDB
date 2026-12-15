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
//   - The keys of Reload, New Window, Import SQL File… and Close Tab follow
//     the Keyboard shortcuts panel (shortcuts.go, applyMenuShortcuts).
//   - File → Close (⌘W), which closed the whole window, is Close Tab: it asks
//     the window to close its active tab (closeTabEvent), as in a browser.
//     Close Window moves to ⇧⌘W.
//
// Everything else (zoom, Edit, Window…) is as it was.
func setMenu(app *application.App) {
	menu := application.DefaultApplicationMenu()
	// The items whose keys the Keyboard shortcuts panel can change (shortcuts.ts ids), with their defaults.
	keyed := map[string]keyedItem{}
	if reload := menu.FindByLabel("Reload"); reload != nil {
		reload.OnClick(func(*application.Context) { app.Event.Emit(refreshTabEvent) })
		keyed["refresh"] = keyedItem{reload, "Mod+R"}
	}
	if force := menu.FindByLabel("Force Reload"); force != nil {
		menu.RemoveMenuItem(force)
	}
	if file := menu.FindByRole(application.FileMenu); file != nil && file.GetSubmenu() != nil {
		file.GetSubmenu().Prepend(fileMenuItems(app))
		for id, label := range map[string]string{"newWindow": "New Window", "importSql": "Import SQL File…"} {
			if item := file.GetSubmenu().FindByLabel(label); item != nil {
				keyed[id] = keyedItem{item, map[string]string{"newWindow": "Mod+Shift+N", "importSql": "Mod+O"}[id]}
			}
		}
		if closer := file.GetSubmenu().FindByLabel("Close"); closer != nil {
			closer.SetLabel("Close Tab").SetAccelerator("CmdOrCtrl+W").
				OnClick(func(*application.Context) { app.Event.Emit(closeTabEvent) })
			keyed["closeTab"] = keyedItem{closer, "Mod+W"}
			file.GetSubmenu().Add("Close Window").SetAccelerator("CmdOrCtrl+Shift+W").OnClick(func(*application.Context) {
				if w := app.Window.Current(); w != nil {
					w.Close()
				}
			})
		}
	}
	// The keys kept from the Keyboard shortcuts panel, now and on each change there.
	apply := func(changed map[string]string) {
		for id, k := range keyed {
			combo, ok := changed[id]
			if !ok {
				combo = k.def
			}
			if combo == "" {
				k.item.RemoveAccelerator()
			} else {
				k.item.SetAccelerator(accelerator(combo))
			}
		}
	}
	apply(readShortcuts())
	applyMenuShortcuts = func(changed map[string]string) { application.InvokeSync(func() { apply(changed) }) }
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

// keyedItem is a menu item whose key the Keyboard shortcuts panel can change, with its default key.
type keyedItem struct {
	item *application.MenuItem
	def  string
}
