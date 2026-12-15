package redisdb

import (
	"context"
	"errors"
	"fmt"
	"strconv"

	"github.com/redis/go-redis/v9"
)

// KeyValue is a key and a page of its value, by its type.
type KeyValue struct {
	Name     string        `json:"name"`
	Type     string        `json:"type"`
	TTLMs    int64         `json:"ttlMs"`
	Memory   int64         `json:"memory"`   // bytes, as MEMORY USAGE says; -1 if unknown
	Length   int64         `json:"length"`   // elements (fields, items, members, entries); bytes for a string
	Encoding string        `json:"encoding"` // OBJECT ENCODING: listpack, hashtable…
	String   *Text         `json:"string"`
	Fields   []Field       `json:"fields"`  // hash
	Items    []Item        `json:"items"`   // list, from Index
	Members  []Text        `json:"members"` // set
	Scored   []Scored      `json:"scored"`  // sorted set, lowest score first
	Entries  []StreamEntry `json:"entries"` // stream, oldest first
	Next     string        `json:"next"`    // where the next page starts ("" when there is none)
}

type Field struct {
	Name  Text `json:"name"`
	Value Text `json:"value"`
}
type Item struct {
	Index int64 `json:"index"`
	Value Text  `json:"value"`
}
type Scored struct {
	Member Text    `json:"member"`
	Score  float64 `json:"score"`
}
type StreamEntry struct {
	ID     string  `json:"id"`
	Fields []Field `json:"fields"`
}

const pageSize = 200

// ReadKey reads a key and one page of its value: from is where the page
// starts ("" for the first): a cursor for a hash or set, a position for a
// list or sorted set, an entry id for a stream. A key that doesn't exist is
// an error that says so.
func (s *Service) ReadKey(ctx context.Context, key, from string) (KeyValue, error) {
	client, _, err := s.connected()
	if err != nil {
		return KeyValue{}, err
	}
	kv := KeyValue{Name: key, Memory: -1}
	pipe := client.Pipeline()
	typ := pipe.Type(ctx, key)
	ttl := pipe.PTTL(ctx, key)
	enc := pipe.ObjectEncoding(ctx, key)
	mem := pipe.MemoryUsage(ctx, key)
	_, _ = pipe.Exec(ctx) // MEMORY and OBJECT may be refused (ACL): the rest stays
	if typ.Err() != nil {
		return KeyValue{}, typ.Err()
	}
	kv.Type, kv.TTLMs, kv.Encoding = typ.Val(), ttlMs(ttl.Val()), enc.Val()
	if mem.Err() == nil {
		kv.Memory = mem.Val()
	}
	switch kv.Type {
	case "none":
		return KeyValue{}, fmt.Errorf("The key %q isn’t there (any more).", key)
	case "string":
		raw, err := client.Get(ctx, key).Result()
		if err != nil && !errors.Is(err, redis.Nil) {
			return KeyValue{}, err
		}
		t := textOf(raw)
		kv.String, kv.Length = &t, int64(len(raw))
	case "hash":
		cur, err := parseCursor(from)
		if err != nil {
			return KeyValue{}, err
		}
		pairs, next, err := client.HScan(ctx, key, cur, "*", pageSize).Result()
		if err != nil {
			return KeyValue{}, err
		}
		for i := 0; i+1 < len(pairs); i += 2 {
			kv.Fields = append(kv.Fields, Field{Name: textOf(pairs[i]), Value: textOf(pairs[i+1])})
		}
		kv.Length, _ = client.HLen(ctx, key).Result()
		if next != 0 {
			kv.Next = formatCursor(next)
		}
	case "list":
		start := parseOffset(from)
		vals, err := client.LRange(ctx, key, start, start+pageSize-1).Result()
		if err != nil {
			return KeyValue{}, err
		}
		for i, v := range vals {
			kv.Items = append(kv.Items, Item{Index: start + int64(i), Value: textOf(v)})
		}
		kv.Length, _ = client.LLen(ctx, key).Result()
		if start+int64(len(vals)) < kv.Length {
			kv.Next = strconv.FormatInt(start+int64(len(vals)), 10)
		}
	case "set":
		cur, err := parseCursor(from)
		if err != nil {
			return KeyValue{}, err
		}
		members, next, err := client.SScan(ctx, key, cur, "*", pageSize).Result()
		if err != nil {
			return KeyValue{}, err
		}
		for _, m := range members {
			kv.Members = append(kv.Members, textOf(m))
		}
		kv.Length, _ = client.SCard(ctx, key).Result()
		if next != 0 {
			kv.Next = formatCursor(next)
		}
	case "zset":
		start := parseOffset(from)
		vals, err := client.ZRangeWithScores(ctx, key, start, start+pageSize-1).Result()
		if err != nil {
			return KeyValue{}, err
		}
		for _, z := range vals {
			kv.Scored = append(kv.Scored, Scored{Member: textOf(fmt.Sprint(z.Member)), Score: z.Score})
		}
		kv.Length, _ = client.ZCard(ctx, key).Result()
		if start+int64(len(vals)) < kv.Length {
			kv.Next = strconv.FormatInt(start+int64(len(vals)), 10)
		}
	case "stream":
		startID := "-"
		if from != "" {
			startID = "(" + from // after the last entry shown
		}
		msgs, err := client.XRangeN(ctx, key, startID, "+", pageSize).Result()
		if err != nil {
			return KeyValue{}, err
		}
		for _, m := range msgs {
			e := StreamEntry{ID: m.ID}
			for f, v := range m.Values {
				e.Fields = append(e.Fields, Field{Name: textOf(f), Value: textOf(fmt.Sprint(v))})
			}
			kv.Entries = append(kv.Entries, e)
		}
		kv.Length, _ = client.XLen(ctx, key).Result()
		if len(msgs) == pageSize {
			kv.Next = msgs[len(msgs)-1].ID
		}
	default:
		return KeyValue{}, fmt.Errorf("SpyDB can’t show a %s key yet.", kv.Type)
	}
	return kv, nil
}

func parseCursor(c string) (uint64, error) {
	if c == "" {
		return 0, nil
	}
	n, err := strconv.ParseUint(c, 10, 64)
	if err != nil {
		return 0, errors.New("That isn’t a SCAN cursor.")
	}
	return n, nil
}

func formatCursor(c uint64) string { return strconv.FormatUint(c, 10) }

func parseOffset(c string) int64 {
	n, err := strconv.ParseInt(c, 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}
