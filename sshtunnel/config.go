// Package sshtunnel reaches a database through an SSH server, as `ssh -L`
// does but without a local port: each database connection is a channel the
// SSH server opens to the database's host and port. The database needn't be
// reachable from this computer, only from the SSH server. Postgres,
// ClickHouse and Redis use it.
package sshtunnel

import (
	"errors"
	"strings"
)

// Config is an SSH server a database is reached through. The database's
// host is then as that server sees it: often "localhost" or a private
// address.
type Config struct {
	Enabled       bool   `json:"enabled"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`
	Password      string `json:"password"`      // or
	KeyFile       string `json:"keyFile"`       // a private key file ("" tries ~/.ssh/id_ed25519, id_ecdsa, id_rsa and the SSH agent)
	KeyPassphrase string `json:"keyPassphrase"` // for a key file with a passphrase
}

// DefaultPort is SSH's port, for a saved connection from before the tunnel
// (its port is 0).
const DefaultPort = 22

// Validate checks an enabled tunnel names a server and a user. A disabled
// one is always valid, whatever its fields hold.
func (c Config) Validate() error {
	if !c.Enabled {
		return nil
	}
	if strings.TrimSpace(c.Host) == "" || strings.TrimSpace(c.User) == "" {
		return errors.New("Enter the SSH server and its user.")
	}
	if c.Port < 0 || c.Port > 65535 {
		return errors.New("The SSH port must be between 1 and 65535.")
	}
	return nil
}

// Via is "user@host" of an enabled tunnel, or "" without one. The screens
// show it ("via bastion") and the mark keys use its host.
func (c Config) Via() string {
	if !c.Enabled {
		return ""
	}
	return strings.TrimSpace(c.User) + "@" + strings.TrimSpace(c.Host)
}

// Same says whether two tunnels reach the same far side: off for both, or
// the same server, port and user. "localhost:5432" through two servers is
// two databases.
func (c Config) Same(o Config) bool {
	if !c.Enabled || !o.Enabled {
		return c.Enabled == o.Enabled
	}
	return strings.EqualFold(strings.TrimSpace(c.Host), strings.TrimSpace(o.Host)) &&
		c.port() == o.port() && strings.TrimSpace(c.User) == strings.TrimSpace(o.User)
}

func (c Config) port() int {
	if c.Port == 0 {
		return DefaultPort
	}
	return c.Port
}
