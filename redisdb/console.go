package redisdb

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// The console runs one Redis command. Commands that would hang the
// connection, change it under SpyDB, or stop the server are refused; ones
// that can hurt a busy or shared server (KEYS, FLUSHDB…) run only after a
// yes in the screen (confirmed).

// Reply is a command's answer as a tree.
type Reply struct {
	Kind  string  `json:"kind"` // text, number, nil, list, error
	Text  string  `json:"text"`
	Items []Reply `json:"items"`
}

// ConsoleResult is what one command gave.
type ConsoleResult struct {
	Command string `json:"command"`
	Reply   Reply  `json:"reply"`
	Ms      int64  `json:"ms"`
	Confirm string `json:"confirm"` // the command needs a yes first: why (nothing was run)
}

// never: refused, with the reason.
var never = map[string]string{
	"MONITOR": "it streams every command for ever: use the Monitor tab", "SUBSCRIBE": "it waits for messages for ever", "PSUBSCRIBE": "it waits for messages for ever",
	"SSUBSCRIBE": "it waits for messages for ever", "SYNC": "it is for replicas", "PSYNC": "it is for replicas", "SHUTDOWN": "it stops the server",
	"DEBUG": "it can crash or freeze the server", "SELECT": "it would change the database under SpyDB: use the database picker", "QUIT": "it closes SpyDB’s connection",
	"RESET": "it would reset SpyDB’s connection", "AUTH": "sign in with the connect form", "HELLO": "it changes the protocol of SpyDB’s connection", "CLIENT REPLY": "SpyDB would lose the answers",
}

// risky: run only after a yes, with the reason shown.
var risky = map[string]string{
	"KEYS":             "KEYS reads every key in one go and blocks the server meanwhile (SCAN, or the key list, doesn’t)",
	"FLUSHDB":          "it deletes every key in this database",
	"FLUSHALL":         "it deletes every key in every database of the server",
	"CONFIG SET":       "it changes the server’s settings",
	"CONFIG REWRITE":   "it rewrites the server’s config file",
	"CONFIG RESETSTAT": "it resets the server’s statistics",
	"SCRIPT FLUSH":     "it removes every cached script",
	"FUNCTION FLUSH":   "it removes every function",
	"FUNCTION DELETE":  "it removes a library of functions",
	"SWAPDB":           "it swaps two databases",
	"MIGRATE":          "it moves keys to another server",
	"REPLICAOF":        "it makes this server a replica of another",
	"SLAVEOF":          "it makes this server a replica of another",
	"ACL SETUSER":      "it changes a user’s rights",
	"ACL DELUSER":      "it deletes users",
	"CLIENT KILL":      "it closes other clients’ connections",
	"BGREWRITEAOF":     "it rewrites the append-only file (heavy on disk)",
	"BGSAVE":           "it forks the server to save it (heavy on memory)",
	"SAVE":             "it saves the dataset and blocks the server meanwhile",
	"FAILOVER":         "it switches the master",
}

const consoleTimeout = 30 * time.Second

// RunCommand runs one command line ("HGETALL user:1", quotes for spaces).
func (s *Service) RunCommand(ctx context.Context, line string, confirmed bool) (ConsoleResult, error) {
	client, _, err := s.connected()
	if err != nil {
		return ConsoleResult{}, err
	}
	args, err := splitCommand(line)
	if err != nil {
		return ConsoleResult{}, err
	}
	if len(args) == 0 {
		return ConsoleResult{}, errors.New("Write a command first.")
	}
	name := strings.ToUpper(args[0])
	two := name
	if len(args) > 1 {
		two = name + " " + strings.ToUpper(args[1])
	}
	out := ConsoleResult{Command: strings.Join(quoteArgs(args), " ")}
	for _, k := range []string{two, name} {
		if why, ok := never[k]; ok {
			return out, fmt.Errorf("SpyDB doesn’t run %s here: %s.", k, why)
		}
	}
	if !confirmed {
		for _, k := range []string{two, name} {
			if why, ok := risky[k]; ok {
				out.Confirm = why
				return out, nil
			}
		}
	}
	ctx, cancel := context.WithTimeout(ctx, consoleTimeout)
	defer cancel()
	vals := make([]any, len(args))
	for i, a := range args {
		vals[i] = a
	}
	started := time.Now()
	res, err := client.Do(ctx, vals...).Result()
	out.Ms = time.Since(started).Milliseconds()
	switch {
	case errors.Is(err, redis.Nil):
		out.Reply = Reply{Kind: "nil"}
	case err != nil && ctx.Err() != nil:
		return out, errors.New("The command took longer than 30 s and was stopped.")
	case err != nil:
		out.Reply = Reply{Kind: "error", Text: err.Error()}
	default:
		out.Reply = replyOf(res)
	}
	return out, nil
}

func replyOf(v any) Reply {
	switch x := v.(type) {
	case nil:
		return Reply{Kind: "nil"}
	case string:
		t := textOf(x)
		if t.Binary {
			return Reply{Kind: "text", Text: "0x" + t.Text}
		}
		return Reply{Kind: "text", Text: t.Text}
	case int64:
		return Reply{Kind: "number", Text: strconv.FormatInt(x, 10)}
	case float64:
		return Reply{Kind: "number", Text: strconv.FormatFloat(x, 'g', -1, 64)}
	case bool:
		return Reply{Kind: "number", Text: map[bool]string{true: "1", false: "0"}[x]}
	case error:
		return Reply{Kind: "error", Text: x.Error()}
	case []any:
		r := Reply{Kind: "list", Items: make([]Reply, len(x))}
		for i, item := range x {
			r.Items[i] = replyOf(item)
		}
		return r
	case map[any]any:
		r := Reply{Kind: "list"}
		for k, val := range x {
			r.Items = append(r.Items, replyOf(k), replyOf(val))
		}
		return r
	}
	return Reply{Kind: "text", Text: fmt.Sprint(v)}
}

// splitCommand splits a command line as redis-cli does: spaces between
// arguments, "double" or 'single' quotes around one with spaces, and in
// double quotes \n \t \" \\ and \xHH.
func splitCommand(line string) ([]string, error) {
	var out []string
	var cur strings.Builder
	in, quote := false, byte(0)
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch {
		case quote != 0:
			if c == quote {
				quote = 0
				if i+1 < len(line) && line[i+1] != ' ' && line[i+1] != '\t' {
					return nil, errors.New("A closing quote must be followed by a space.")
				}
				continue
			}
			if quote == '"' && c == '\\' && i+1 < len(line) {
				i++
				switch line[i] {
				case 'n':
					cur.WriteByte('\n')
				case 't':
					cur.WriteByte('\t')
				case 'r':
					cur.WriteByte('\r')
				case 'x':
					if i+2 < len(line) {
						if b, err := strconv.ParseUint(line[i+1:i+3], 16, 8); err == nil {
							cur.WriteByte(byte(b))
							i += 2
							continue
						}
					}
					cur.WriteByte('x')
				default:
					cur.WriteByte(line[i])
				}
				continue
			}
			cur.WriteByte(c)
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			if in {
				out = append(out, cur.String())
				cur.Reset()
				in = false
			}
		case c == '"' || c == '\'':
			if in && cur.Len() > 0 {
				return nil, errors.New("A quote must start an argument.")
			}
			quote, in = c, true
		default:
			cur.WriteByte(c)
			in = true
		}
	}
	if quote != 0 {
		return nil, errors.New("A quote isn’t closed.")
	}
	if in {
		out = append(out, cur.String())
	}
	return out, nil
}

func quoteArgs(args []string) []string {
	out := make([]string, len(args))
	for i, a := range args {
		if a == "" || strings.ContainsAny(a, " \t\n\"'") {
			out[i] = strconv.Quote(a)
		} else {
			out[i] = a
		}
	}
	return out
}
