package sshtunnel

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

const (
	signInTimeout    = 10 * time.Second // to reach the SSH server and sign in
	redialTimeout    = 20 * time.Second // a sign-in again after the SSH connection was lost
	keepAlive        = 30 * time.Second // a quiet SSH connection is asked whether it still answers this often…
	keepAliveTimeout = 15 * time.Second // …and given this long to answer
)

// Error is a failure of the tunnel, not of the database behind it: the SSH
// server unreachable, the sign-in refused, a changed host key, or the SSH
// server unable to reach the database. Its text is a sentence for the
// screens; the database packages show it as it is.
type Error struct {
	Message string
	Err     error
}

func (e *Error) Error() string { return e.Message }
func (e *Error) Unwrap() error { return e.Err }

// Tunnel is a signed-in SSH connection that databases dial through. A lost
// SSH connection (the laptop slept, the network changed, the server was
// restarted) is signed in again by the next dial, so the database's own
// reconnects work through the tunnel as they do without it.
type Tunnel struct {
	cfg    Config
	newKey string // the host key's fingerprint, when the first sign-in met it for the first time

	mu      sync.Mutex
	client  *ssh.Client   // nil when lost (dial signs in again)
	dialing chan struct{} // closed when a sign-in again ends; nil when none runs
	lastErr error         // what the last sign-in again said
	closed  bool
}

// Open signs in to cfg's SSH server. A host key met for the first time is
// kept (NewHostKey says which), but only once the sign-in worked.
func Open(ctx context.Context, cfg Config) (*Tunnel, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if !cfg.Enabled {
		return nil, errors.New("sshtunnel: the tunnel is off")
	}
	client, newKey, err := signIn(ctx, cfg)
	if err != nil {
		return nil, err
	}
	t := &Tunnel{cfg: cfg, newKey: newKey, client: client}
	t.watch(client)
	return t, nil
}

// NewHostKey is the SSH server's key fingerprint (SHA256:…) when Open met
// the server for the first time, else "" (and "" for no tunnel: nil).
func (t *Tunnel) NewHostKey() string {
	if t == nil {
		return ""
	}
	return t.newKey
}

// Via is "user@host" of the SSH server, or "" for no tunnel (nil).
func (t *Tunnel) Via() string {
	if t == nil {
		return ""
	}
	return t.cfg.Via()
}

// DialContext asks the SSH server to open a connection to addr ("host:port",
// the host as the SSH server sees it). The connection has emulated time
// limits (an SSH channel has none) and reports addr as its remote address,
// so a driver that dials "the same server" again (Postgres's cancel request)
// comes back through the tunnel.
func (t *Tunnel) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	client, err := t.live(ctx)
	if err != nil {
		return nil, err
	}
	c, err := client.DialContext(ctx, network, addr)
	var refused *ssh.OpenChannelError
	if err != nil && !errors.As(err, &refused) && ctx.Err() == nil {
		// Not refused by the server: the SSH connection itself is gone. Sign in again, once.
		t.drop(client)
		client.Close()
		if client, err = t.live(ctx); err != nil {
			return nil, err
		}
		c, err = client.DialContext(ctx, network, addr)
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &Error{Message: fmt.Sprintf("SSH: %s couldn't reach %s (%s).", t.cfg.Host, addr, reason(err)), Err: err}
	}
	return &conn{Conn: c, remote: remoteAddr{network: network, addr: addr}}, nil
}

// reason is the SSH server's own words for a refused channel ("connect
// failed (Connection refused)"), or the error.
func reason(err error) string {
	var refused *ssh.OpenChannelError
	if errors.As(err, &refused) && refused.Message != "" {
		return refused.Message
	}
	return err.Error()
}

// Close signs out. Connections through the tunnel end with it. Closing no
// tunnel (nil) does nothing.
func (t *Tunnel) Close() error {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	t.closed = true
	c := t.client
	t.client = nil
	t.mu.Unlock()
	if c != nil {
		return c.Close()
	}
	return nil
}

// live is the signed-in SSH connection, signed in again if it was lost.
// Dials that come while a sign-in runs wait for that one; a dial whose ctx
// ends stops waiting, but the sign-in goes on for the others.
func (t *Tunnel) live(ctx context.Context) (*ssh.Client, error) {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return nil, &Error{Message: "SSH: the tunnel is closed."}
	}
	if t.client != nil {
		c := t.client
		t.mu.Unlock()
		return c, nil
	}
	if t.dialing == nil {
		t.dialing = make(chan struct{})
		go t.redial(t.dialing)
	}
	wait := t.dialing
	t.mu.Unlock()

	select {
	case <-wait:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.client == nil {
		if t.lastErr != nil {
			return nil, t.lastErr
		}
		return nil, &Error{Message: "SSH: the tunnel is closed."}
	}
	return t.client, nil
}

func (t *Tunnel) redial(done chan struct{}) {
	ctx, cancel := context.WithTimeout(context.Background(), redialTimeout)
	defer cancel()
	client, _, err := signIn(ctx, t.cfg)
	t.mu.Lock()
	defer t.mu.Unlock()
	defer close(done)
	t.dialing = nil
	t.lastErr = err
	if err != nil {
		return
	}
	if t.closed {
		client.Close()
		return
	}
	t.client = client
	t.watch(client)
}

// drop forgets c if it is still the tunnel's connection.
func (t *Tunnel) drop(c *ssh.Client) {
	t.mu.Lock()
	if t.client == c {
		t.client = nil
	}
	t.mu.Unlock()
}

// watch forgets c when it ends, and asks it every keepAlive whether it
// still answers: after a sleep or a network change a connection can be
// gone without a word, and every read through it would wait for nothing.
// Asking also keeps firewalls from dropping a quiet connection.
func (t *Tunnel) watch(c *ssh.Client) {
	ended := make(chan struct{})
	go func() {
		_ = c.Wait()
		close(ended)
		t.drop(c)
	}()
	go func() {
		tick := time.NewTicker(keepAlive)
		defer tick.Stop()
		for {
			select {
			case <-ended:
				return
			case <-tick.C:
			}
			answer := make(chan error, 1)
			go func() {
				_, _, err := c.SendRequest("keepalive@openssh.com", true, nil)
				answer <- err
			}()
			select {
			case err := <-answer:
				if err != nil {
					c.Close()
					return
				}
			case <-time.After(keepAliveTimeout):
				c.Close()
				return
			case <-ended:
				return
			}
		}
	}()
}

// signIn reaches cfg's SSH server and signs in. newKey is the fingerprint
// of a host key met for the first time, "" when it was known. A new key is
// kept only once the sign-in worked: a wrong password keeps nothing.
func signIn(ctx context.Context, cfg Config) (client *ssh.Client, newKey string, err error) {
	auth, closeAgent := authMethods(cfg)
	defer closeAgent()
	if len(auth) == 0 {
		return nil, "", &Error{Message: "SSH: enter a password or a key file (no key in ~/.ssh and no SSH agent)."}
	}
	addr := net.JoinHostPort(strings.TrimSpace(cfg.Host), strconv.Itoa(cfg.port()))
	var keep func() error // keeps a new host key
	conf := &ssh.ClientConfig{
		User:    strings.TrimSpace(cfg.User),
		Auth:    auth,
		Timeout: signInTimeout,
		HostKeyCallback: func(host string, remote net.Addr, key ssh.PublicKey) error {
			fresh, err := checkHostKey(host, remote, key)
			if fresh {
				newKey = fingerprint(key)
				keep = func() error { return keepHostKey(host, key) }
			}
			return err
		},
	}
	d := net.Dialer{Timeout: signInTimeout}
	nc, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, "", &Error{Message: fmt.Sprintf("SSH: couldn't reach %s: %s.", addr, strings.TrimSuffix(err.Error(), ".")), Err: err}
	}
	deadline := time.Now().Add(signInTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	_ = nc.SetDeadline(deadline)
	c, chans, reqs, err := ssh.NewClientConn(nc, addr, conf)
	if err != nil {
		nc.Close()
		return nil, "", &Error{Message: "SSH: " + signInError(err), Err: err}
	}
	_ = nc.SetDeadline(time.Time{})
	client = ssh.NewClient(c, chans, reqs)
	if keep != nil {
		if err := keep(); err != nil {
			client.Close()
			return nil, "", &Error{Message: fmt.Sprintf("SSH: couldn't keep the server's host key: %s.", err), Err: err}
		}
	}
	return client, newKey, nil
}

// conn is a connection through the tunnel with time limits: an SSH channel
// has none of its own, so a limit that passes closes the connection (the
// read or write waiting on it then fails), as a socket's deadline would end
// it. Drivers set them as a fallback (pgx after a cancel, go-redis before
// each command), never to poll.
type conn struct {
	net.Conn
	remote remoteAddr
	mu     sync.Mutex
	timer  *time.Timer
}

func (c *conn) RemoteAddr() net.Addr { return c.remote }

func (c *conn) SetDeadline(t time.Time) error {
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
func (c *conn) SetReadDeadline(t time.Time) error  { return c.SetDeadline(t) }
func (c *conn) SetWriteDeadline(t time.Time) error { return c.SetDeadline(t) }
func (c *conn) Close() error {
	c.mu.Lock()
	if c.timer != nil {
		c.timer.Stop()
	}
	c.mu.Unlock()
	return c.Conn.Close()
}

// remoteAddr is the address dialled through the tunnel, as dialled.
type remoteAddr struct{ network, addr string }

func (a remoteAddr) Network() string { return a.network }
func (a remoteAddr) String() string  { return a.addr }

// PassThroughLookup answers a host name lookup with the name itself: through
// a tunnel the SSH server resolves it, and this computer may not know it
// (db.internal, a private zone). For pgx's LookupFunc.
func PassThroughLookup(_ context.Context, host string) ([]string, error) {
	return []string{host}, nil
}
