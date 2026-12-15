package redisdb

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"
)

// Keys are listed with SCAN, never KEYS: KEYS reads the whole keyspace in
// one go and blocks a busy server; SCAN walks it a little at a time.

// KeyInfo is one key in the list.
type KeyInfo struct {
	Name  string `json:"name"`
	Type  string `json:"type"`  // string, hash, list, set, zset, stream; "" if it went meanwhile
	TTLMs int64  `json:"ttlMs"` // milliseconds left; -1 for no expiry
}

// KeyPage is a part of the keyspace: the keys found, and the cursor to go on
// from ("0": the whole keyspace was walked).
type KeyPage struct {
	Keys    []KeyInfo `json:"keys"`
	Cursor  string    `json:"cursor"`
	Scanned int       `json:"scanned"` // SCAN calls made
	Total   int64     `json:"total"`   // DBSIZE: keys in the database
}

const (
	scanCount   = 1000 // the COUNT hint of each SCAN
	pageKeys    = 500  // a page stops at this many keys
	scanTimeout = 8 * time.Second
)

// ScanKeys walks the keyspace from cursor ("0" to start) for keys matching
// pattern (Redis glob: user:*, *session*; "" for all), until it has 500 or
// has walked it all, or 8 s went by. Each key comes with its type and TTL.
func (s *Service) ScanKeys(ctx context.Context, pattern, cursor string) (KeyPage, error) {
	client, _, err := s.connected()
	if err != nil {
		return KeyPage{}, err
	}
	if pattern == "" {
		pattern = "*"
	}
	ctx, cancel := context.WithTimeout(ctx, scanTimeout)
	defer cancel()
	cur, err := parseCursor(cursor)
	if err != nil {
		return KeyPage{}, err
	}
	page := KeyPage{Keys: []KeyInfo{}}
	var names []string
	seen := map[string]bool{} // SCAN can return a key twice
	for {
		keys, next, err := client.Scan(ctx, cur, pattern, scanCount).Result()
		if err != nil {
			if ctx.Err() != nil && page.Scanned > 0 {
				break // what was found so far, and the cursor to go on
			}
			return KeyPage{}, err
		}
		page.Scanned++
		for _, k := range keys {
			if !seen[k] {
				seen[k] = true
				names = append(names, k)
			}
		}
		cur = next
		if cur == 0 || len(names) >= pageKeys || ctx.Err() != nil {
			break
		}
	}
	page.Cursor = formatCursor(cur)
	infos, err := keyInfos(context.Background(), client, names)
	if err != nil {
		return KeyPage{}, err
	}
	page.Keys = infos
	page.Total, _ = client.DBSize(context.Background()).Result()
	return page, nil
}

// keyInfos reads each key's type and TTL in one round trip.
func keyInfos(ctx context.Context, client *redis.Client, names []string) ([]KeyInfo, error) {
	out := make([]KeyInfo, 0, len(names))
	if len(names) == 0 {
		return out, nil
	}
	pipe := client.Pipeline()
	types := make([]*redis.StatusCmd, len(names))
	ttls := make([]*redis.DurationCmd, len(names))
	for i, k := range names {
		types[i] = pipe.Type(ctx, k)
		ttls[i] = pipe.PTTL(ctx, k)
	}
	if _, err := pipe.Exec(ctx); err != nil && !errors.Is(err, redis.Nil) {
		return nil, err
	}
	for i, k := range names {
		info := KeyInfo{Name: k, Type: types[i].Val(), TTLMs: ttlMs(ttls[i].Val())}
		if info.Type == "none" {
			continue // it went between SCAN and TYPE
		}
		out = append(out, info)
	}
	return out, nil
}

// ttlMs: PTTL's answer in milliseconds; -1 for a key with no expiry.
func ttlMs(d time.Duration) int64 {
	if d < 0 {
		return -1
	}
	return d.Milliseconds()
}

// Text: a value as the screen shows it. Text that isn't UTF-8 (a binary
// value) shows as hex, flagged, so it can't be edited by mistake as text.
type Text struct {
	Text   string `json:"text"`
	Binary bool   `json:"binary"` // Text is hex of the bytes
	Size   int    `json:"size"`   // bytes
}

const maxText = 1 << 20 // a value is sent to the screen up to 1 MB

func textOf(raw string) Text {
	t := Text{Size: len(raw)}
	cut := raw
	if len(cut) > maxText {
		cut = cut[:maxText]
	}
	if utf8.ValidString(cut) || (len(raw) > maxText && utf8.ValidString(strings.ToValidUTF8(cut, ""))) {
		t.Text = strings.ToValidUTF8(cut, "")
		return t
	}
	t.Binary = true
	const hexdigits = "0123456789abcdef"
	b := make([]byte, 0, 2*len(cut))
	for i := 0; i < len(cut) && i < maxText/2; i++ {
		b = append(b, hexdigits[cut[i]>>4], hexdigits[cut[i]&15])
	}
	t.Text = string(b)
	return t
}
