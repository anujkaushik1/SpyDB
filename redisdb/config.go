// Package redisdb is SpyDB's Redis: connect (with an optional SSH tunnel),
// browse keys with SCAN, read and change them by type with checks against
// what was loaded, a command console, and a Monitor. Redis Cluster isn't
// supported yet.
package redisdb

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
)

// Config is a Redis server and how to reach it.
type Config struct {
	Host     string    `json:"host"`
	Port     int       `json:"port"`
	Username string    `json:"username"` // an ACL user (Redis 6+); "" for the default user
	Password string    `json:"password"`
	DB       int       `json:"db"` // the database number to open (0–15 by default)
	SSH      SSHConfig `json:"ssh"`
}

// SSHConfig is an SSH server Redis is reached through (Redis seen from that
// server: Host is often "localhost" or a private address then).
type SSHConfig struct {
	Enabled       bool   `json:"enabled"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`
	Password      string `json:"password"`      // or
	KeyFile       string `json:"keyFile"`       // a private key file ("" tries ~/.ssh/id_ed25519, id_ecdsa, id_rsa and the SSH agent)
	KeyPassphrase string `json:"keyPassphrase"` // for a key file with a passphrase
}

var defaultConfig = Config{Host: "localhost", Port: 6379, SSH: SSHConfig{Port: 22}}

func (c Config) validate() error {
	if strings.TrimSpace(c.Host) == "" {
		return errors.New("Enter the Redis host.")
	}
	if c.Port <= 0 || c.Port > 65535 {
		return errors.New("The port must be between 1 and 65535.")
	}
	if c.DB < 0 || c.DB > 10000 {
		return errors.New("The database number must be 0 or more.")
	}
	if c.SSH.Enabled {
		if strings.TrimSpace(c.SSH.Host) == "" || strings.TrimSpace(c.SSH.User) == "" {
			return errors.New("Enter the SSH server and its user.")
		}
		if c.SSH.Port <= 0 || c.SSH.Port > 65535 {
			return errors.New("The SSH port must be between 1 and 65535.")
		}
	}
	return nil
}

// newID is a random id for saved connections.
func newID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
