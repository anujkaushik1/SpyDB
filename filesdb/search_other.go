//go:build !windows

package filesdb

func windowsDrives() []string { return nil }
