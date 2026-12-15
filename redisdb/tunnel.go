package redisdb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// The SSH tunnel: SpyDB signs in to the SSH server and asks it to open each
// connection to Redis (as `ssh -L` does), so Redis needn't be reachable from
// this computer.

// The server's host key is checked: it must match ~/.ssh/known_hosts, or the
// one SpyDB kept the first time it met that server (ssh-known_hosts in its
// settings folder). A server never seen is trusted and kept; one whose key
// changed is refused (that can be a server put in the middle).
const spydbKnownHosts = "ssh-known_hosts"

var knownMu sync.Mutex

// sshDial signs in to the SSH server of cfg. newKey is the fingerprint of a
// host key met for the first time, "" when it was known. A new key is kept
// only once the sign-in worked: a wrong password keeps nothing.
func sshDial(ctx context.Context, cfg SSHConfig) (client *ssh.Client, newKey string, err error) {
	auth, closeAgent := sshAuth(cfg)
	defer closeAgent()
	if len(auth) == 0 {
		return nil, "", errors.New("SSH: enter a password or a key file (no key in ~/.ssh and no SSH agent).")
	}
	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	var keep func() error // keeps a new host key
	conf := &ssh.ClientConfig{
		User:    cfg.User,
		Auth:    auth,
		Timeout: 10 * time.Second,
		HostKeyCallback: func(host string, remote net.Addr, key ssh.PublicKey) error {
			fresh, err := checkHostKey(host, remote, key)
			if fresh {
				newKey = fingerprint(key)
				keep = func() error { return keepHostKey(host, key) }
			}
			return err
		},
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, "", fmt.Errorf("SSH: couldn't reach %s: %w", addr, err)
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	c, chans, reqs, err := ssh.NewClientConn(conn, addr, conf)
	if err != nil {
		conn.Close()
		return nil, "", fmt.Errorf("SSH: %w", sshError(err))
	}
	_ = conn.SetDeadline(time.Time{})
	client = ssh.NewClient(c, chans, reqs)
	if keep != nil {
		if err := keep(); err != nil {
			client.Close()
			return nil, "", fmt.Errorf("SSH: couldn't keep the server's host key: %w", err)
		}
	}
	return client, newKey, nil
}

func sshError(err error) error {
	var kerr *knownhosts.KeyError
	if errors.As(err, &kerr) && len(kerr.Want) > 0 {
		return errors.New("the server's host key changed since it was last seen. That can mean another server is in the middle: check with whoever runs it before you connect (then remove its line from ~/.ssh/known_hosts or SpyDB's ssh-known_hosts)")
	}
	if bytes.Contains([]byte(err.Error()), []byte("unable to authenticate")) {
		return errors.New("the server refused the sign-in (user, password or key)")
	}
	return err
}

// sshAuth is how SpyDB signs in: the password, the key file, or (with
// neither) the default keys in ~/.ssh and the SSH agent.
func sshAuth(cfg SSHConfig) ([]ssh.AuthMethod, func()) {
	var out []ssh.AuthMethod
	closeAgent := func() {}
	if cfg.Password != "" {
		out = append(out, ssh.Password(cfg.Password), ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
			answers := make([]string, len(questions))
			for i := range answers {
				answers[i] = cfg.Password
			}
			return answers, nil
		}))
	}
	var signers []ssh.Signer
	keyFiles := []string{cfg.KeyFile}
	if cfg.KeyFile == "" && cfg.Password == "" {
		home, _ := os.UserHomeDir()
		keyFiles = []string{filepath.Join(home, ".ssh", "id_ed25519"), filepath.Join(home, ".ssh", "id_ecdsa"), filepath.Join(home, ".ssh", "id_rsa")}
	}
	for _, f := range keyFiles {
		if f == "" {
			continue
		}
		data, err := os.ReadFile(expandHome(f))
		if err != nil {
			continue
		}
		var signer ssh.Signer
		if cfg.KeyPassphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase(data, []byte(cfg.KeyPassphrase))
		} else {
			signer, err = ssh.ParsePrivateKey(data)
		}
		if err == nil {
			signers = append(signers, signer)
		}
	}
	if len(signers) > 0 {
		out = append(out, ssh.PublicKeys(signers...))
	}
	if cfg.KeyFile == "" && cfg.Password == "" {
		if sock := os.Getenv("SSH_AUTH_SOCK"); sock != "" {
			if conn, err := net.Dial("unix", sock); err == nil {
				out = append(out, ssh.PublicKeysCallback(agent.NewClient(conn).Signers))
				closeAgent = func() { conn.Close() }
			}
		}
	}
	return out, closeAgent
}

func expandHome(p string) string {
	if len(p) > 1 && p[0] == '~' && (p[1] == '/' || p[1] == '\\') {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

// checkHostKey checks a host key against ~/.ssh/known_hosts and SpyDB's own
// file; fresh says it was never seen (keepHostKey keeps it).
func checkHostKey(host string, remote net.Addr, key ssh.PublicKey) (fresh bool, err error) {
	knownMu.Lock()
	defer knownMu.Unlock()
	own, err := appdata.Path(spydbKnownHosts)
	if err != nil {
		return false, err
	}
	var files []string
	if home, err := os.UserHomeDir(); err == nil {
		if _, err := os.Stat(filepath.Join(home, ".ssh", "known_hosts")); err == nil {
			files = append(files, filepath.Join(home, ".ssh", "known_hosts"))
		}
	}
	if _, err := os.Stat(own); err == nil {
		files = append(files, own)
	}
	if len(files) > 0 {
		check, err := knownhosts.New(files...)
		if err != nil {
			return false, err
		}
		err = check(host, remote, key)
		var kerr *knownhosts.KeyError
		if err == nil {
			return false, nil
		}
		if !errors.As(err, &kerr) || len(kerr.Want) > 0 {
			return false, err // a changed key, or a damaged file
		}
	}
	return true, nil
}

// keepHostKey adds a host key met for the first time to SpyDB's own file
// (once: two connections at the same moment don't add it twice).
func keepHostKey(host string, key ssh.PublicKey) error {
	knownMu.Lock()
	defer knownMu.Unlock()
	own, err := appdata.Path(spydbKnownHosts)
	if err != nil {
		return err
	}
	if _, err := os.Stat(own); err == nil {
		if check, err := knownhosts.New(own); err == nil && check(host, &net.TCPAddr{}, key) == nil {
			return nil
		}
	}
	line := knownhosts.Line([]string{knownhosts.Normalize(host)}, key)
	if err := os.MkdirAll(filepath.Dir(own), 0o700); err != nil { // a first run: the settings folder isn't there yet
		return err
	}
	f, err := os.OpenFile(own, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(line + "\n")
	return err
}

// fingerprint is a key as `ssh-keygen -l` shows it: SHA256:….
func fingerprint(key ssh.PublicKey) string {
	sum := sha256.Sum256(key.Marshal())
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
}

// knownHostsPathForTest is SpyDB's own known_hosts file (for the tests).
func knownHostsPathForTest() (string, error) { return appdata.Path(spydbKnownHosts) }

// deadlineConn is a connection through the SSH tunnel with time limits: an
// SSH channel has none of its own, so a limit that passes closes the
// connection (the read or write waiting on it then fails), as a socket's
// deadline would end it. go-redis sets one before each command.
type deadlineConn struct {
	net.Conn
	mu    sync.Mutex
	timer *time.Timer
}

func (c *deadlineConn) SetDeadline(t time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	if !t.IsZero() {
		c.timer = time.AfterFunc(time.Until(t), func() { c.Conn.Close() })
	}
	return nil
}
func (c *deadlineConn) SetReadDeadline(t time.Time) error  { return c.SetDeadline(t) }
func (c *deadlineConn) SetWriteDeadline(t time.Time) error { return c.SetDeadline(t) }
func (c *deadlineConn) Close() error {
	c.mu.Lock()
	if c.timer != nil {
		c.timer.Stop()
	}
	c.mu.Unlock()
	return c.Conn.Close()
}
