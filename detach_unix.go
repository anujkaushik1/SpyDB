//go:build !windows

package main

import "syscall"

// detachedAttrs: the new SpyDB gets a session of its own (Setsid), so it
// does not close when this one, or the terminal that started this one,
// closes.
func detachedAttrs() []*syscall.SysProcAttr {
	return []*syscall.SysProcAttr{{Setsid: true}}
}
