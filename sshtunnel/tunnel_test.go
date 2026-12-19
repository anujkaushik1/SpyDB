package sshtunnel_test

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/anujkaushik1/SpyDB/sshtunnel"
	"github.com/anujkaushik1/SpyDB/sshtunnel/sshtest"
)

func isolate(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	t.Setenv("SSH_AUTH_SOCK", "")
}

// echo is a line echo server: what a database behind the tunnel would be.
func echo(t *testing.T) string {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); io.Copy(c, c) }()
		}
	}()
	return ln.Addr().String()
}

func roundTrip(t *testing.T, c net.Conn, text string) {
	t.Helper()
	if _, err := c.Write([]byte(text + "\n")); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(c).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != text {
		t.Fatalf("echo: %q %v", line, err)
	}
}

func cfgFor(s *sshtest.Server, password string) sshtunnel.Config {
	return sshtunnel.Config{Enabled: true, Host: s.Host, Port: s.Port, User: "tunnel", Password: password}
}

func TestDialThroughAndRemoteAddr(t *testing.T) {
	isolate(t)
	target := echo(t)
	srv := sshtest.Start(t, "tunnel", "secret", nil)
	tun, err := sshtunnel.Open(context.Background(), cfgFor(srv, "secret"))
	if err != nil {
		t.Fatal(err)
	}
	defer tun.Close()
	if !strings.HasPrefix(tun.NewHostKey(), "SHA256:") {
		t.Fatalf("first sign-in: new host key %q", tun.NewHostKey())
	}
	c, err := tun.DialContext(context.Background(), "tcp", target)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	roundTrip(t, c, "hello")
	// pgx's cancel request dials RemoteAddr again: it must be the address dialled, not 0.0.0.0:0.
	if c.RemoteAddr().String() != target || c.RemoteAddr().Network() != "tcp" {
		t.Fatalf("remote address %s/%s, want %s", c.RemoteAddr().Network(), c.RemoteAddr(), target)
	}
	// Known now: a second sign-in meets no new key.
	tun2, err := sshtunnel.Open(context.Background(), cfgFor(srv, "secret"))
	if err != nil {
		t.Fatal(err)
	}
	defer tun2.Close()
	if tun2.NewHostKey() != "" {
		t.Fatalf("second sign-in: new host key %q", tun2.NewHostKey())
	}
}

func TestDeadlineEndsTheConnection(t *testing.T) {
	isolate(t)
	target := echo(t)
	srv := sshtest.Start(t, "tunnel", "secret", nil)
	tun, err := sshtunnel.Open(context.Background(), cfgFor(srv, "secret"))
	if err != nil {
		t.Fatal(err)
	}
	defer tun.Close()
	c, err := tun.DialContext(context.Background(), "tcp", target)
	if err != nil {
		t.Fatal(err)
	}
	// A deadline set and cleared again leaves the connection as it was.
	c.SetDeadline(time.Now().Add(50 * time.Millisecond))
	c.SetDeadline(time.Time{})
	time.Sleep(100 * time.Millisecond)
	roundTrip(t, c, "still here")
	// One that passes ends a read waiting on it.
	c.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	start := time.Now()
	if _, err := c.Read(make([]byte, 1)); err == nil {
		t.Fatal("a read past its deadline returned")
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("the deadline didn't end the read in time")
	}
}

func TestRefusedAndWrongPassword(t *testing.T) {
	isolate(t)
	srv := sshtest.Start(t, "tunnel", "secret", nil)
	if _, err := sshtunnel.Open(context.Background(), cfgFor(srv, "nope")); err == nil || !strings.Contains(err.Error(), "refused the sign-in") {
		t.Fatalf("wrong password: %v", err)
	}
	if path, _ := sshtunnel.KnownHostsPath(); fileHas(path, "ssh-ed25519") {
		t.Fatal("a failed sign-in kept the host key")
	}
	tun, err := sshtunnel.Open(context.Background(), cfgFor(srv, "secret"))
	if err != nil {
		t.Fatal(err)
	}
	defer tun.Close()
	// Nothing listens there: the SSH server says so, and the error is the tunnel's.
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	closed := ln.Addr().String()
	ln.Close()
	_, err = tun.DialContext(context.Background(), "tcp", closed)
	var te *sshtunnel.Error
	if !errors.As(err, &te) || !strings.Contains(err.Error(), "couldn't reach "+closed) {
		t.Fatalf("closed port: %v", err)
	}
	// No server there at all.
	cfg := cfgFor(srv, "secret")
	cfg.Port = mustPort(closed)
	if _, err := sshtunnel.Open(context.Background(), cfg); err == nil || !strings.Contains(err.Error(), "SSH: couldn't reach") {
		t.Fatalf("no SSH server: %v", err)
	}
}

// After a lost SSH connection (sleep, network change), the next dial signs
// in again: the database's own reconnect then works through the tunnel.
func TestSignsInAgainAfterALostConnection(t *testing.T) {
	isolate(t)
	target := echo(t)
	srv := sshtest.Start(t, "tunnel", "secret", nil)
	tun, err := sshtunnel.Open(context.Background(), cfgFor(srv, "secret"))
	if err != nil {
		t.Fatal(err)
	}
	defer tun.Close()
	c, err := tun.DialContext(context.Background(), "tcp", target)
	if err != nil {
		t.Fatal(err)
	}
	roundTrip(t, c, "before")
	srv.DropAll()
	if _, err := c.Read(make([]byte, 1)); err == nil {
		t.Fatal("a connection through a lost tunnel still reads")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c2, err := tun.DialContext(ctx, "tcp", target)
	if err != nil {
		t.Fatalf("dial after the SSH connection was lost: %v", err)
	}
	defer c2.Close()
	roundTrip(t, c2, "after")
	// Closed: no more dials.
	tun.Close()
	if _, err := tun.DialContext(context.Background(), "tcp", target); err == nil {
		t.Fatal("a closed tunnel dialled")
	}
}

func TestChangedHostKeyRefused(t *testing.T) {
	isolate(t)
	_, key1, _ := ed25519.GenerateKey(rand.Reader)
	srv1 := sshtest.Start(t, "tunnel", "secret", key1)
	tun, err := sshtunnel.Open(context.Background(), cfgFor(srv1, "secret"))
	if err != nil {
		t.Fatal(err)
	}
	tun.Close()
	_, key2, _ := ed25519.GenerateKey(rand.Reader)
	srv2 := sshtest.Start(t, "tunnel", "secret", key2)
	// Pretend srv2 is srv1: put srv1's key under srv2's port in SpyDB's file.
	path, _ := sshtunnel.KnownHostsPath()
	data, _ := os.ReadFile(path)
	line := strings.Replace(strings.TrimSpace(string(data)), "]:"+strconv.Itoa(srv1.Port), "]:"+strconv.Itoa(srv2.Port), 1)
	os.WriteFile(path, []byte(line+"\n"), 0o600)
	if _, err := sshtunnel.Open(context.Background(), cfgFor(srv2, "secret")); err == nil || !strings.Contains(err.Error(), "host key changed") {
		t.Fatalf("changed host key: %v", err)
	}
}

func TestConfig(t *testing.T) {
	off := sshtunnel.Config{}
	if off.Validate() != nil || off.Via() != "" {
		t.Fatal("a disabled tunnel is valid and has no via")
	}
	on := sshtunnel.Config{Enabled: true, Host: " bastion ", User: "ubuntu"}
	if on.Validate() != nil || on.Via() != "ubuntu@bastion" {
		t.Fatalf("enabled: %v %q", on.Validate(), on.Via())
	}
	if (sshtunnel.Config{Enabled: true, User: "u"}).Validate() == nil {
		t.Fatal("no host passed")
	}
	withPort := on
	withPort.Port = 22
	if !on.Same(withPort) || on.Same(off) || !off.Same(sshtunnel.Config{Host: "ignored"}) {
		t.Fatal("Same: port 0 is 22; off is never on; two offs are the same")
	}
	other := on
	other.User = "root"
	if on.Same(other) {
		t.Fatal("Same: another user is another tunnel")
	}
}

func fileHas(path, text string) bool {
	data, err := os.ReadFile(path)
	return err == nil && strings.Contains(string(data), text)
}

func mustPort(addr string) int {
	_, p, _ := net.SplitHostPort(addr)
	n, _ := strconv.Atoi(p)
	return n
}
