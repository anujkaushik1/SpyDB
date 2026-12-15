package redisdb

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The Redis Monitor samples INFO every few seconds while its tab is on
// screen; the graphs come from the differences between samples. Its own
// commands are INFO, SLOWLOG GET and CLIENT LIST: cheap reads.

// MonitorSample is one moment of the server.
type MonitorSample struct {
	At           int64         `json:"at"` // Unix milliseconds
	Version      string        `json:"version"`
	Role         string        `json:"role"`
	UptimeS      int64         `json:"uptimeS"`
	UsedMemory   int64         `json:"usedMemory"`
	MaxMemory    int64         `json:"maxMemory"` // 0: no limit
	Policy       string        `json:"policy"`    // maxmemory-policy: what happens at the limit
	RSS          int64         `json:"rss"`
	Clients      int64         `json:"clients"`
	Blocked      int64         `json:"blocked"`
	OpsPerSec    int64         `json:"opsPerSec"` // Redis's own figure
	Commands     int64         `json:"commands"`  // counters, since the start
	Hits         int64         `json:"hits"`
	Misses       int64         `json:"misses"`
	Expired      int64         `json:"expired"`
	Evicted      int64         `json:"evicted"`
	NetIn        int64         `json:"netIn"`
	NetOut       int64         `json:"netOut"`
	Rejected     int64         `json:"rejected"`
	Keys         int64         `json:"keys"` // in every database
	Expires      int64         `json:"expires"`
	Replicas     int64         `json:"replicas"`
	CommandStats []CommandStat `json:"commandStats"` // by total time, most first
	SlowLog      []SlowEntry   `json:"slowLog"`
	SlowLogNote  string        `json:"slowLogNote"` // why there is none
	ClientList   []ClientInfo  `json:"clientList"`
	ClientsNote  string        `json:"clientsNote"`
}

// CommandStat is one command's totals (INFO commandstats).
type CommandStat struct {
	Name   string `json:"name"`
	Calls  int64  `json:"calls"`
	Usec   int64  `json:"usec"` // total microseconds
	Failed int64  `json:"failed"`
}

// SlowEntry is one command of the slow log.
type SlowEntry struct {
	ID      int64  `json:"id"`
	At      int64  `json:"at"` // Unix seconds
	Micros  int64  `json:"micros"`
	Command string `json:"command"`
	Client  string `json:"client"`
	Name    string `json:"name"`
}

// ClientInfo is one connected client (CLIENT LIST).
type ClientInfo struct {
	ID      int64  `json:"id"`
	Addr    string `json:"addr"`
	Name    string `json:"name"`
	AgeS    int64  `json:"ageS"`
	IdleS   int64  `json:"idleS"`
	DB      int64  `json:"db"`
	Command string `json:"command"` // the last one
	Self    bool   `json:"self"`    // SpyDB's own connection
}

// MonitorSample reads INFO, the slow log (the 50 newest) and the clients.
func (s *Service) MonitorSample(ctx context.Context) (MonitorSample, error) {
	client, _, err := s.connected()
	if err != nil {
		return MonitorSample{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	text, err := client.Info(ctx, "everything").Result()
	if err != nil {
		if text, err = client.Info(ctx).Result(); err != nil {
			return MonitorSample{}, err
		}
	}
	f := parseInfo(text)
	n := func(k string) int64 { v, _ := strconv.ParseInt(f[k], 10, 64); return v }
	out := MonitorSample{
		At: time.Now().UnixMilli(), Version: f["redis_version"], Role: f["role"], UptimeS: n("uptime_in_seconds"),
		UsedMemory: n("used_memory"), MaxMemory: n("maxmemory"), Policy: f["maxmemory_policy"], RSS: n("used_memory_rss"),
		Clients: n("connected_clients"), Blocked: n("blocked_clients"), OpsPerSec: n("instantaneous_ops_per_sec"),
		Commands: n("total_commands_processed"), Hits: n("keyspace_hits"), Misses: n("keyspace_misses"), Expired: n("expired_keys"),
		Evicted: n("evicted_keys"), NetIn: n("total_net_input_bytes"), NetOut: n("total_net_output_bytes"), Rejected: n("rejected_connections"),
		Replicas: n("connected_slaves"), CommandStats: []CommandStat{}, SlowLog: []SlowEntry{}, ClientList: []ClientInfo{},
	}
	if out.Role == "slave" {
		out.Role = "replica"
	}
	for k, v := range f {
		if strings.HasPrefix(k, "db") {
			for _, part := range strings.Split(v, ",") {
				name, val, _ := strings.Cut(part, "=")
				x, _ := strconv.ParseInt(val, 10, 64)
				switch name {
				case "keys":
					out.Keys += x
				case "expires":
					out.Expires += x
				}
			}
		}
		if name, ok := strings.CutPrefix(k, "cmdstat_"); ok {
			st := CommandStat{Name: strings.ToUpper(strings.ReplaceAll(name, "|", " "))}
			for _, part := range strings.Split(v, ",") {
				pk, pv, _ := strings.Cut(part, "=")
				x, _ := strconv.ParseInt(strings.Split(pv, ".")[0], 10, 64)
				switch pk {
				case "calls":
					st.Calls = x
				case "usec":
					st.Usec = x
				case "failed_calls":
					st.Failed = x
				}
			}
			out.CommandStats = append(out.CommandStats, st)
		}
	}
	sort.Slice(out.CommandStats, func(i, j int) bool { return out.CommandStats[i].Usec > out.CommandStats[j].Usec })

	// The slow log and the clients: managed servers may refuse them (ACL): say so, keep the rest.
	if logs, err := client.SlowLogGet(ctx, 50).Result(); err == nil {
		for _, l := range logs {
			out.SlowLog = append(out.SlowLog, SlowEntry{ID: l.ID, At: l.Time.Unix(), Micros: l.Duration.Microseconds(),
				Command: strings.Join(quoteArgs(l.Args), " "), Client: l.ClientAddr, Name: l.ClientName})
		}
	} else {
		out.SlowLogNote = "The slow log can’t be read: " + err.Error()
	}
	selfID, _ := client.ClientID(ctx).Result()
	if list, err := client.ClientList(ctx).Result(); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(list), "\n") {
			fields := map[string]string{}
			for _, kv := range strings.Fields(line) {
				k, v, _ := strings.Cut(kv, "=")
				fields[k] = v
			}
			id, _ := strconv.ParseInt(fields["id"], 10, 64)
			if id == 0 {
				continue
			}
			c := ClientInfo{ID: id, Addr: fields["addr"], Name: fields["name"], Command: fields["cmd"]}
			c.AgeS, _ = strconv.ParseInt(fields["age"], 10, 64)
			c.IdleS, _ = strconv.ParseInt(fields["idle"], 10, 64)
			c.DB, _ = strconv.ParseInt(fields["db"], 10, 64)
			c.Self = id == selfID || fields["name"] == "SpyDB"
			out.ClientList = append(out.ClientList, c)
		}
		sort.Slice(out.ClientList, func(i, j int) bool { return out.ClientList[i].IdleS < out.ClientList[j].IdleS })
		if len(out.ClientList) > 300 {
			out.ClientList = out.ClientList[:300]
		}
	} else {
		out.ClientsNote = "The clients can’t be listed: " + err.Error()
	}
	return out, nil
}

// EndClient closes one client's connection (CLIENT KILL ID: ids are never
// used again by the server), never SpyDB's own.
func (s *Service) EndClient(ctx context.Context, id int64, addr string) error {
	client, info, err := s.connected()
	if err != nil {
		return err
	}
	_ = info
	if id <= 0 {
		return errors.New("Pick a client first.")
	}
	if self, err := client.ClientID(ctx).Result(); err == nil && self == id {
		return errors.New("That is SpyDB’s own connection.")
	}
	n, err := client.Do(ctx, "CLIENT", "KILL", "ID", strconv.FormatInt(id, 10), "ADDR", addr).Int64()
	if err != nil {
		return changeError(err)
	}
	if n == 0 {
		return fmt.Errorf("Client %d has gone already. Nothing was done.", id)
	}
	return nil
}
