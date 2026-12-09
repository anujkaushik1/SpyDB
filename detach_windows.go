//go:build windows

package main

import "syscall"

const (
	createNewProcessGroup  = 0x00000200
	createBreakawayFromJob = 0x01000000
)

// detachedAttrs: the new SpyDB gets a process group of its own, outside the
// job (if any) that this one is in, so it does not close when this one
// closes. A job that does not let a process leave it gets the second try,
// in the job. The window is not hidden: it is SpyDB's window.
func detachedAttrs() []*syscall.SysProcAttr {
	return []*syscall.SysProcAttr{
		{CreationFlags: createNewProcessGroup | createBreakawayFromJob},
		{CreationFlags: createNewProcessGroup},
	}
}
