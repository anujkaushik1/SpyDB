package share

import (
	"context"
	"net"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/mdns"
)

// look runs until Stop: every few seconds it asks the network who is
// there (mDNS) and asks the fixed addresses directly, drops the ones not
// heard from lately, and announces again when this computer's addresses
// change (another Wi-Fi, a cable).
func (s *Service) look(ctx context.Context) {
	defer close(s.done)
	tick := time.NewTicker(lookEvery)
	defer tick.Stop()
	for {
		s.lookOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Service) lookOnce(ctx context.Context) {
	if s.refreshNetwork() {
		s.reannounce()
		s.emitMe()
	}
	found := map[string]Peer{}
	s.mu.Lock()
	me, noMDNS, fixed := s.me.ID, s.opts.NoMDNS, slices.Clone(s.opts.Peers)
	for _, a := range s.added { // added by address: asked again, even after a time off
		if !slices.Contains(fixed, a) {
			fixed = append(fixed, a)
		}
	}
	s.mu.Unlock()
	if !noMDNS {
		for _, p := range browse() {
			if p.ID == me {
				continue
			}
			if prev, ok := found[p.ID]; ok && prev.fp == p.fp {
				for _, addr := range p.addresses {
					prev.addAddress(addr)
				}
				p = prev
			}
			found[p.ID] = p
		}
		// An announcement alone doesn't mean that direct connections work.
		// Check peers concurrently so a blocked host doesn't delay every other one.
		var wg sync.WaitGroup
		limit := make(chan struct{}, 8)
		verified := make(chan Peer, len(found))
		for _, p := range found {
			if ctx.Err() != nil {
				return
			}
			limit <- struct{}{}
			wg.Go(func() {
				defer func() { <-limit }()
				check, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
				defer cancel()
				addr, err := s.reachable(check, p)
				p.Unreachable = err != nil
				if err == nil {
					p.Address = addr
				}
				verified <- p
			})
		}
		wg.Wait()
		close(verified)
		for p := range verified {
			found[p.ID] = p
		}
	}
	for _, addr := range fixed {
		ctx, stop := context.WithTimeout(ctx, 2*time.Second)
		if p, err := s.hello(ctx, addr); err == nil {
			found[p.ID] = p
		}
		stop()
	}
	s.mergePeers(found)
}

// browse asks the network for _spydb._tcp for a moment and reads the answers.
func browse() []Peer {
	entries := make(chan *mdns.ServiceEntry, 32)
	var peers []Peer
	done := make(chan struct{})
	go func() {
		defer close(done)
		for e := range entries {
			if p, ok := peerFromEntry(e); ok {
				peers = append(peers, p)
			}
		}
	}()
	p := mdns.DefaultParams(serviceType)
	p.Entries, p.Timeout, p.DisableIPv6, p.Logger = entries, 1500*time.Millisecond, true, quiet
	_ = mdns.Query(p) // no network: nobody found
	close(entries)
	<-done
	return peers
}

// peerFromEntry reads an announcement: TXT v=1 id=… fp=… n=… c=… os=…
// (n and c %-escaped: mDNS escapes other bytes its own way), at a local
// address only.
func peerFromEntry(e *mdns.ServiceEntry) (Peer, bool) {
	txt := map[string]string{}
	for _, f := range e.InfoFields {
		if k, v, ok := strings.Cut(f, "="); ok {
			txt[k] = v
		}
	}
	if txt["v"] != strconv.Itoa(wireVersion) || len(txt["id"]) != 32 || txt["fp"] == "" ||
		e.AddrV4.To4() == nil || e.AddrV4.IsLoopback() || !localAddress(e.AddrV4) || e.Port <= 0 || e.Port > 65535 {
		return Peer{}, false
	}
	name, _ := url.PathUnescape(txt["n"])
	computer, _ := url.PathUnescape(txt["c"])
	p := Peer{Person: Person{ID: txt["id"], Name: clip(name, 80), Computer: clip(computer, 80), OS: clip(txt["os"], 10)}, fp: txt["fp"]}
	// mdns.ServiceEntry retains only one A record. New senders also get
	// the ordered list via TXT. Older announcements still supply AddrV4.
	for _, raw := range strings.Split(txt["ips"], ",") {
		if ip := net.ParseIP(raw).To4(); ip != nil && !ip.IsLoopback() && localAddress(ip) {
			p.addAddress(net.JoinHostPort(ip.String(), strconv.Itoa(e.Port)))
		}
	}
	p.addAddress(net.JoinHostPort(e.AddrV4.String(), strconv.Itoa(e.Port)))
	p.Address = p.addresses[0]
	return p, true
}

const maxAddresses = 8

func (p *Peer) addAddress(addr string) {
	if len(p.addresses) < maxAddresses && !slices.Contains(p.addresses, addr) {
		p.addresses = append(p.addresses, addr)
	}
}

// mergePeers puts what was just found in the list (not this SpyDB itself),
// drops at once the ones that said receiving is off, drops the ones not
// heard from for peerLife, and tells the window if the list changed.
func (s *Service) mergePeers(found map[string]Peer) {
	now := time.Now()
	s.mu.Lock()
	changed := false
	for id, p := range found {
		if id == s.me.ID {
			continue
		}
		if p.off {
			if _, had := s.peers[id]; had {
				delete(s.peers, id)
				changed = true
			}
			continue
		}
		p.SeenAt = now.UnixMilli()
		old, had := s.peers[id]
		if had {
			p.static = p.static || old.static
		}
		if !had || old.Name != p.Name || old.Computer != p.Computer || old.Address != p.Address || old.fp != p.fp || old.OS != p.OS || old.Unreachable != p.Unreachable {
			changed = true
		}
		copy := p
		s.peers[id] = &copy
	}
	for id, p := range s.peers {
		if now.Sub(time.UnixMilli(p.SeenAt)) > peerLife {
			delete(s.peers, id)
			changed = true
		}
	}
	s.mu.Unlock()
	if changed {
		s.emitPeers()
	}
}

// refreshNetwork reads this computer's local addresses; true if they changed.
func (s *Service) refreshNetwork() bool {
	ips := localIPv4s()
	s.mu.Lock()
	defer s.mu.Unlock()
	if slices.EqualFunc(ips, s.ips, func(a, b net.IP) bool { return a.Equal(b) }) {
		return false
	}
	s.ips = ips
	return true
}

// reannounce stops the old announcement and, when receiving, on a network
// and with the server up, announces again with the current addresses.
func (s *Service) reannounce() {
	s.mu.Lock()
	old := s.announced
	s.announced = nil
	want := s.receiving() && !s.opts.NoMDNS && s.port > 0 && len(s.ips) > 0 && s.ready
	me, fp, port, ips := s.me, s.fp, s.port, slices.Clone(s.ips)
	s.mu.Unlock()
	if old != nil {
		old.Shutdown()
	}
	if !want {
		return
	}
	// Keep a single preferred A record for older versions and all
	// candidates in one bounded TXT field for versions that can try them.
	var hosts []string
	for _, ip := range ips[:min(len(ips), maxAddresses)] {
		hosts = append(hosts, ip.String())
	}
	short := me.ID[:12]
	txt := []string{
		"v=" + strconv.Itoa(wireVersion), "id=" + me.ID, "fp=" + fp, "os=" + me.OS,
		"ips=" + strings.Join(hosts, ","), "n=" + url.PathEscape(me.Name), "c=" + url.PathEscape(me.Computer),
	}
	// A host name of its own, so it never clashes with the computer's own .local name.
	svc, err := mdns.NewMDNSService("spydb-"+short, serviceType, "", "spydb-"+short+".local.", port, ips[:1], txt)
	if err != nil {
		return
	}
	server, err := mdns.NewServer(&mdns.Config{Zone: svc, Logger: quiet})
	if err != nil {
		return
	}
	s.mu.Lock()
	if s.ready && s.announced == nil {
		s.announced = server
		server = nil
	}
	s.mu.Unlock()
	if server != nil { // stopped meanwhile
		server.Shutdown()
	}
}

// localIPv4s: this computer's IPv4 addresses on local networks (interfaces
// that are up, not loopback), in a fixed order.
func localIPv4s() []net.IP {
	var ips, fallback []net.IP
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || iface.Flags&net.FlagMulticast == 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok {
				if ip := n.IP.To4(); ip != nil && (ip.IsPrivate() || ip.IsLinkLocalUnicast()) {
					if ip.IsLinkLocalUnicast() || virtualInterface(iface.Name) {
						fallback = append(fallback, ip)
					} else {
						ips = append(ips, ip)
					}
				}
			}
		}
	}
	for _, group := range [][]net.IP{ips, fallback} {
		slices.SortFunc(group, func(a, b net.IP) int { return strings.Compare(a.String(), b.String()) })
	}
	return slices.CompactFunc(append(ips, fallback...), func(a, b net.IP) bool { return a.Equal(b) })
}

func virtualInterface(name string) bool {
	for _, prefix := range []string{"docker", "br-", "veth", "virbr", "vmnet", "vbox", "bridge", "utun", "tun", "tap", "wg", "tailscale", "vethernet"} {
		if strings.HasPrefix(strings.ToLower(name), prefix) {
			return true
		}
	}
	return false
}

// localAddress: only these may connect, and only these are listed:
// private (10/8, 172.16/12, 192.168/16, fc00::/7), link-local and loopback.
func localAddress(ip net.IP) bool {
	return ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLoopback()
}
