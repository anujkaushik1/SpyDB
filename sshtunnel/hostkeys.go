package sshtunnel

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// The server's host key is checked: it must match ~/.ssh/known_hosts, or the
// one SpyDB kept the first time it met that server (ssh-known_hosts in its
// settings folder). A server never seen is trusted and kept; one whose key
// changed is refused (that can be a server put in the middle).
const spydbKnownHosts = "ssh-known_hosts"

var knownMu sync.Mutex

// KnownHostsPath is SpyDB's own known_hosts file (for the tests).
func KnownHostsPath() (string, error) { return appdata.Path(spydbKnownHosts) }

func signInError(err error) string {
	var kerr *knownhosts.KeyError
	if errors.As(err, &kerr) && len(kerr.Want) > 0 {
		return "the server's host key changed since it was last seen. That can mean another server is in the middle: check with whoever runs it before you connect (then remove its line from ~/.ssh/known_hosts or SpyDB's ssh-known_hosts)."
	}
	if strings.Contains(err.Error(), "unable to authenticate") {
		return "the server refused the sign-in (user, password or key)."
	}
	return strings.TrimSuffix(err.Error(), ".") + "."
}

// authMethods is how SpyDB signs in: the password, the key file, or (with
// neither) the default keys in ~/.ssh and the SSH agent.
func authMethods(cfg Config) ([]ssh.AuthMethod, func()) {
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
	keyFile := strings.TrimSpace(cfg.KeyFile)
	var signers []ssh.Signer
	keyFiles := []string{keyFile}
	if keyFile == "" && cfg.Password == "" {
		home, _ := os.UserHomeDir()
		keyFiles = []string{filepath.Join(home, ".ssh", "id_ed25519"), filepath.Join(home, ".ssh", "id_ecdsa"), filepath.Join(home, ".ssh", "id_rsa")}
	}
	for _, f := range keyFiles {
		if f == "" {
			continue
		}
		data, err := os.ReadFile(ExpandHome(f))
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
	if keyFile == "" && cfg.Password == "" {
		if sock := os.Getenv("SSH_AUTH_SOCK"); sock != "" {
			if conn, err := net.Dial("unix", sock); err == nil {
				out = append(out, ssh.PublicKeysCallback(agent.NewClient(conn).Signers))
				closeAgent = func() { conn.Close() }
			}
		}
	}
	return out, closeAgent
}

// ExpandHome turns a leading ~/ (or ~\ on Windows) into the home folder, as
// a shell would: key and certificate paths are often typed so.
func ExpandHome(p string) string {
	p = strings.TrimSpace(p)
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
