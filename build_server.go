//go:build server

package main

// desktopBuild is false in the server build (served to a browser, for the
// end-to-end tests): it has no windows and no native dialogs.
const desktopBuild = false
