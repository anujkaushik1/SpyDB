// Command redisseed fills and empties the Redis keys the end-to-end tests
// use (e2e/run.mjs), on every system, with no redis-cli:
//
//	go run ./e2e/redisseed <host:port> reset   (delete spydb_test:* keys in db 0 and db 3, then add made-up ones)
//	go run ./e2e/redisseed <host:port> drop    (delete them again)
//	go run ./e2e/redisseed <host:port> get <db> <key>   (the key as JSON: type, ttl and value, to compare)
//	go run ./e2e/redisseed <host:port> do <db> <command> <arg>…   (one command, as someone else would)
//	go run ./e2e/redisseed <host:port> hold <name>   (a named client that waits until it is ended)
//	go run ./e2e/redisseed <host:port> sshd <user> <password>   (an SSH server that forwards to anywhere; prints its address)
//
// It only writes keys named spydb_test:*, so a Redis with real data in it
// keeps that data. reset sets slowlog-log-slower-than to 0 (every command
// goes in the slow log, for the Monitor's test); drop sets it back to 10000,
// Redis's default.
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
	"golang.org/x/crypto/ssh"
)

const prefix = "spydb_test:"

func main() {
	if len(os.Args) < 3 {
		fail("usage: redisseed <host:port> reset|drop|get|do|hold|sshd …")
	}
	addr, action, args := os.Args[1], os.Args[2], os.Args[3:]
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	switch action {
	case "reset":
		for _, db := range []int{0, 3} {
			clear(ctx, addr, db)
		}
		seed(ctx, addr)
	case "drop":
		for _, db := range []int{0, 3} {
			clear(ctx, addr, db)
		}
		c := client(addr, 0)
		check(c.ConfigSet(ctx, "slowlog-log-slower-than", "10000").Err())
	case "get":
		need(args, 2)
		db, _ := strconv.Atoi(args[0])
		get(ctx, client(addr, db), args[1])
	case "do":
		need(args, 2)
		db, _ := strconv.Atoi(args[0])
		if len(args) < 3 || !strings.HasPrefix(args[2], prefix) {
			fail("do: the command's first argument must be a " + prefix + "* key")
		}
		cmd := make([]any, 0, len(args)-1)
		for _, a := range args[1:] {
			cmd = append(cmd, a)
		}
		v, err := client(addr, db).Do(ctx, cmd...).Result()
		check(err)
		out, _ := json.Marshal(v)
		fmt.Println(string(out))
	case "hold":
		need(args, 1)
		hold(addr, args[0])
	case "sshd":
		need(args, 2)
		sshd(args[0], args[1])
	default:
		fail("unknown action " + action)
	}
}

func client(addr string, db int) *redis.Client {
	return redis.NewClient(&redis.Options{Addr: addr, DB: db, Protocol: 2, DisableIdentity: true})
}

// clear deletes every spydb_test:* key of one database (SCAN, never KEYS).
func clear(ctx context.Context, addr string, db int) {
	c := client(addr, db)
	defer c.Close()
	iter := c.Scan(ctx, 0, prefix+"*", 500).Iterator()
	var keys []string
	for iter.Next(ctx) {
		keys = append(keys, iter.Val())
	}
	check(iter.Err())
	for i := 0; i < len(keys); i += 500 {
		check(c.Del(ctx, keys[i:min(i+500, len(keys))]...).Err())
	}
}

func seed(ctx context.Context, addr string) {
	c := client(addr, 0)
	defer c.Close()
	p := c.TxPipeline()
	p.HSet(ctx, prefix+"user:1", "name", "Ada", "email", "ada@example.com", "age", "36")
	p.HSet(ctx, prefix+"user:2", "name", "Linus", "email", "linus@example.com")
	p.Set(ctx, prefix+"greeting", "hello", 0)
	p.Set(ctx, prefix+"json", `{"a":1,"b":[1,2],"c":{"d":"e"}}`, 0)
	p.RPush(ctx, prefix+"queue", "a", "b", "c")
	p.SAdd(ctx, prefix+"tags", "red", "green", "blue")
	p.ZAdd(ctx, prefix+"board", redis.Z{Score: 10, Member: "ann"}, redis.Z{Score: 20, Member: "bob"})
	p.XAdd(ctx, &redis.XAddArgs{Stream: prefix + "events", ID: "1-1", Values: []string{"kind", "signup", "who", "ann"}})
	p.XAdd(ctx, &redis.XAddArgs{Stream: prefix + "events", ID: "2-1", Values: []string{"kind", "login", "who", "bob"}})
	p.Set(ctx, prefix+"ttl", "short-lived", time.Hour)
	p.Set(ctx, prefix+"bin", string([]byte{0x00, 0xff, 0x10, 0x80}), 0)
	p.Set(ctx, prefix+"gone", "to delete", 0)
	p.Set(ctx, prefix+"pick:a", "1", 0)
	p.Set(ctx, prefix+"pick:b", "2", 0)
	many := make([]any, 450)
	for i := range many {
		many[i] = fmt.Sprintf("item %d", i)
	}
	p.RPush(ctx, prefix+"many", many...)
	_, err := p.Exec(ctx)
	check(err)
	o := client(addr, 3)
	defer o.Close()
	check(o.Set(ctx, prefix+"other", "in db3", 0).Err())
	check(c.ConfigSet(ctx, "slowlog-log-slower-than", "0").Err())
	check(c.SlowLogReset(ctx).Err())
}

// get prints a key: {"type", "ttl" (seconds, -1 none, -2 missing), "value"},
// the value in a fixed order (hash fields, set members sorted).
func get(ctx context.Context, c *redis.Client, key string) {
	typ, err := c.Type(ctx, key).Result()
	check(err)
	ttl, err := c.TTL(ctx, key).Result()
	check(err)
	secs := int64(ttl / time.Second)
	if ttl < 0 {
		secs = int64(ttl) // -1 / -2 come as they are
	}
	var value any
	switch typ {
	case "string":
		value, err = c.Get(ctx, key).Result()
	case "hash":
		value, err = c.HGetAll(ctx, key).Result()
	case "list":
		value, err = c.LRange(ctx, key, 0, -1).Result()
	case "set":
		var m []string
		m, err = c.SMembers(ctx, key).Result()
		sort.Strings(m)
		value = m
	case "zset":
		var z []redis.Z
		z, err = c.ZRangeWithScores(ctx, key, 0, -1).Result()
		pairs := []any{}
		for _, x := range z {
			pairs = append(pairs, x.Member, x.Score)
		}
		value = pairs
	case "stream":
		var x []redis.XMessage
		x, err = c.XRange(ctx, key, "-", "+").Result()
		value = x
	}
	check(err)
	out, _ := json.Marshal(map[string]any{"type": typ, "ttl": secs, "value": value})
	fmt.Println(string(out))
}

// hold keeps a named connection open until Redis ends it (CLIENT KILL),
// then says so and exits 0.
func hold(addr, name string) {
	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	check(err)
	fmt.Fprintf(conn, "*3\r\n$6\r\nCLIENT\r\n$7\r\nSETNAME\r\n$%d\r\n%s\r\n", len(name), name)
	buf := make([]byte, 64)
	n, err := conn.Read(buf)
	check(err)
	if !strings.HasPrefix(string(buf[:n]), "+OK") {
		fail("SETNAME: " + string(buf[:n]))
	}
	fmt.Println("held")
	io.Copy(io.Discard, conn) // returns when Redis closes it
	fmt.Println("ended")
}

// sshd is an SSH server on 127.0.0.1 (a free port) that takes one user and
// password and forwards direct-tcpip channels: the Redis SSH tunnel's test.
func sshd(user, password string) {
	_, key, err := ed25519.GenerateKey(rand.Reader)
	check(err)
	signer, err := ssh.NewSignerFromKey(key)
	check(err)
	conf := &ssh.ServerConfig{PasswordCallback: func(c ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
		if c.User() == user && string(p) == password {
			return nil, nil
		}
		return nil, fmt.Errorf("no")
	}}
	conf.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	check(err)
	fmt.Println(ln.Addr().String())
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go func() {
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
}

func need(args []string, n int) {
	if len(args) < n {
		fail(fmt.Sprintf("this action needs %d arguments", n))
	}
}

func check(err error) {
	if err != nil {
		fail(err.Error())
	}
}

func fail(msg string) {
	fmt.Fprintln(os.Stderr, "redisseed: "+msg)
	os.Exit(1)
}
