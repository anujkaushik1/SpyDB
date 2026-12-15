package redisdb

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/anujkaushik1/SpyDB/reopen"

	"github.com/redis/go-redis/v9"
	"golang.org/x/crypto/ssh"
)

// Service is the Redis service the frontend calls (bindings: Service).
type Service struct {
	mu     sync.Mutex
	client *redis.Client
	tunnel *ssh.Client // the SSH connection Redis goes through, or nil
	cfg    Config
	info   *ConnectionInfo
	conn   uint64 // counts connections: a new one makes open tabs read again

	fileMu sync.Mutex // guards redis-connections.json (connections.go)
}

// ConnectionInfo is the open connection.
type ConnectionInfo struct {
	Host      string `json:"host"`
	Port      int    `json:"port"`
	Username  string `json:"username"`
	DB        int    `json:"db"`
	Databases int    `json:"databases"` // how many numbered databases the server has
	Version   string `json:"version"`
	Mode      string `json:"mode"` // standalone, sentinel
	Role      string `json:"role"` // master, replica (a replica refuses writes)
	SSH       string `json:"ssh"`  // "user@host" of the tunnel, or ""
	HostKey   string `json:"hostKey"`
	Conn      uint64 `json:"conn"`
}

const (
	dialTimeout = 10 * time.Second
	readTimeout = 30 * time.Second
)

// DefaultConfig is what the connect form starts with.
func (s *Service) DefaultConfig() Config { return defaultConfig }

// open makes a client for cfg (through SSH when asked) and checks it answers.
func open(ctx context.Context, cfg Config) (*redis.Client, *ssh.Client, ConnectionInfo, error) {
	if err := cfg.validate(); err != nil {
		return nil, nil, ConnectionInfo{}, err
	}
	info := ConnectionInfo{Host: cfg.Host, Port: cfg.Port, Username: cfg.Username, DB: cfg.DB}
	opts := &redis.Options{
		Addr: net.JoinHostPort(strings.TrimSpace(cfg.Host), strconv.Itoa(cfg.Port)), Username: cfg.Username, Password: cfg.Password, DB: cfg.DB,
		Protocol: 2, DialTimeout: dialTimeout, ReadTimeout: readTimeout, WriteTimeout: readTimeout,
		PoolSize: 4, MaxRetries: -1, ClientName: "SpyDB", DisableIdentity: true,
	}
	var tunnel *ssh.Client
	if cfg.SSH.Enabled {
		t, newKey, err := sshDial(ctx, cfg.SSH)
		if err != nil {
			return nil, nil, info, err
		}
		tunnel, info.HostKey, info.SSH = t, newKey, cfg.SSH.User+"@"+cfg.SSH.Host
		opts.Dialer = func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := tunnel.DialContext(ctx, "tcp", addr)
			if err != nil {
				return nil, fmt.Errorf("SSH: the server couldn’t reach Redis at %s: %w", addr, err)
			}
			return &deadlineConn{Conn: c}, nil
		}
	}
	client := redis.NewClient(opts)
	fail := func(err error) (*redis.Client, *ssh.Client, ConnectionInfo, error) {
		client.Close()
		if tunnel != nil {
			tunnel.Close()
		}
		return nil, nil, info, err
	}
	if err := client.Ping(ctx).Err(); err != nil {
		return fail(connectError(err, cfg))
	}
	server, err := client.Info(ctx, "server", "replication").Result()
	if err != nil {
		return fail(err)
	}
	fields := parseInfo(server)
	info.Version, info.Mode, info.Role = fields["redis_version"], fields["redis_mode"], fields["role"]
	if info.Role == "slave" {
		info.Role = "replica"
	}
	if info.Mode == "cluster" {
		return fail(errors.New("This server runs Redis Cluster, which SpyDB doesn't support yet. Connect to a standalone server or a replica."))
	}
	info.Databases = 16
	if got, err := client.ConfigGet(ctx, "databases").Result(); err == nil {
		if n, err := strconv.Atoi(got["databases"]); err == nil && n > 0 {
			info.Databases = n
		}
	}
	return client, tunnel, info, nil
}

func connectError(err error, cfg Config) error {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "WRONGPASS"), strings.Contains(msg, "invalid password"), strings.Contains(msg, "invalid username-password"):
		return errors.New("Redis refused the user or password.")
	case strings.Contains(msg, "NOAUTH"):
		return errors.New("This Redis needs a password.")
	case strings.Contains(msg, "DB index is out of range"):
		return fmt.Errorf("This server has no database %d.", cfg.DB)
	case strings.Contains(msg, "connection refused"), strings.Contains(msg, "actively refused"): // Windows says "actively refused it"
		return fmt.Errorf("Nothing answers at %s:%d (connection refused).", cfg.Host, cfg.Port)
	case strings.Contains(msg, "i/o timeout"), strings.Contains(msg, "deadline exceeded"):
		return fmt.Errorf("%s:%d didn't answer in time.", cfg.Host, cfg.Port)
	}
	return err
}

// TestConnection connects with cfg and disconnects again; the message says where it got.
func (s *Service) TestConnection(cfg Config) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*dialTimeout)
	defer cancel()
	client, tunnel, info, err := open(ctx, cfg)
	if err != nil {
		return "", err
	}
	client.Close()
	if tunnel != nil {
		tunnel.Close()
	}
	via := ""
	if info.SSH != "" {
		via = " through " + info.SSH
	}
	if info.HostKey != "" {
		via += ". First connection to this SSH server: SpyDB keeps its key " + info.HostKey + " and refuses a different one later"
	}
	return fmt.Sprintf("Connected to Redis %s (%s)%s.", info.Version, info.Role, via), nil
}

// Connect opens cfg, replacing any open connection.
func (s *Service) Connect(cfg Config) (ConnectionInfo, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*dialTimeout)
	defer cancel()
	client, tunnel, info, err := open(ctx, cfg)
	if err != nil {
		return ConnectionInfo{}, err
	}
	s.mu.Lock()
	old, oldTunnel := s.client, s.tunnel
	s.conn++
	info.Conn = s.conn
	s.client, s.tunnel, s.cfg, s.info = client, tunnel, cfg, &info
	s.mu.Unlock()
	closeAll(old, oldTunnel)
	s.recordRecent(cfg)
	reopen.Keep(reopenName, cfg)
	return info, nil
}

// reopenName is Redis's entry in the connections SpyDB reopens (reopen).
const reopenName = "redis"

// Reopen connects again to the server (and database number) that was open
// when SpyDB quit (reopen): nil when none was. When a connection is open
// (the window reloaded), it is that one. A failed connect keeps the entry,
// so the next start tries again.
func (s *Service) Reopen() (*ConnectionInfo, error) {
	if info := s.ActiveConnection(); info != nil {
		return info, nil
	}
	var cfg Config
	if !reopen.Entry(reopenName, &cfg) {
		return nil, nil
	}
	info, err := s.Connect(cfg)
	if err != nil {
		return nil, fmt.Errorf("Couldn't reopen Redis %s:%d: %s", cfg.Host, cfg.Port, err.Error())
	}
	return &info, nil
}

func closeAll(c *redis.Client, t *ssh.Client) {
	if c != nil {
		c.Close()
	}
	if t != nil {
		t.Close()
	}
}

// SwitchDatabase opens another numbered database on the same server.
func (s *Service) SwitchDatabase(db int) (ConnectionInfo, error) {
	s.mu.Lock()
	cfg, info := s.cfg, s.info
	s.mu.Unlock()
	if info == nil {
		return ConnectionInfo{}, errors.New("Not connected.")
	}
	if db < 0 || db >= info.Databases {
		return ConnectionInfo{}, fmt.Errorf("This server has databases 0 to %d.", info.Databases-1)
	}
	cfg.DB = db
	return s.Connect(cfg)
}

// Disconnect closes the connection (and its SSH tunnel). The next start
// opens nothing for Redis (reopen).
func (s *Service) Disconnect() {
	reopen.Forget(reopenName)
	s.mu.Lock()
	c, t := s.client, s.tunnel
	s.client, s.tunnel, s.info = nil, nil, nil
	s.mu.Unlock()
	closeAll(c, t)
}

// ActiveConnection is the open connection, or nil.
func (s *Service) ActiveConnection() *ConnectionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.info == nil {
		return nil
	}
	info := *s.info
	return &info
}

// ConnectionPassword is the open connection's password (Copy connection string with password).
func (s *Service) ConnectionPassword() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.info == nil {
		return "", errors.New("Not connected.")
	}
	return s.cfg.Password, nil
}

func (s *Service) connected() (*redis.Client, ConnectionInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client == nil || s.info == nil {
		return nil, ConnectionInfo{}, errors.New("Not connected.")
	}
	return s.client, *s.info, nil
}

// parseInfo reads INFO's "name:value" lines.
func parseInfo(text string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || line[0] == '#' {
			continue
		}
		if k, v, ok := strings.Cut(line, ":"); ok {
			out[k] = v
		}
	}
	return out
}
