package redisdb

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// Changes to keys. Each one is held to what the screen loaded: under WATCH,
// SpyDB first checks the key is still of the type loaded and the field,
// item or member still holds the value loaded, then writes in MULTI/EXEC.
// If anyone changes the key between the check and the write, Redis drops
// the write (EXEC fails), and nothing is changed.

// Old is a value as the screen loaded it (Text, with its binary flag).
type Old struct {
	Text   string `json:"text"`
	Binary bool   `json:"binary"`
}

func (o Old) raw() (string, error) {
	if !o.Binary {
		return o.Text, nil
	}
	b, err := hex.DecodeString(o.Text)
	if err != nil {
		return "", errors.New("The value loaded isn’t valid hex.")
	}
	return string(b), nil
}

// KeyChange is one change to one key.
type KeyChange struct {
	Key      string   `json:"key"`
	Type     string   `json:"type"`     // the key's type as loaded
	Action   string   `json:"action"`   // set-string, set-field, delete-field, set-item, push-head, push-tail, delete-item, add-member, delete-member, set-scored, delete-scored, add-entry, delete-entry
	Field    string   `json:"field"`    // a hash field, set or sorted-set member, stream entry id
	Old      *Old     `json:"old"`      // the value loaded (nil: there was none: a new field or member)
	OldScore *float64 `json:"oldScore"` // a sorted-set member's score loaded (nil: a new member)
	Index    int64    `json:"index"`    // a list item's position
	Value    string   `json:"value"`    // the new value (or score, as text, for a sorted set)
	Pairs    []string `json:"pairs"`    // a new stream entry: field, value, field, value…
}

var errChanged = errors.New("changed meanwhile")

// ChangeKey makes one change, checked as above.
func (s *Service) ChangeKey(ctx context.Context, c KeyChange) error {
	client, info, err := s.connected()
	if err != nil {
		return err
	}
	if info.Role == "replica" {
		return errors.New("This server is a replica: it refuses writes. Nothing changed.")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	err = client.Watch(ctx, func(tx *redis.Tx) error { return change(ctx, tx, c) }, c.Key)
	if errors.Is(err, redis.TxFailedErr) {
		return fmt.Errorf("%s changed while it was being saved (someone else wrote to it). Nothing changed: reload to see it.", c.Key)
	}
	return changeError(err)
}

func change(ctx context.Context, tx *redis.Tx, c KeyChange) error {
	typ, err := tx.Type(ctx, c.Key).Result()
	if err != nil {
		return err
	}
	if typ == "none" {
		return fmt.Errorf("%s isn’t there any more (it was deleted, or it expired). Nothing changed.", c.Key)
	}
	if typ != c.Type {
		return fmt.Errorf("%s is a %s now, not the %s you loaded. Nothing changed: reload it.", c.Key, typ, c.Type)
	}
	old := ""
	if c.Old != nil {
		if old, err = c.Old.raw(); err != nil {
			return err
		}
	}
	changed := func(what string) error {
		return fmt.Errorf("%s: %s changed since you loaded it. Nothing changed: reload to see it.", c.Key, what)
	}
	exec := func(fn func(redis.Pipeliner) error) error {
		_, err := tx.TxPipelined(ctx, fn)
		return err
	}
	switch c.Action {
	case "set-string":
		if c.Old == nil {
			return errors.New("The value loaded is missing.")
		}
		now, err := tx.Get(ctx, c.Key).Result()
		if err != nil {
			return err
		}
		if now != old {
			return changed("its value")
		}
		return exec(func(p redis.Pipeliner) error {
			return p.SetArgs(ctx, c.Key, c.Value, redis.SetArgs{KeepTTL: true}).Err()
		})
	case "set-field", "delete-field":
		now, err := tx.HGet(ctx, c.Key, c.Field).Result()
		exists := err == nil
		if err != nil && !errors.Is(err, redis.Nil) {
			return err
		}
		if c.Old == nil && exists {
			return fmt.Errorf("%s already has a field %q. Nothing changed.", c.Key, c.Field)
		}
		if c.Old != nil && (!exists || now != old) {
			return changed(fmt.Sprintf("the field %q", c.Field))
		}
		if c.Action == "delete-field" {
			if c.Old == nil {
				return errors.New("The value loaded is missing.")
			}
			return exec(func(p redis.Pipeliner) error { return p.HDel(ctx, c.Key, c.Field).Err() })
		}
		return exec(func(p redis.Pipeliner) error { return p.HSet(ctx, c.Key, c.Field, c.Value).Err() })
	case "set-item", "delete-item":
		if c.Old == nil {
			return errors.New("The value loaded is missing.")
		}
		now, err := tx.LIndex(ctx, c.Key, c.Index).Result()
		if errors.Is(err, redis.Nil) || err == nil && now != old {
			return changed(fmt.Sprintf("the item at %d", c.Index))
		}
		if err != nil {
			return err
		}
		if c.Action == "set-item" {
			return exec(func(p redis.Pipeliner) error { return p.LSet(ctx, c.Key, c.Index, c.Value).Err() })
		}
		// That one item, not another with the same value: mark it, then remove the mark.
		mark := "\x00spydb-delete-" + newID()
		return exec(func(p redis.Pipeliner) error {
			p.LSet(ctx, c.Key, c.Index, mark)
			return p.LRem(ctx, c.Key, 1, mark).Err()
		})
	case "push-head", "push-tail":
		return exec(func(p redis.Pipeliner) error {
			if c.Action == "push-head" {
				return p.LPush(ctx, c.Key, c.Value).Err()
			}
			return p.RPush(ctx, c.Key, c.Value).Err()
		})
	case "add-member", "delete-member":
		member := c.Field
		if c.Action == "add-member" {
			member = c.Value
		}
		in, err := tx.SIsMember(ctx, c.Key, member).Result()
		if err != nil {
			return err
		}
		if c.Action == "add-member" {
			if in {
				return fmt.Errorf("%s already has %q. Nothing changed.", c.Key, member)
			}
			if c.Old != nil { // a member renamed: the old one must still be there
				if was, err := tx.SIsMember(ctx, c.Key, old).Result(); err != nil || !was {
					return changed(fmt.Sprintf("the member %q", old))
				}
			}
			return exec(func(p redis.Pipeliner) error {
				if c.Old != nil {
					p.SRem(ctx, c.Key, old)
				}
				return p.SAdd(ctx, c.Key, member).Err()
			})
		}
		if !in {
			return changed(fmt.Sprintf("the member %q", member))
		}
		return exec(func(p redis.Pipeliner) error { return p.SRem(ctx, c.Key, member).Err() })
	case "set-scored", "delete-scored":
		score, err := tx.ZScore(ctx, c.Key, c.Field).Result()
		exists := err == nil
		if err != nil && !errors.Is(err, redis.Nil) {
			return err
		}
		if c.OldScore == nil && exists {
			return fmt.Errorf("%s already has %q. Nothing changed.", c.Key, c.Field)
		}
		if c.OldScore != nil && (!exists || score != *c.OldScore) {
			return changed(fmt.Sprintf("the score of %q", c.Field))
		}
		if c.Action == "delete-scored" {
			if c.OldScore == nil {
				return errors.New("The score loaded is missing.")
			}
			return exec(func(p redis.Pipeliner) error { return p.ZRem(ctx, c.Key, c.Field).Err() })
		}
		v, err := strconv.ParseFloat(strings.TrimSpace(c.Value), 64)
		if err != nil || math.IsNaN(v) {
			return fmt.Errorf("The score must be a number, not %q. Nothing changed.", c.Value)
		}
		return exec(func(p redis.Pipeliner) error { return p.ZAdd(ctx, c.Key, redis.Z{Score: v, Member: c.Field}).Err() })
	case "add-entry":
		if len(c.Pairs) == 0 || len(c.Pairs)%2 != 0 {
			return errors.New("A stream entry needs fields with values. Nothing changed.")
		}
		values := make([]any, len(c.Pairs))
		for i, v := range c.Pairs {
			values[i] = v
		}
		return exec(func(p redis.Pipeliner) error {
			return p.XAdd(ctx, &redis.XAddArgs{Stream: c.Key, Values: values}).Err()
		})
	case "delete-entry":
		got, err := tx.XRangeN(ctx, c.Key, c.Field, c.Field, 1).Result()
		if err != nil {
			return err
		}
		if len(got) == 0 {
			return changed(fmt.Sprintf("the entry %s", c.Field))
		}
		return exec(func(p redis.Pipeliner) error { return p.XDel(ctx, c.Key, c.Field).Err() })
	}
	return fmt.Errorf("Unknown change %q.", c.Action)
}

// SetTTL sets a key's expiry: ttlMs > 0 expires it in that many milliseconds; -1 keeps it for good.
func (s *Service) SetTTL(ctx context.Context, key, typ string, ttlMs int64) error {
	client, info, err := s.connected()
	if err != nil {
		return err
	}
	if info.Role == "replica" {
		return errors.New("This server is a replica: it refuses writes. Nothing changed.")
	}
	if ttlMs == 0 || ttlMs < -1 {
		return errors.New("The expiry must be more than 0 (or none).")
	}
	err = client.Watch(ctx, func(tx *redis.Tx) error {
		now, err := tx.Type(ctx, key).Result()
		if err != nil {
			return err
		}
		if now != typ {
			return fmt.Errorf("%s isn’t the %s you loaded any more. Nothing changed.", key, typ)
		}
		_, err = tx.TxPipelined(ctx, func(p redis.Pipeliner) error {
			if ttlMs == -1 {
				return p.Persist(ctx, key).Err()
			}
			return p.PExpire(ctx, key, time.Duration(ttlMs)*time.Millisecond).Err()
		})
		return err
	}, key)
	if errors.Is(err, redis.TxFailedErr) {
		return fmt.Errorf("%s changed meanwhile. Nothing changed.", key)
	}
	return changeError(err)
}

// RenameKey renames a key, never over another key (RENAMENX).
func (s *Service) RenameKey(ctx context.Context, key, typ, to string) error {
	client, info, err := s.connected()
	if err != nil {
		return err
	}
	if info.Role == "replica" {
		return errors.New("This server is a replica: it refuses writes. Nothing changed.")
	}
	if to == "" || to == key {
		return errors.New("Enter a new name.")
	}
	err = client.Watch(ctx, func(tx *redis.Tx) error {
		now, err := tx.Type(ctx, key).Result()
		if err != nil {
			return err
		}
		if now != typ {
			return fmt.Errorf("%s isn’t the %s you loaded any more. Nothing changed.", key, typ)
		}
		var ok *redis.BoolCmd
		_, err = tx.TxPipelined(ctx, func(p redis.Pipeliner) error { ok = p.RenameNX(ctx, key, to); return nil })
		if err != nil {
			return err
		}
		if !ok.Val() {
			return fmt.Errorf("A key named %q exists already. Nothing changed.", to)
		}
		return nil
	}, key, to)
	if errors.Is(err, redis.TxFailedErr) {
		return fmt.Errorf("%s changed meanwhile. Nothing changed.", key)
	}
	return changeError(err)
}

// KeyRef is a key as the list loaded it: its name and type.
type KeyRef struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// DeleteKeys deletes exactly these keys, all or none: each must still be of
// the type loaded (a key made again with another type meanwhile stays).
func (s *Service) DeleteKeys(ctx context.Context, keys []KeyRef) (int, error) {
	client, info, err := s.connected()
	if err != nil {
		return 0, err
	}
	if info.Role == "replica" {
		return 0, errors.New("This server is a replica: it refuses writes. Nothing was deleted.")
	}
	if len(keys) == 0 {
		return 0, nil
	}
	if len(keys) > 10000 {
		return 0, errors.New("Delete at most 10,000 keys at a time.")
	}
	names := make([]string, len(keys))
	for i, k := range keys {
		names[i] = k.Name
	}
	var deleted int64
	err = client.Watch(ctx, func(tx *redis.Tx) error {
		for _, k := range keys {
			now, err := tx.Type(ctx, k.Name).Result()
			if err != nil {
				return err
			}
			if now == "none" {
				return fmt.Errorf("%s isn’t there any more. Nothing was deleted: reload the keys.", k.Name)
			}
			if now != k.Type {
				return fmt.Errorf("%s is a %s now, not the %s you loaded. Nothing was deleted.", k.Name, now, k.Type)
			}
		}
		var cmd *redis.IntCmd
		_, err := tx.TxPipelined(ctx, func(p redis.Pipeliner) error { cmd = p.Unlink(ctx, names...); return nil })
		if err == nil {
			deleted = cmd.Val()
		}
		return err
	}, names...)
	if errors.Is(err, redis.TxFailedErr) {
		return 0, errors.New("One of the keys changed while it was being deleted. Nothing was deleted: reload the keys.")
	}
	return int(deleted), changeError(err)
}

// NewKey is a key to make: its type, name, a first value, and an expiry.
type NewKey struct {
	Name  string   `json:"name"`
	Type  string   `json:"type"`
	Value string   `json:"value"` // string; a list item; a set member; a sorted-set member
	Field string   `json:"field"` // hash field
	Score float64  `json:"score"` // sorted-set score
	Pairs []string `json:"pairs"` // stream entry fields and values
	TTLMs int64    `json:"ttlMs"` // > 0: expires; else none
}

// CreateKey makes a key that doesn't exist yet: it never writes over one.
func (s *Service) CreateKey(ctx context.Context, k NewKey) error {
	client, info, err := s.connected()
	if err != nil {
		return err
	}
	if info.Role == "replica" {
		return errors.New("This server is a replica: it refuses writes.")
	}
	if strings.TrimSpace(k.Name) == "" {
		return errors.New("Enter the key’s name.")
	}
	err = client.Watch(ctx, func(tx *redis.Tx) error {
		n, err := tx.Exists(ctx, k.Name).Result()
		if err != nil {
			return err
		}
		if n > 0 {
			return fmt.Errorf("A key named %q exists already. Nothing changed.", k.Name)
		}
		_, err = tx.TxPipelined(ctx, func(p redis.Pipeliner) error {
			switch k.Type {
			case "string":
				p.Set(ctx, k.Name, k.Value, 0)
			case "hash":
				if k.Field == "" {
					return errors.New("Enter the first field.")
				}
				p.HSet(ctx, k.Name, k.Field, k.Value)
			case "list":
				p.RPush(ctx, k.Name, k.Value)
			case "set":
				p.SAdd(ctx, k.Name, k.Value)
			case "zset":
				p.ZAdd(ctx, k.Name, redis.Z{Score: k.Score, Member: k.Value})
			case "stream":
				if len(k.Pairs) == 0 || len(k.Pairs)%2 != 0 {
					return errors.New("A stream entry needs fields with values.")
				}
				values := make([]any, len(k.Pairs))
				for i, v := range k.Pairs {
					values[i] = v
				}
				p.XAdd(ctx, &redis.XAddArgs{Stream: k.Name, Values: values})
			default:
				return fmt.Errorf("SpyDB can’t make a %q key.", k.Type)
			}
			if k.TTLMs > 0 {
				p.PExpire(ctx, k.Name, time.Duration(k.TTLMs)*time.Millisecond)
			}
			return nil
		})
		return err
	}, k.Name)
	if errors.Is(err, redis.TxFailedErr) {
		return fmt.Errorf("A key named %q was made meanwhile. Nothing changed.", k.Name)
	}
	return changeError(err)
}

func changeError(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "READONLY"):
		return errors.New("This server is a replica: it refuses writes. Nothing changed.")
	case strings.Contains(msg, "NOPERM"):
		return fmt.Errorf("This user may not do that (%s). Nothing changed.", msg)
	case strings.Contains(msg, "OOM"):
		return errors.New("Redis is out of memory (maxmemory) and refused the write. Nothing changed.")
	}
	return err
}
