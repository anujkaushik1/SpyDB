// Package sshtest is a small SSH server for tests: it takes one user and
// password and forwards direct-tcpip channels (what `ssh -L` and sshtunnel
// ask for) to wherever they name. Only tests import it.
package sshtest

import (
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"strconv"
	"sync"
	"testing"

	"golang.org/x/crypto/ssh"
)

// Server is a running test SSH server.
type Server struct {
	Addr string // 127.0.0.1:port
	Host string
	Port int

	mu       sync.Mutex
	sessions []net.Conn
	forwards int // channels forwarded so far
}

// Start runs a server for user and password with hostKey (a new key when
// nil) until the test ends.
func Start(t testing.TB, user, password string, hostKey ed25519.PrivateKey) *Server {
	t.Helper()
	if hostKey == nil {
		_, hostKey, _ = ed25519.GenerateKey(rand.Reader)
	}
	signer, err := ssh.NewSignerFromKey(hostKey)
	if err != nil {
		t.Fatal(err)
	}
	conf := &ssh.ServerConfig{PasswordCallback: func(c ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
		if c.User() == user && string(p) == password {
			return nil, nil
		}
		return nil, fmt.Errorf("no")
	}}
	conf.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{Addr: ln.Addr().String()}
	host, port, _ := net.SplitHostPort(s.Addr)
	s.Host = host
	s.Port, _ = strconv.Atoi(port)
	var wg sync.WaitGroup
	t.Cleanup(func() { ln.Close(); s.DropAll(); wg.Wait() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			s.mu.Lock()
			s.sessions = append(s.sessions, c)
			s.mu.Unlock()
			wg.Add(1)
			go func() {
				defer wg.Done()
				s.serve(c, conf)
			}()
		}
	}()
	return s
}

// DropAll cuts every SSH session at once, as a network change would.
func (s *Server) DropAll() {
	s.mu.Lock()
	sessions := s.sessions
	s.sessions = nil
	s.mu.Unlock()
	for _, c := range sessions {
		c.Close()
	}
}

// Forwards is how many channels the server forwarded so far: a test can
// prove a connection went through the tunnel.
func (s *Server) Forwards() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.forwards
}

func (s *Server) serve(c net.Conn, conf *ssh.ServerConfig) {
	_, chans, reqs, err := ssh.NewServerConn(c, conf)
	if err != nil {
		c.Close()
		return
	}
	go ssh.DiscardRequests(reqs)
	for nc := range chans {
		if nc.ChannelType() != "direct-tcpip" {
			nc.Reject(ssh.UnknownChannelType, "no")
			continue
		}
		var to struct {
			Host       string
			Port       uint32
			OriginHost string
			OriginPort uint32
		}
		if err := ssh.Unmarshal(nc.ExtraData(), &to); err != nil {
			nc.Reject(ssh.ConnectionFailed, "bad")
			continue
		}
		target, err := net.Dial("tcp", net.JoinHostPort(to.Host, strconv.Itoa(int(to.Port))))
		if err != nil {
			nc.Reject(ssh.ConnectionFailed, err.Error())
			continue
		}
		ch, chReqs, err := nc.Accept()
		if err != nil {
			target.Close()
			continue
		}
		s.mu.Lock()
		s.forwards++
		s.mu.Unlock()
		go ssh.DiscardRequests(chReqs)
		go func() { io.Copy(ch, target); ch.Close() }()
		go func() { io.Copy(target, ch); target.Close() }()
	}
}
