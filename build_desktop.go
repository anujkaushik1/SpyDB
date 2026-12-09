//go:build !server

package main

// desktopBuild is true in the desktop app: it has windows and native
// dialogs. The server build (build_server.go) has none.
const desktopBuild = true
