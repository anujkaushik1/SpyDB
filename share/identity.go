// Package share sends a query to SpyDB on another computer on the same
// network, and receives theirs (Nearby in the app).
//
// Each SpyDB runs a small HTTPS server (port 47800, or the next free one)
// and announces itself with mDNS as _spydb._tcp: its ID, name, computer and
// certificate fingerprint. The others list it. A query goes straight to the
// receiver's server as an offer; the receiver accepts (it opens in a new
// query tab, never run) or rejects, and the answer goes back to the
// sender's server. Only the SQL, its engine and a note go across, never a
// password or a connection's details. Only computers on the local network
// (private, link-local or loopback addresses) may connect.
package share

import (
	"context"
	"os"
	"os/exec"
	"os/user"
	"runtime"
	"strings"
	"time"
)

// Person is a SpyDB on the network: who it says it is. Nothing checks a
// name: two people may have the same one, and the ID tells them apart.
type Person struct {
	ID       string `json:"id"`       // random, made once per computer (share.json)
	Name     string `json:"name"`     // "Anuj Kaushik", or "vishal@ubuntu" with no full name set
	Computer string `json:"computer"` // "Anuj's MacBook Pro", "ubuntu", "DESKTOP-7K3J2LQ"
	OS       string `json:"os"`       // darwin, linux or windows
}

// whoAmI reads the name from the system: the user's full name if the
// system has one, else login@computer; the computer's own name (macOS:
// the one in System Settings → General → Sharing).
func whoAmI(id, override string) Person {
	login, full := "", ""
	if u, err := user.Current(); err == nil {
		login = u.Username
		if i := strings.LastIndexByte(login, '\\'); i >= 0 { // Windows: DOMAIN\user
			login = login[i+1:]
		}
		full = strings.TrimSpace(strings.Split(u.Name, ",")[0]) // Linux keeps "Full Name,room,phone,…"
	}
	computer := computerName()
	name := strings.TrimSpace(override)
	switch {
	case name != "":
	case full != "" && full != login:
		name = full
	case login != "":
		name = login + "@" + shortHost(computer)
	default:
		name = computer
	}
	return Person{ID: id, Name: clip(name, 80), Computer: clip(computer, 80), OS: runtime.GOOS}
}

func computerName() string {
	if runtime.GOOS == "darwin" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if out, err := exec.CommandContext(ctx, "scutil", "--get", "ComputerName").Output(); err == nil {
			if name := strings.TrimSpace(string(out)); name != "" {
				return name
			}
		}
	}
	host, err := os.Hostname()
	if err != nil || host == "" {
		return "this computer"
	}
	return strings.TrimSuffix(host, ".local")
}

// shortHost: "ubuntu" of "ubuntu.example.lan".
func shortHost(h string) string {
	if i := strings.IndexByte(h, '.'); i > 0 {
		return h[:i]
	}
	return h
}

// clip cuts s to at most n runes.
func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}
