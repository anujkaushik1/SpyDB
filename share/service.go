package share

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/mdns"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	serviceType    = "_spydb._tcp"
	firstPort      = 47800
	portTries      = 10
	wireVersion    = 1
	maxBody        = 1 << 20   // one request
	maxSQL         = 512 << 10 // one query
	maxNote        = 500       // runes
	offerLife      = 10 * time.Minute
	peerLife       = 20 * time.Second // not heard from for this long: off the list
	lookEvery      = 4 * time.Second
	perMinute      = 10 // offers one address may send in a minute
	requestTimeout = 6 * time.Second
)

// The events the window listens for (App.tsx, share/useNearby.ts).
const (
	EventPeers     = "spydb:share-peers"      // []Peer: the list changed
	EventOffer     = "spydb:share-offer"      // Offer: someone sent you a query
	EventOfferGone = "spydb:share-offer-gone" // string: an offer's ID, not answered in time
	EventAnswer    = "spydb:share-answer"     // Answer: someone answered a query you sent
	EventMe        = "spydb:share-me"         // Me: you changed (started, on/off, network)
)

// Peer is another SpyDB that can be sent to.
type Peer struct {
	Person
	Address     string   `json:"address"` // "192.168.1.23:47800"
	SeenAt      int64    `json:"seenAt"`  // Unix ms
	Unreachable bool     `json:"unreachable"`
	addresses   []string // local endpoints from one identity and fingerprint
	fp          string
	static      bool // from SPYDB_SHARE_PEERS or Add by address: asked, not announced
	off         bool // its hello said receiving is off: not listed
}

// Me is this SpyDB as others see it.
type Me struct {
	Person
	Receiving bool     `json:"receiving"`
	Port      int      `json:"port"`
	Addresses []string `json:"addresses"` // this computer's local addresses
	Ready     bool     `json:"ready"`     // the server is up
	Problem   string   `json:"problem"`   // why others can't reach you (no network, no port), or ""
}

// Options are for tests: a fixed first port, no mDNS, peers to ask
// directly, a name. The app takes them from the environment
// (SPYDB_SHARE_PORT, SPYDB_SHARE_MDNS=0, SPYDB_SHARE_PEERS, SPYDB_SHARE_NAME).
type Options struct {
	Port   int
	NoMDNS bool
	Peers  []string // "127.0.0.1:47811"
	Name   string
	Dir    string // where share.json is: "" is SpyDB's settings folder
}

func optionsFromEnv() Options {
	o := Options{Name: os.Getenv("SPYDB_SHARE_NAME"), NoMDNS: os.Getenv("SPYDB_SHARE_MDNS") == "0"}
	o.Port, _ = strconv.Atoi(os.Getenv("SPYDB_SHARE_PORT"))
	for _, p := range strings.Split(os.Getenv("SPYDB_SHARE_PEERS"), ",") {
		if p = strings.TrimSpace(p); p != "" {
			o.Peers = append(o.Peers, p)
		}
	}
	return o
}

// Service is Nearby: the server, the announcements and the list.
type Service struct {
	// Emit tells the window something changed; nil uses the app's events.
	// Tests set it.
	Emit func(event string, data any)

	mu        sync.Mutex
	opts      Options
	store     storeDoc
	me        Person
	cert      tls.Certificate
	fp        string
	srv       *http.Server
	port      int
	ips       []net.IP
	ready     bool
	problem   string
	announced *mdns.Server
	peers     map[string]*Peer
	incoming  map[string]*incoming
	outgoing  map[string]*outgoing
	sends     map[string][]time.Time // remote address → its offers in the last minute
	added     []string               // addresses added by hand (Add by address), asked at each look
	cancel    context.CancelFunc
	done      chan struct{}
}

var quiet = log.New(io.Discard, "", 0)

// ServiceStartup starts Nearby with the app, in the background: a slow
// network must not hold up the window.
func (s *Service) ServiceStartup(ctx context.Context, _ application.ServiceOptions) error {
	go func() {
		if err := s.start(context.Background(), optionsFromEnv()); err != nil {
			s.mu.Lock()
			s.problem = "Nearby couldn’t start: " + err.Error()
			s.mu.Unlock()
			s.emitMe()
		}
	}()
	return nil
}

// ServiceShutdown says goodbye to the others and stops.
func (s *Service) ServiceShutdown() error {
	s.stop()
	return nil
}

// start opens the server, announces this SpyDB and starts looking for others.
func (s *Service) start(ctx context.Context, opts Options) error {
	doc, cert, err := loadStore(opts.Dir)
	if err != nil {
		return err
	}
	fp, err := certFingerprint(cert)
	if err != nil {
		return err
	}
	if opts.Port == 0 {
		opts.Port = firstPort
	}
	s.mu.Lock()
	s.opts, s.store, s.cert, s.fp = opts, doc, cert, fp
	s.me = whoAmI(doc.ID, opts.Name)
	s.peers, s.incoming, s.outgoing, s.sends = map[string]*Peer{}, map[string]*incoming{}, map[string]*outgoing{}, map[string][]time.Time{}
	s.mu.Unlock()

	// No free port: others can't send here, but the list and sending still
	// work (an answer can't come back, so Send says so).
	var srv *http.Server
	ln, port, err := listen(opts.Port)
	if err != nil {
		s.mu.Lock()
		s.problem = "Others can’t send to you: ports " + strconv.Itoa(opts.Port) + "–" + strconv.Itoa(opts.Port+portTries-1) + " are all in use."
		s.mu.Unlock()
	} else {
		srv = &http.Server{Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second, ErrorLog: quiet}
		go srv.Serve(tls.NewListener(ln, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS13}))
	}

	loopCtx, cancel := context.WithCancel(ctx)
	s.mu.Lock()
	s.srv, s.port, s.ready, s.cancel, s.done = srv, port, true, cancel, make(chan struct{})
	s.mu.Unlock()
	s.refreshNetwork()
	s.reannounce()
	s.emitMe()
	go s.look(loopCtx)
	return nil
}

// listen opens the first free port from first on: 47800, 47801…
func listen(first int) (net.Listener, int, error) {
	var err error
	for p := first; p < first+portTries; p++ {
		var ln net.Listener
		if ln, err = net.Listen("tcp", ":"+strconv.Itoa(p)); err == nil {
			return ln, p, nil
		}
	}
	return nil, 0, err
}

// stop tells the others this SpyDB is going (so it leaves their lists at
// once), stops announcing and closes the server.
func (s *Service) stop() {
	s.mu.Lock()
	if !s.ready {
		s.mu.Unlock()
		return
	}
	s.ready = false
	peers := s.peerList()
	cancel, done, srv, announced := s.cancel, s.done, s.srv, s.announced
	s.announced = nil
	for _, o := range s.outgoing {
		o.timer.Stop()
	}
	for _, in := range s.incoming {
		in.timer.Stop()
	}
	s.mu.Unlock()

	cancel()
	<-done
	if announced != nil {
		announced.Shutdown()
	}
	var wg sync.WaitGroup
	for _, p := range peers {
		wg.Add(1)
		go func(p Peer) {
			defer wg.Done()
			ctx, stop := context.WithTimeout(context.Background(), time.Second)
			defer stop()
			_ = s.post(ctx, p.Address, p.fp, "/bye", byeMsg{V: wireVersion, ID: s.me.ID}, nil)
		}(p)
	}
	wg.Wait()
	if srv != nil {
		ctx, stop := context.WithTimeout(context.Background(), time.Second)
		defer stop()
		_ = srv.Shutdown(ctx)
	}
}

// Me is this SpyDB, as the others see it.
func (s *Service) Me() Me {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.meLocked()
}

func (s *Service) meLocked() Me {
	addrs := make([]string, 0, len(s.ips))
	for _, ip := range s.ips {
		addrs = append(addrs, ip.String())
	}
	problem := s.problem
	if problem == "" && s.ready && len(s.ips) == 0 {
		problem = "This computer isn’t on a network."
	}
	if problem == "" && !s.ready {
		problem = "Starting…"
	}
	return Me{Person: s.me, Receiving: s.receiving(), Port: s.port, Addresses: addrs, Ready: s.ready, Problem: problem}
}

func (s *Service) receiving() bool { return s.store.Receiving == nil || *s.store.Receiving }

// Peers is the other SpyDBs found, by name.
func (s *Service) Peers() []Peer {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.peerList()
}

func (s *Service) peerList() []Peer {
	list := make([]Peer, 0, len(s.peers))
	for _, p := range s.peers {
		list = append(list, *p)
	}
	sort.Slice(list, func(i, j int) bool {
		if a, b := strings.ToLower(list[i].Name), strings.ToLower(list[j].Name); a != b {
			return a < b
		}
		return list[i].ID < list[j].ID
	})
	return list
}

// SetReceiving turns receiving queries on or off. Off: this SpyDB stops
// announcing itself (others no longer list it) and refuses offers; it can
// still send, and still hears the answers to what it sent.
func (s *Service) SetReceiving(on bool) (Me, error) {
	s.mu.Lock()
	doc := s.store
	doc.Receiving = &on
	if err := saveStore(s.opts.Dir, doc); err != nil {
		s.mu.Unlock()
		return Me{}, err
	}
	s.store = doc
	s.mu.Unlock()
	s.reannounce()
	me := s.Me()
	s.emit(EventMe, me)
	return me, nil
}

// Incoming is the queries waiting for your answer (for a window that
// opens or reloads while some wait).
func (s *Service) Incoming() []Offer {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := make([]Offer, 0, len(s.incoming))
	for _, in := range s.incoming {
		list = append(list, in.offer)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].SentAt < list[j].SentAt })
	return list
}

func (s *Service) emit(event string, data any) {
	if s.Emit != nil {
		s.Emit(event, data)
		return
	}
	if app := application.Get(); app != nil {
		app.Event.Emit(event, data)
	}
}

func (s *Service) emitMe()    { s.emit(EventMe, s.Me()) }
func (s *Service) emitPeers() { s.emit(EventPeers, s.Peers()) }

var errNotReady = errors.New("Nearby is still starting. Try again in a moment.")
