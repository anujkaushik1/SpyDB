package share

import (
	"context"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashicorp/mdns"
)

// events collects what a Service tells the window.
type events struct {
	mu   sync.Mutex
	list []event
}

type event struct {
	name string
	data any
}

func (e *events) emit(name string, data any) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.list = append(e.list, event{name, data})
}

// wait returns the first event called name that ok accepts, waiting up to 8 s.
func (e *events) wait(t *testing.T, name string, ok func(any) bool) any {
	t.Helper()
	for end := time.Now().Add(8 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		e.mu.Lock()
		for _, ev := range e.list {
			if ev.name == name && ok(ev.data) {
				e.mu.Unlock()
				return ev.data
			}
		}
		e.mu.Unlock()
	}
	t.Fatalf("no %s event", name)
	return nil
}

// pair starts two SpyDBs on this computer, each with its own folder and
// port, that find each other by address (no mDNS: tests don't announce on
// the network they run on).
func pair(t *testing.T, base int) (a, b *Service, ea, eb *events) {
	t.Helper()
	ea, eb = &events{}, &events{}
	a, b = &Service{Emit: ea.emit}, &Service{Emit: eb.emit}
	addr := func(p int) string { return "127.0.0.1:" + strconv.Itoa(p) }
	if err := a.start(context.Background(), Options{Port: base, NoMDNS: true, Peers: []string{addr(base + 10)}, Name: "Tester A", Dir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	if err := b.start(context.Background(), Options{Port: base + 10, NoMDNS: true, Peers: []string{addr(base)}, Name: "Tester B", Dir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.stop(); b.stop() })
	if a.Me().Port != base || b.Me().Port != base+10 {
		t.Fatalf("ports: %d %d", a.Me().Port, b.Me().Port)
	}
	waitPeer(t, a, b.Me().ID)
	waitPeer(t, b, a.Me().ID)
	return a, b, ea, eb
}

func waitPeer(t *testing.T, s *Service, id string) Peer {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		for _, p := range s.Peers() {
			if p.ID == id {
				return p
			}
		}
	}
	t.Fatalf("%s never listed %s: %+v", s.Me().Name, id, s.Peers())
	return Peer{}
}

func TestSendAcceptReject(t *testing.T) {
	a, b, ea, eb := pair(t, 47861)
	bID := b.Me().ID

	if p := waitPeer(t, a, bID); p.Name != "Tester B" || p.Address != "127.0.0.1:47871" || p.OS == "" {
		t.Fatalf("A lists B as %+v", p)
	}

	// Accept.
	out, err := a.Send([]string{bID}, Draft{Engine: "postgres", Database: "shop", SQL: "  SELECT 1;  ", Note: "check this"})
	if err != nil || len(out) != 1 || out[0].Status != "waiting" || out[0].OfferID == "" {
		t.Fatalf("send: %+v %v", out, err)
	}
	got := eb.wait(t, EventOffer, func(d any) bool { return d.(Offer).ID == out[0].OfferID }).(Offer)
	if got.SQL != "SELECT 1;" || got.Note != "check this" || got.Engine != "postgres" || got.Database != "shop" || got.From.Name != "Tester A" || got.From.ID != a.Me().ID || got.ExpiresAt <= got.SentAt {
		t.Fatalf("B got %+v", got)
	}
	if in := b.Incoming(); len(in) != 1 || in[0].ID != got.ID {
		t.Fatalf("B's waiting list: %+v", in)
	}
	if err := b.Respond(got.ID, true); err != nil {
		t.Fatal(err)
	}
	ans := ea.wait(t, EventAnswer, func(d any) bool { return d.(Answer).OfferID == got.ID }).(Answer)
	if ans.Status != "accepted" || ans.From.ID != bID {
		t.Fatalf("answer: %+v", ans)
	}
	if len(b.Incoming()) != 0 {
		t.Fatal("still waiting after the answer")
	}
	if err := b.Respond(got.ID, true); err == nil || !strings.Contains(err.Error(), "isn’t waiting") {
		t.Fatalf("answered twice: %v", err)
	}

	// Reject.
	out, _ = a.Send([]string{bID}, Draft{Engine: "clickhouse", SQL: "SELECT 2"})
	offer := eb.wait(t, EventOffer, func(d any) bool { return d.(Offer).ID == out[0].OfferID }).(Offer)
	_ = b.Respond(offer.ID, false)
	if ans := ea.wait(t, EventAnswer, func(d any) bool { return d.(Answer).OfferID == offer.ID }).(Answer); ans.Status != "rejected" {
		t.Fatalf("reject: %+v", ans)
	}

	// The other way round works too.
	out, _ = b.Send([]string{a.Me().ID}, Draft{Engine: "duckdb", SQL: "FROM 'x.csv'"})
	if out[0].Status != "waiting" {
		t.Fatalf("B → A: %+v", out)
	}
	ea.wait(t, EventOffer, func(d any) bool { return d.(Offer).ID == out[0].OfferID })
}

func TestSendRefusals(t *testing.T) {
	a, b, _, _ := pair(t, 47881)
	bID := b.Me().ID

	for _, c := range []struct {
		to   []string
		d    Draft
		want string
	}{
		{nil, Draft{Engine: "postgres", SQL: "SELECT 1"}, "Choose someone"},
		{[]string{bID}, Draft{Engine: "mongo", SQL: "db.x.find()"}, "Only SQL"},
		{[]string{bID}, Draft{Engine: "postgres", SQL: "   "}, "empty"},
		{[]string{bID}, Draft{Engine: "postgres", SQL: strings.Repeat("x", maxSQL+1)}, "too big"},
		{[]string{bID}, Draft{Engine: "postgres", SQL: "SELECT 1", Note: strings.Repeat("n", maxNote+1)}, "too long"},
	} {
		if _, err := a.Send(c.to, c.d); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("Send(%v, %.30v): want %q, got %v", c.to, c.d, c.want, err)
		}
	}

	// Someone not on the list.
	out, err := a.Send([]string{strings.Repeat("0", 32)}, Draft{Engine: "postgres", SQL: "SELECT 1"})
	if err != nil || out[0].Status != "failed" || !strings.Contains(out[0].Error, "aren’t on the network") {
		t.Fatalf("unknown person: %+v %v", out, err)
	}

	// Receiving off: B says so, and its name is in the reason.
	if me, err := b.SetReceiving(false); err != nil || me.Receiving {
		t.Fatalf("off: %+v %v", me, err)
	}
	out, _ = a.Send([]string{bID}, Draft{Engine: "postgres", SQL: "SELECT 1"})
	// (A's next look drops B from the list: then B isn't on it any more.)
	if out[0].Status != "failed" || (out[0].Error != "Tester B has turned off receiving queries." && !strings.Contains(out[0].Error, "aren’t on the network")) {
		t.Fatalf("receiving off: %+v", out)
	}
	// The choice is kept.
	b2 := &Service{Emit: func(string, any) {}}
	if err := b2.start(context.Background(), Options{Port: 47895, NoMDNS: true, Dir: b.opts.Dir}); err != nil {
		t.Fatal(err)
	}
	if b2.Me().Receiving || b2.Me().ID != bID {
		t.Fatalf("kept: %+v", b2.Me())
	}
	b2.stop()
	if _, err := b.SetReceiving(true); err != nil {
		t.Fatal(err)
	}

	// At most perMinute offers a minute from one address.
	var last Delivery
	for i := 0; i <= perMinute; i++ {
		out, _ = a.Send([]string{bID}, Draft{Engine: "postgres", SQL: "SELECT " + strconv.Itoa(i)})
		last = out[0]
	}
	if last.Status != "failed" || !strings.Contains(last.Error, "Too many") {
		t.Fatalf("offer %d: %+v", perMinute+1, last)
	}
}

func TestFingerprintAndBye(t *testing.T) {
	a, b, _, eb := pair(t, 47901)
	p := waitPeer(t, a, b.Me().ID)

	// A certificate that isn't the one announced: nothing is sent.
	err := a.post(context.Background(), p.Address, strings.Repeat("ab", 16), "/offer", offerMsg{}, nil)
	if err == nil || !strings.Contains(err.Error(), "isn’t the one that announced") {
		t.Fatalf("wrong fingerprint: %v", err)
	}
	if p.fp == "" {
		t.Fatal("no fingerprint kept for B")
	}

	// A goes: B takes it off the list at once.
	aID := a.Me().ID
	a.stop()
	eb.wait(t, EventPeers, func(d any) bool {
		for _, p := range d.([]Peer) {
			if p.ID == aID {
				return false
			}
		}
		return true
	})
}

func TestAddByAddress(t *testing.T) {
	dir := t.TempDir()
	a := &Service{Emit: func(string, any) {}}
	b := &Service{Emit: func(string, any) {}}
	if err := a.start(context.Background(), Options{Port: 47921, NoMDNS: true, Name: "A", Dir: dir}); err != nil {
		t.Fatal(err)
	}
	if err := b.start(context.Background(), Options{Port: 47931, NoMDNS: true, Name: "B", Dir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	defer a.stop()
	defer b.stop()
	for _, c := range []struct{ addr, want string }{
		{"8.8.8.8", "isn’t an address on a local network"},
		{"not an address", "Type an IP address"},
		{"127.0.0.1:47999", "No SpyDB answered"},
		{"127.0.0.1:47921", "this computer"},
	} {
		if _, err := a.AddByAddress(c.addr); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("AddByAddress(%q): want %q, got %v", c.addr, c.want, err)
		}
	}
	p, err := a.AddByAddress("127.0.0.1:47931")
	if err != nil || p.Name != "B" {
		t.Fatalf("add: %+v %v", p, err)
	}
	waitPeer(t, a, b.Me().ID)

	// B turns receiving off: A drops B at its next look, and can't add B
	// again; B turns it on: A lists B again by itself (the address is kept).
	if _, err := b.SetReceiving(false); err != nil {
		t.Fatal(err)
	}
	gone := false
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end) && !gone; time.Sleep(50 * time.Millisecond) {
		gone = len(a.Peers()) == 0
	}
	if !gone {
		t.Fatalf("B is off, but A still lists it: %+v", a.Peers())
	}
	if _, err := a.AddByAddress("127.0.0.1:47931"); err == nil || err.Error() != "B has turned off receiving queries." {
		t.Errorf("add while off: %v", err)
	}
	if _, err := b.SetReceiving(true); err != nil {
		t.Fatal(err)
	}
	waitPeer(t, a, b.Me().ID)
}

func TestNextPortWhenTaken(t *testing.T) {
	ln, err := net.Listen("tcp", ":47941")
	if err != nil {
		t.Skip("port 47941 is in use here")
	}
	defer ln.Close()
	s := &Service{Emit: func(string, any) {}}
	if err := s.start(context.Background(), Options{Port: 47941, NoMDNS: true, Dir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	defer s.stop()
	if s.Me().Port != 47942 {
		t.Fatalf("port: %d", s.Me().Port)
	}
}

func TestLocalAddress(t *testing.T) {
	for addr, want := range map[string]bool{
		"192.168.1.23": true, "10.0.0.5": true, "172.16.0.1": true, "172.31.255.1": true, "169.254.10.1": true, "127.0.0.1": true,
		"fd12::1": true, "fe80::1": true, "::1": true,
		"8.8.8.8": false, "172.32.0.1": false, "100.64.0.1": false, "2001:db8::1": false, "1.1.1.1": false,
	} {
		if got := localAddress(net.ParseIP(addr)); got != want {
			t.Errorf("localAddress(%s) = %v", addr, got)
		}
	}
}

func TestPeerFromEntry(t *testing.T) {
	id := strings.Repeat("a", 32)
	e := &mdns.ServiceEntry{AddrV4: net.ParseIP("192.168.1.23"), Port: 47800,
		InfoFields: []string{"v=1", "id=" + id, "fp=00ff", "os=linux", "n=Anuj%20Kaushik%20%C2%B7%20Dev", "c=Anuj%27s%20MacBook"}}
	p, ok := peerFromEntry(e)
	if !ok || p.Name != "Anuj Kaushik · Dev" || p.Computer != "Anuj's MacBook" || p.Address != "192.168.1.23:47800" || p.fp != "00ff" || p.OS != "linux" {
		t.Fatalf("%+v %v", p, ok)
	}
	public := *e
	public.AddrV4 = net.ParseIP("8.8.8.8")
	other := *e
	other.InfoFields = []string{"v=2", "id=" + id}
	noID := *e
	noID.InfoFields = []string{"v=1", "id=short"}
	for _, bad := range []*mdns.ServiceEntry{&public, &other, &noID} {
		if _, ok := peerFromEntry(bad); ok {
			t.Errorf("listed: %+v", bad.InfoFields)
		}
	}
}

func TestWhoAmI(t *testing.T) {
	me := whoAmI("id", "")
	if me.Name == "" || me.Computer == "" || me.OS == "" {
		t.Fatalf("%+v", me)
	}
	if got := whoAmI("id", "  Vishal  ").Name; got != "Vishal" {
		t.Fatalf("override: %q", got)
	}
}

// The real thing: two SpyDBs announce with mDNS and find each other. Only
// with SPYDB_TEST_MDNS=1 (it announces on the network the test runs on).
func TestMDNS(t *testing.T) {
	if os.Getenv("SPYDB_TEST_MDNS") != "1" {
		t.Skip("SPYDB_TEST_MDNS=1 runs it: it announces on this network")
	}
	if len(localIPv4s()) == 0 {
		t.Skip("not on a network")
	}
	a := &Service{Emit: func(string, any) {}}
	b := &Service{Emit: func(string, any) {}}
	if err := a.start(context.Background(), Options{Port: 47951, Name: "mDNS A", Dir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	if err := b.start(context.Background(), Options{Port: 47961, Name: "mDNS B", Dir: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	defer a.stop()
	defer b.stop()
	p := waitPeer(t, a, b.Me().ID)
	if p.Name != "mDNS B" || !strings.HasSuffix(p.Address, ":47961") {
		t.Fatalf("found %+v", p)
	}
	t.Logf("A found B at %s through mDNS", p.Address)
}

func TestAdvertisedAddresses(t *testing.T) {
	entry := &mdns.ServiceEntry{AddrV4: net.ParseIP("172.17.0.1"), Port: 47801,
		InfoFields: []string{"v=1", "id=" + strings.Repeat("b", 32), "fp=00ff",
			"ips=8.8.8.8,127.0.0.1,localhost,192.168.1.4,192.168.1.4,10.0.0.2,::1"}}
	p, ok := peerFromEntry(entry)
	if !ok || p.Address != "192.168.1.4:47801" || strings.Join(p.addresses, ",") != "192.168.1.4:47801,10.0.0.2:47801,172.17.0.1:47801" {
		t.Fatalf("unexpected addresses: %+v", p)
	}
	entry.InfoFields = []string{"v=1", "id=" + strings.Repeat("b", 32)}
	if _, ok := peerFromEntry(entry); ok {
		t.Fatal("listed a peer without a fingerprint")
	}
}

func TestAlternateAddress(t *testing.T) {
	a, b, _, eb := pair(t, 47971)
	p := waitPeer(t, a, b.Me().ID)
	// The first address routes to the wrong SpyDB. Only the matching
	// endpoint should get an offer, even if the first one answers faster.
	wrong := "127.0.0.1:47971"
	right := p.Address
	p.Address, p.addresses = wrong, []string{wrong, right}
	a.mergePeers(map[string]Peer{p.ID: p})
	out, err := a.Send([]string{p.ID}, Draft{Engine: "postgres", SQL: "SELECT 1"})
	if err != nil || len(out) != 1 || out[0].Status != "waiting" {
		t.Fatalf("send: %+v %v", out, err)
	}
	eb.wait(t, EventOffer, func(d any) bool { return d.(Offer).ID == out[0].OfferID })
	if len(a.Incoming()) != 0 || len(b.Incoming()) != 1 {
		t.Fatal("misdirected or duplicate offer")
	}
	p.ID = strings.Repeat("c", 32)
	if _, err := a.reachable(t.Context(), p); err == nil {
		t.Fatal("accepted a mismatched identity")
	}
	p.ID, p.fp = b.Me().ID, strings.Repeat("0", 32)
	if _, err := a.reachable(t.Context(), p); err == nil {
		t.Fatal("accepted a mismatched certificate")
	}
}
