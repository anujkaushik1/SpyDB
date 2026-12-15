package redisdb

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"golang.org/x/crypto/ssh"
)

// Against the Redis at SPYDB_REDIS (host:port, e.g. 127.0.0.1:16379), in
// database 9, only on keys spydb_test:*, removed before and after.

func testAddr(t *testing.T) (string, int) {
	t.Helper()
	addr := os.Getenv("SPYDB_REDIS")
	if addr == "" {
		t.Skip("set SPYDB_REDIS=host:port of a test Redis (only spydb_test:* keys in database 9 are written)")
	}
	host, port, _ := net.SplitHostPort(addr)
	p, _ := strconv.Atoi(port)
	return host, p
}

func isolate(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	t.Setenv("SSH_AUTH_SOCK", "")
}

// raw is a plain client to set things up and check them, as another program would.
func raw(t *testing.T) *redis.Client {
	host, port := testAddr(t)
	c := redis.NewClient(&redis.Options{Addr: net.JoinHostPort(host, strconv.Itoa(port)), DB: 9})
	clean := func() {
		keys, _ := c.Keys(context.Background(), "spydb_test:*").Result()
		if len(keys) > 0 {
			c.Del(context.Background(), keys...)
		}
	}
	clean()
	t.Cleanup(func() { clean(); c.Close() })
	return c
}

func connected(t *testing.T) (*Service, *redis.Client) {
	t.Helper()
	isolate(t)
	host, port := testAddr(t)
	r := raw(t)
	s := &Service{}
	info, err := s.Connect(Config{Host: host, Port: port, DB: 9})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Disconnect)
	if info.Version == "" || info.DB != 9 || info.Databases < 10 || info.Role != "master" {
		t.Fatalf("info: %+v", info)
	}
	return s, r
}

func TestConnectRefusals(t *testing.T) {
	isolate(t)
	host, port := testAddr(t)
	s := &Service{}
	if _, err := s.Connect(Config{Host: host, Port: port, DB: 99999}); err == nil || !strings.Contains(err.Error(), "database number") && !strings.Contains(err.Error(), "no database") {
		t.Fatalf("db 99999: %v", err)
	}
	if _, err := s.Connect(Config{Host: host, Port: port, DB: 5000}); err == nil || !strings.Contains(err.Error(), "no database 5000") {
		t.Fatalf("db 5000: %v", err)
	}
	if _, err := s.Connect(Config{Host: "127.0.0.1", Port: 1, DB: 0}); err == nil || !strings.Contains(err.Error(), "connection refused") {
		t.Fatalf("closed port: %v", err)
	}
	if _, err := s.Connect(Config{Host: host, Port: port, Username: "nobody", Password: "x"}); err == nil || !strings.Contains(err.Error(), "refused the user or password") {
		t.Fatalf("bad user: %v", err)
	}
	if s.ActiveConnection() != nil {
		t.Fatal("a failed connect left a connection")
	}
}

func TestScanKeys(t *testing.T) {
	s, r := connected(t)
	ctx := context.Background()
	p := r.Pipeline()
	for i := 0; i < 1200; i++ {
		p.Set(ctx, fmt.Sprintf("spydb_test:k:%04d", i), i, 0)
	}
	p.HSet(ctx, "spydb_test:user:1", "name", "Asha")
	p.Set(ctx, "spydb_test:session:a", "x", time.Hour)
	if _, err := p.Exec(ctx); err != nil {
		t.Fatal(err)
	}
	// Every key, page after page, each once.
	seen := map[string]KeyInfo{}
	cursor := "0"
	for pages := 0; pages < 50; pages++ {
		page, err := s.ScanKeys(ctx, "spydb_test:*", cursor)
		if err != nil {
			t.Fatal(err)
		}
		for _, k := range page.Keys {
			seen[k.Name] = k
		}
		if cursor = page.Cursor; cursor == "0" {
			break
		}
	}
	if len(seen) != 1202 {
		t.Fatalf("found %d keys, want 1202", len(seen))
	}
	if k := seen["spydb_test:user:1"]; k.Type != "hash" || k.TTLMs != -1 {
		t.Fatalf("user:1: %+v", k)
	}
	if k := seen["spydb_test:session:a"]; k.Type != "string" || k.TTLMs <= 0 || k.TTLMs > 3600_000 {
		t.Fatalf("session:a: %+v", k)
	}
	// A pattern.
	page, err := s.ScanKeys(ctx, "spydb_test:user:*", "0")
	for err == nil && page.Cursor != "0" && len(page.Keys) == 0 {
		page, err = s.ScanKeys(ctx, "spydb_test:user:*", page.Cursor)
	}
	if err != nil || len(page.Keys) != 1 || page.Keys[0].Name != "spydb_test:user:1" {
		t.Fatalf("pattern: %+v %v", page.Keys, err)
	}
}

func TestReadKeyEveryType(t *testing.T) {
	s, r := connected(t)
	ctx := context.Background()
	r.Set(ctx, "spydb_test:str", `{"a":1}`, 0)
	r.Set(ctx, "spydb_test:bin", string([]byte{0xff, 0x00, 0x10}), 0)
	for i := 0; i < 450; i++ {
		r.HSet(ctx, "spydb_test:h", fmt.Sprintf("f%03d", i), i)
		r.RPush(ctx, "spydb_test:l", fmt.Sprintf("v%03d", i))
		r.SAdd(ctx, "spydb_test:s", fmt.Sprintf("m%03d", i))
		r.ZAdd(ctx, "spydb_test:z", redis.Z{Score: float64(i), Member: fmt.Sprintf("z%03d", i)})
		r.XAdd(ctx, &redis.XAddArgs{Stream: "spydb_test:x", Values: []any{"n", i}})
	}
	kv, err := s.ReadKey(ctx, "spydb_test:str", "")
	if err != nil || kv.Type != "string" || kv.String == nil || kv.String.Text != `{"a":1}` || kv.String.Binary || kv.Length != 7 {
		t.Fatalf("string: %+v %v", kv, err)
	}
	if kv, _ := s.ReadKey(ctx, "spydb_test:bin", ""); !kv.String.Binary || kv.String.Text != "ff0010" {
		t.Fatalf("binary: %+v", kv.String)
	}
	// Each paged type: every element once over the pages.
	count := func(key string, n func(KeyValue) int) int {
		total, from := 0, ""
		for i := 0; i < 20; i++ {
			kv, err := s.ReadKey(ctx, key, from)
			if err != nil {
				t.Fatal(err)
			}
			total += n(kv)
			if from = kv.Next; from == "" {
				break
			}
		}
		return total
	}
	if got := count("spydb_test:l", func(kv KeyValue) int { return len(kv.Items) }); got != 450 {
		t.Fatalf("list: %d", got)
	}
	if got := count("spydb_test:z", func(kv KeyValue) int { return len(kv.Scored) }); got != 450 {
		t.Fatalf("zset: %d", got)
	}
	if got := count("spydb_test:x", func(kv KeyValue) int { return len(kv.Entries) }); got != 450 {
		t.Fatalf("stream: %d", got)
	}
	if got := count("spydb_test:h", func(kv KeyValue) int { return len(kv.Fields) }); got < 450 { // HSCAN may repeat a field, never miss one
		t.Fatalf("hash: %d", got)
	}
	if got := count("spydb_test:s", func(kv KeyValue) int { return len(kv.Members) }); got < 450 {
		t.Fatalf("set: %d", got)
	}
	kv, _ = s.ReadKey(ctx, "spydb_test:l", "200")
	if kv.Items[0].Index != 200 || kv.Items[0].Value.Text != "v200" || kv.Length != 450 {
		t.Fatalf("list page 2: %+v", kv.Items[0])
	}
	if _, err := s.ReadKey(ctx, "spydb_test:none", ""); err == nil || !strings.Contains(err.Error(), "isn’t there") {
		t.Fatalf("missing: %v", err)
	}
}

// dump is everything under spydb_test:*, to see what a change touched.
func dump(t *testing.T, r *redis.Client) map[string]string {
	t.Helper()
	ctx := context.Background()
	keys, _ := r.Keys(ctx, "spydb_test:*").Result()
	out := map[string]string{}
	for _, k := range keys {
		d, _ := r.Dump(ctx, k).Result()
		out[k] = d
	}
	return out
}

func changedKeys(a, b map[string]string) []string {
	var out []string
	for k, v := range a {
		if b[k] != v {
			out = append(out, k)
		}
	}
	for k := range b {
		if _, ok := a[k]; !ok {
			out = append(out, k)
		}
	}
	slices.Sort(out)
	return out
}

func TestChangesAndGuards(t *testing.T) {
	s, r := connected(t)
	ctx := context.Background()
	r.Set(ctx, "spydb_test:str", "one", time.Hour)
	r.HSet(ctx, "spydb_test:h", "a", "1", "b", "2")
	r.RPush(ctx, "spydb_test:l", "x", "dup", "dup", "y")
	r.SAdd(ctx, "spydb_test:s", "m1", "m2")
	r.ZAdd(ctx, "spydb_test:z", redis.Z{Score: 1, Member: "p"}, redis.Z{Score: 2, Member: "q"})
	r.Set(ctx, "spydb_test:bystander", "keep", 0)
	old := func(s string) *Old { return &Old{Text: s} }
	f := func(v float64) *float64 { return &v }
	ok := func(what string, c KeyChange, only string) {
		t.Helper()
		before := dump(t, r)
		if err := s.ChangeKey(ctx, c); err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		if got := changedKeys(before, dump(t, r)); len(got) != 1 || got[0] != only {
			t.Fatalf("%s changed %v, want only %s", what, got, only)
		}
	}
	refused := func(what, want string, c KeyChange) {
		t.Helper()
		before := dump(t, r)
		err := s.ChangeKey(ctx, c)
		if err == nil || !strings.Contains(err.Error(), want) || !strings.Contains(err.Error(), "Nothing changed") {
			t.Fatalf("%s: %v, want %q", what, err, want)
		}
		if got := changedKeys(before, dump(t, r)); len(got) != 0 {
			t.Fatalf("%s changed %v", what, got)
		}
	}
	ok("string", KeyChange{Key: "spydb_test:str", Type: "string", Action: "set-string", Old: old("one"), Value: "two"}, "spydb_test:str")
	if v, _ := r.Get(ctx, "spydb_test:str").Result(); v != "two" {
		t.Fatal(v)
	}
	if ttl, _ := r.TTL(ctx, "spydb_test:str").Result(); ttl <= 0 {
		t.Fatal("the TTL went with the edit")
	}
	refused("string changed meanwhile", "changed since you loaded it", KeyChange{Key: "spydb_test:str", Type: "string", Action: "set-string", Old: old("one"), Value: "three"})
	refused("type changed", "is a hash now", KeyChange{Key: "spydb_test:h", Type: "string", Action: "set-string", Old: old("x"), Value: "y"})
	refused("key gone", "isn’t there any more", KeyChange{Key: "spydb_test:gone", Type: "string", Action: "set-string", Old: old("x"), Value: "y"})

	ok("hash field", KeyChange{Key: "spydb_test:h", Type: "hash", Action: "set-field", Field: "a", Old: old("1"), Value: "10"}, "spydb_test:h")
	ok("new hash field", KeyChange{Key: "spydb_test:h", Type: "hash", Action: "set-field", Field: "c", Value: "3"}, "spydb_test:h")
	refused("new field that exists", "already has a field", KeyChange{Key: "spydb_test:h", Type: "hash", Action: "set-field", Field: "b", Value: "x"})
	refused("field changed meanwhile", "the field \"b\" changed", KeyChange{Key: "spydb_test:h", Type: "hash", Action: "delete-field", Field: "b", Old: old("999")})
	ok("delete field", KeyChange{Key: "spydb_test:h", Type: "hash", Action: "delete-field", Field: "b", Old: old("2")}, "spydb_test:h")
	if got, _ := r.HGetAll(ctx, "spydb_test:h").Result(); fmt.Sprint(got) != "map[a:10 c:3]" {
		t.Fatal(got)
	}

	ok("list item", KeyChange{Key: "spydb_test:l", Type: "list", Action: "set-item", Index: 0, Old: old("x"), Value: "X"}, "spydb_test:l")
	refused("list item moved", "the item at 0 changed", KeyChange{Key: "spydb_test:l", Type: "list", Action: "set-item", Index: 0, Old: old("x"), Value: "Z"})
	// Delete the second "dup" (index 2): exactly one goes, the list keeps its order.
	ok("delete one of two equal items", KeyChange{Key: "spydb_test:l", Type: "list", Action: "delete-item", Index: 2, Old: old("dup")}, "spydb_test:l")
	if got, _ := r.LRange(ctx, "spydb_test:l", 0, -1).Result(); strings.Join(got, ",") != "X,dup,y" {
		t.Fatal(got)
	}
	ok("push", KeyChange{Key: "spydb_test:l", Type: "list", Action: "push-head", Value: "first"}, "spydb_test:l")

	ok("set member", KeyChange{Key: "spydb_test:s", Type: "set", Action: "add-member", Value: "m3"}, "spydb_test:s")
	refused("member there already", "already has", KeyChange{Key: "spydb_test:s", Type: "set", Action: "add-member", Value: "m1"})
	ok("member renamed", KeyChange{Key: "spydb_test:s", Type: "set", Action: "add-member", Old: old("m2"), Value: "m2b"}, "spydb_test:s")
	refused("member gone", "the member \"nope\" changed", KeyChange{Key: "spydb_test:s", Type: "set", Action: "delete-member", Field: "nope"})
	members, _ := r.SMembers(ctx, "spydb_test:s").Result()
	slices.Sort(members)
	if strings.Join(members, ",") != "m1,m2b,m3" {
		t.Fatal(members)
	}

	ok("score", KeyChange{Key: "spydb_test:z", Type: "zset", Action: "set-scored", Field: "p", OldScore: f(1), Value: "5.5"}, "spydb_test:z")
	refused("score changed meanwhile", "the score of \"p\" changed", KeyChange{Key: "spydb_test:z", Type: "zset", Action: "set-scored", Field: "p", OldScore: f(1), Value: "9"})
	refused("not a number", "must be a number", KeyChange{Key: "spydb_test:z", Type: "zset", Action: "set-scored", Field: "p", OldScore: f(5.5), Value: "abc"})
	ok("delete scored", KeyChange{Key: "spydb_test:z", Type: "zset", Action: "delete-scored", Field: "q", OldScore: f(2)}, "spydb_test:z")

	// TTL, rename (never over a key), delete by type, make (never over a key).
	if err := s.SetTTL(ctx, "spydb_test:str", "string", -1); err != nil {
		t.Fatal(err)
	}
	if ttl, _ := r.TTL(ctx, "spydb_test:str").Result(); ttl != -1 {
		t.Fatal("persist:", ttl)
	}
	if err := s.RenameKey(ctx, "spydb_test:str", "string", "spydb_test:bystander"); err == nil || !strings.Contains(err.Error(), "exists already") {
		t.Fatalf("rename over: %v", err)
	}
	if v, _ := r.Get(ctx, "spydb_test:bystander").Result(); v != "keep" {
		t.Fatal("the bystander was overwritten")
	}
	if err := s.RenameKey(ctx, "spydb_test:str", "string", "spydb_test:str2"); err != nil {
		t.Fatal(err)
	}
	before := dump(t, r)
	if _, err := s.DeleteKeys(ctx, []KeyRef{{"spydb_test:str2", "string"}, {"spydb_test:h", "string"}}); err == nil || !strings.Contains(err.Error(), "Nothing was deleted") {
		t.Fatalf("delete with a wrong type: %v", err)
	}
	if got := changedKeys(before, dump(t, r)); len(got) != 0 {
		t.Fatalf("a refused delete deleted %v", got)
	}
	n, err := s.DeleteKeys(ctx, []KeyRef{{"spydb_test:str2", "string"}, {"spydb_test:h", "hash"}})
	if err != nil || n != 2 {
		t.Fatalf("delete: %d %v", n, err)
	}
	if got := changedKeys(before, dump(t, r)); strings.Join(got, ",") != "spydb_test:h,spydb_test:str2" {
		t.Fatalf("delete touched %v", got)
	}
	if err := s.CreateKey(ctx, NewKey{Name: "spydb_test:bystander", Type: "string", Value: "x"}); err == nil || !strings.Contains(err.Error(), "exists already") {
		t.Fatalf("make over: %v", err)
	}
	if err := s.CreateKey(ctx, NewKey{Name: "spydb_test:new", Type: "hash", Field: "f", Value: "v", TTLMs: 60_000}); err != nil {
		t.Fatal(err)
	}
	if got, _ := r.HGet(ctx, "spydb_test:new", "f").Result(); got != "v" {
		t.Fatal(got)
	}
	if v, _ := r.Get(ctx, "spydb_test:bystander").Result(); v != "keep" {
		t.Fatal("the bystander changed")
	}
}

func TestConsole(t *testing.T) {
	s, r := connected(t)
	ctx := context.Background()
	res, err := s.RunCommand(ctx, `SET spydb_test:c "two words"`, false)
	if err != nil || res.Reply.Text != "OK" {
		t.Fatalf("set: %+v %v", res, err)
	}
	if v, _ := r.Get(ctx, "spydb_test:c").Result(); v != "two words" {
		t.Fatal(v)
	}
	res, _ = s.RunCommand(ctx, `HSET spydb_test:ch a 1 b 2`, false)
	res, _ = s.RunCommand(ctx, `HGETALL spydb_test:ch`, false)
	if res.Reply.Kind != "list" || len(res.Reply.Items) != 4 {
		t.Fatalf("hgetall: %+v", res.Reply)
	}
	if res, _ = s.RunCommand(ctx, `GET spydb_test:nope`, false); res.Reply.Kind != "nil" {
		t.Fatalf("nil: %+v", res.Reply)
	}
	if res, _ = s.RunCommand(ctx, `INCR spydb_test:c`, false); res.Reply.Kind != "error" {
		t.Fatalf("error reply: %+v", res.Reply)
	}
	for _, line := range []string{"MONITOR", "SELECT 2", "SHUTDOWN", "subscribe x", "DEBUG SLEEP 5"} {
		if _, err := s.RunCommand(ctx, line, true); err == nil || !strings.Contains(err.Error(), "doesn’t run") {
			t.Errorf("%s: %v", line, err)
		}
	}
	// Risky: asks first, runs nothing until yes.
	res, err = s.RunCommand(ctx, "FLUSHDB", false)
	if err != nil || !strings.Contains(res.Confirm, "deletes every key in this database") {
		t.Fatalf("flushdb: %+v %v", res, err)
	}
	if n, _ := r.Exists(ctx, "spydb_test:c").Result(); n != 1 {
		t.Fatal("FLUSHDB ran without a yes")
	}
	if res, _ = s.RunCommand(ctx, "keys spydb_test:*", false); res.Confirm == "" {
		t.Fatal("KEYS ran without a yes")
	}
	if res, _ = s.RunCommand(ctx, "keys spydb_test:c*", true); len(res.Reply.Items) != 2 {
		t.Fatalf("keys after yes: %+v", res.Reply)
	}
	if _, err := s.RunCommand(ctx, `GET "unclosed`, false); err == nil {
		t.Fatal("an unclosed quote ran")
	}
	if args, _ := splitCommand(`SET k "a\"b\n" 'c d' \x`); fmt.Sprintf("%q", args) != `["SET" "k" "a\"b\n" "c d" "\\x"]` {
		t.Fatalf("split: %q", args)
	}
}

func TestMonitor(t *testing.T) {
	s, r := connected(t)
	ctx := context.Background()
	old, _ := r.ConfigGet(ctx, "slowlog-log-slower-than").Result()
	r.ConfigSet(ctx, "slowlog-log-slower-than", "0")
	defer r.ConfigSet(ctx, "slowlog-log-slower-than", old["slowlog-log-slower-than"])
	r.Set(ctx, "spydb_test:mon", "1", 0)
	r.Get(ctx, "spydb_test:mon")
	m, err := s.MonitorSample(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if m.Version == "" || m.UsedMemory <= 0 || m.Clients < 1 || m.Commands <= 0 || m.Keys < 1 {
		t.Fatalf("sample: %+v", m)
	}
	if !slices.ContainsFunc(m.CommandStats, func(c CommandStat) bool { return c.Name == "GET" && c.Calls > 0 }) {
		t.Fatalf("no GET in %+v", m.CommandStats)
	}
	if !slices.ContainsFunc(m.SlowLog, func(e SlowEntry) bool { return strings.Contains(e.Command, "spydb_test:mon") }) {
		t.Fatalf("slow log: %+v %s", m.SlowLog, m.SlowLogNote)
	}
	// End another client: it goes; SpyDB's own can't be ended.
	other := redis.NewClient(&redis.Options{Addr: r.Options().Addr})
	defer other.Close()
	otherID, _ := other.ClientID(ctx).Result()
	m, _ = s.MonitorSample(ctx)
	i := slices.IndexFunc(m.ClientList, func(c ClientInfo) bool { return c.ID == otherID })
	if i < 0 {
		t.Fatal("the other client isn't listed")
	}
	if err := s.EndClient(ctx, otherID, m.ClientList[i].Addr); err != nil {
		t.Fatal(err)
	}
	if err := s.EndClient(ctx, otherID, m.ClientList[i].Addr); err == nil || !strings.Contains(err.Error(), "gone already") {
		t.Fatalf("again: %v", err)
	}
	self := slices.IndexFunc(m.ClientList, func(c ClientInfo) bool { return c.Self })
	if self < 0 {
		t.Fatal("SpyDB's own connection isn't marked")
	}
}

// ----- SSH: a small SSH server in the test forwards to the test Redis -----

func sshServer(t *testing.T, password string, hostKey ed25519.PrivateKey) string {
	t.Helper()
	signer, err := ssh.NewSignerFromKey(hostKey)
	if err != nil {
		t.Fatal(err)
	}
	conf := &ssh.ServerConfig{PasswordCallback: func(c ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
		if c.User() == "tunnel" && string(p) == password {
			return nil, nil
		}
		return nil, fmt.Errorf("no")
	}}
	conf.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	t.Cleanup(func() { ln.Close(); wg.Wait() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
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
					go ssh.DiscardRequests(chReqs)
					go func() { io.Copy(ch, target); ch.Close() }()
					go func() { io.Copy(target, ch); target.Close() }()
				}
			}()
		}
	}()
	return ln.Addr().String()
}

func TestSSHTunnel(t *testing.T) {
	isolate(t)
	host, port := testAddr(t)
	raw(t)
	_, key1, _ := ed25519.GenerateKey(rand.Reader)
	addr := sshServer(t, "secret", key1)
	sh, sp, _ := net.SplitHostPort(addr)
	spn, _ := strconv.Atoi(sp)
	cfg := Config{Host: host, Port: port, DB: 9, SSH: SSHConfig{Enabled: true, Host: sh, Port: spn, User: "tunnel", Password: "secret"}}
	s := &Service{}
	defer s.Disconnect()
	// A wrong password first: refused, and the host key isn't kept.
	wrong := cfg
	wrong.SSH.Password = "nope"
	if _, err := s.TestConnection(wrong); err == nil || !strings.Contains(err.Error(), "refused the sign-in") {
		t.Fatalf("wrong password first: %v", err)
	}
	if path, _ := knownHostsPathForTest(); fileHas(path, "ssh-ed25519") {
		t.Fatal("a failed sign-in kept the host key")
	}
	info, err := s.Connect(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if info.SSH != "tunnel@"+sh || !strings.HasPrefix(info.HostKey, "SHA256:") {
		t.Fatalf("first connect: %+v", info)
	}
	if res, err := s.RunCommand(context.Background(), "SET spydb_test:ssh via-tunnel", false); err != nil || res.Reply.Text != "OK" {
		t.Fatalf("through the tunnel: %+v %v", res, err)
	}
	// Known now: no new host key.
	if info, err = s.Connect(cfg); err != nil || info.HostKey != "" {
		t.Fatalf("second connect: %+v %v", info, err)
	}
	// Wrong password: refused.
	bad := cfg
	bad.SSH.Password = "nope"
	if _, err := s.Connect(bad); err == nil || !strings.Contains(err.Error(), "refused the sign-in") {
		t.Fatalf("bad password: %v", err)
	}
	// Another server on the same address and port, with another key: refused.
	s.Disconnect()
	_, key2, _ := ed25519.GenerateKey(rand.Reader)
	addr2 := sshServer(t, "secret", key2)
	_, sp2, _ := net.SplitHostPort(addr2)
	own := cfg
	own.SSH.Port, _ = strconv.Atoi(sp2)
	// Pretend it is the first server: put the first key under the second port in SpyDB's file.
	path, _ := knownHostsPathForTest()
	data, _ := os.ReadFile(path)
	line := strings.Replace(strings.TrimSpace(string(data)), "]:"+sp, "]:"+sp2, 1)
	os.WriteFile(path, []byte(line+"\n"), 0o600)
	if _, err := s.Connect(own); err == nil || !strings.Contains(err.Error(), "host key changed") {
		t.Fatalf("changed host key: %v", err)
	}
}

func fileHas(path, text string) bool {
	data, err := os.ReadFile(path)
	return err == nil && strings.Contains(string(data), text)
}
