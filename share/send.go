package share

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Draft is what you send: the SQL, the engine its tab is for, a note.
type Draft struct {
	Engine   string `json:"engine"`
	Database string `json:"database"`
	SQL      string `json:"sql"`
	Note     string `json:"note"`
}

// Delivery is how sending to one person went.
type Delivery struct {
	To      string `json:"to"`      // the person's ID
	OfferID string `json:"offerId"` // its answer comes with this ID
	Status  string `json:"status"`  // "waiting" (they see it now) or "failed"
	Error   string `json:"error"`   // why it failed
}

// Answer is someone's answer to a query you sent, or "expired" when they
// didn't answer in time.
type Answer struct {
	OfferID string `json:"offerId"`
	From    Person `json:"from"`
	Status  string `json:"status"` // accepted, rejected or expired
}

type outgoing struct {
	to    Person
	timer *time.Timer
}

// Send sends a query to the people with these IDs, all at once. Each gets
// its own offer; the answers come as EventAnswer.
func (s *Service) Send(to []string, d Draft) ([]Delivery, error) {
	d.SQL = strings.TrimSpace(d.SQL)
	d.Note = strings.TrimSpace(d.Note)
	switch {
	case len(to) == 0:
		return nil, errors.New("Choose someone to send to.")
	case !engines[d.Engine]:
		return nil, errors.New("Only SQL queries (Postgres, ClickHouse, DuckDB) can be sent.")
	case d.SQL == "":
		return nil, errors.New("There is nothing to send: the query is empty.")
	case len(d.SQL) > maxSQL:
		return nil, errors.New("That query is too big to send (the most is 512 KB).")
	case utf8.RuneCountInString(d.Note) > maxNote:
		return nil, errors.New("That note is too long (the most is 500 characters).")
	}
	s.mu.Lock()
	if !s.ready {
		s.mu.Unlock()
		return nil, errNotReady
	}
	me, fp, port := s.me, s.fp, s.port
	targets := make([]Peer, len(to))
	for i, id := range to {
		if p, ok := s.peers[id]; ok {
			targets[i] = *p
		} else {
			targets[i] = Peer{Person: Person{ID: id}}
		}
	}
	s.mu.Unlock()
	if port == 0 {
		return nil, errors.New("SpyDB can’t hear answers here (no free port), so it can’t send.")
	}

	out := make([]Delivery, len(targets))
	var wg sync.WaitGroup
	for i, p := range targets {
		wg.Add(1)
		go func(i int, p Peer) {
			defer wg.Done()
			id := randomHex(12)
			out[i] = Delivery{To: p.ID, OfferID: id, Status: "failed"}
			if p.Address == "" {
				out[i].Error = "They aren’t on the network any more."
				return
			}
			ctx, stop := context.WithTimeout(context.Background(), requestTimeout)
			defer stop()
			// Verify alternatives before sending. Never replay a POST that
			// could already have reached the receiver.
			if len(p.addresses) > 1 || p.Unreachable {
				addr, err := s.reachable(ctx, p)
				if err != nil {
					out[i].Error = fmt.Sprintf("%s Tried %s.", err, strings.Join(p.addresses, ", "))
					return
				}
				p.Address = addr
			}
			s.mu.Lock()
			o := &outgoing{to: p.Person}
			o.timer = time.AfterFunc(offerLife, func() { s.expireOutgoing(id) })
			s.outgoing[id] = o
			s.mu.Unlock()
			err := s.post(ctx, p.Address, p.fp, "/offer", offerMsg{
				V: wireVersion, ID: id, From: me, Port: port, FP: fp,
				Engine: d.Engine, Database: d.Database, SQL: d.SQL, Note: d.Note,
			}, nil)
			if err != nil {
				s.mu.Lock()
				delete(s.outgoing, id)
				s.mu.Unlock()
				o.timer.Stop()
				out[i].Error = err.Error()
				return
			}
			out[i].Status = "waiting"
		}(i, p)
	}
	wg.Wait()
	return out, nil
}

func (s *Service) expireOutgoing(id string) {
	s.mu.Lock()
	o, had := s.outgoing[id]
	delete(s.outgoing, id)
	s.mu.Unlock()
	if had {
		s.emit(EventAnswer, Answer{OfferID: id, From: o.to, Status: "expired"})
	}
}

// Respond answers a query someone sent you. Accept: the window opens it in
// a new query tab (it has the SQL already); either way the sender hears
// the answer. The sender may have gone meanwhile: that is not an error.
func (s *Service) Respond(offerID string, accept bool) error {
	s.mu.Lock()
	in, ok := s.incoming[offerID]
	if ok {
		delete(s.incoming, offerID)
		in.timer.Stop()
	}
	me := s.me
	s.mu.Unlock()
	if !ok {
		return errors.New("That query isn’t waiting any more: it was answered, or 10 minutes passed.")
	}
	go func() {
		ctx, stop := context.WithTimeout(context.Background(), requestTimeout)
		defer stop()
		_ = s.post(ctx, in.replyTo, in.fp, "/answer", answerMsg{V: wireVersion, Offer: offerID, From: me, Accepted: accept}, nil)
	}()
	return nil
}

// AddByAddress asks a SpyDB at this address (its IP, or IP:port; the port
// is 47800 if left out) who it is, and lists it: for networks where the
// announcements don't get through but direct connections do.
func (s *Service) AddByAddress(address string) (Peer, error) {
	address = strings.TrimSpace(address)
	if _, _, err := net.SplitHostPort(address); err != nil {
		address = net.JoinHostPort(strings.Trim(address, "[]"), strconv.Itoa(firstPort))
	}
	host, _, _ := net.SplitHostPort(address)
	ip := net.ParseIP(host)
	if ip == nil {
		return Peer{}, errors.New("Type an IP address, for example 192.168.1.23.")
	}
	if !localAddress(ip) {
		return Peer{}, errors.New("That isn’t an address on a local network (they start with 10., 172.16–31. or 192.168.).")
	}
	ctx, stop := context.WithTimeout(context.Background(), 4*time.Second)
	defer stop()
	p, err := s.hello(ctx, address)
	if err != nil {
		return Peer{}, fmt.Errorf("No SpyDB answered at %s. Check the address, and that SpyDB is open there.", address)
	}
	s.mu.Lock()
	if p.ID == s.me.ID {
		s.mu.Unlock()
		return Peer{}, errors.New("That is this computer.")
	}
	if p.off {
		s.mu.Unlock()
		return Peer{}, fmt.Errorf("%s has turned off receiving queries.", p.Name)
	}
	p.static = true
	if !slices.Contains(s.added, address) && len(s.added) < 50 {
		s.added = append(s.added, address)
	}
	s.mu.Unlock()
	s.mergePeers(map[string]Peer{p.ID: p})
	return p, nil
}

// reachable tries the preferred address first, then races the others.
// Only a matching certificate and SpyDB identity can receive the query.
func (s *Service) reachable(ctx context.Context, p Peer) (string, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		addr string
		err  error
	}
	results := make(chan result, len(p.addresses))
	for _, addr := range p.addresses {
		go func() {
			if addr != p.Address {
				select {
				case <-time.After(100 * time.Millisecond):
				case <-ctx.Done():
					return
				}
			}
			var msg helloMsg
			err := s.do(ctx, http.MethodGet, addr, p.fp, "/hello", nil, &msg)
			if err == nil && (msg.V != wireVersion || msg.Person.ID != p.ID || msg.FP != p.fp) {
				err = errors.New("A different SpyDB answered.")
			}
			if err == nil && !msg.Receiving {
				err = fmt.Errorf("%s has turned off receiving queries.", p.Name)
			}
			results <- result{addr, err}
		}()
	}
	var last error
	for range p.addresses {
		select {
		case r := <-results:
			if r.err == nil {
				return r.addr, nil
			}
			last = r.err
		case <-ctx.Done():
			return "", friendlyNetError(ctx.Err())
		}
	}
	return "", last
}

// hello asks the SpyDB at address who it is. Its certificate becomes the
// one expected from it.
func (s *Service) hello(ctx context.Context, address string) (Peer, error) {
	var msg helloMsg
	if err := s.do(ctx, http.MethodGet, address, "", "/hello", nil, &msg); err != nil {
		return Peer{}, err
	}
	if msg.V != wireVersion || len(msg.Person.ID) != 32 {
		return Peer{}, errors.New("not a SpyDB this version can talk to")
	}
	return Peer{Person: msg.Person, Address: address, fp: msg.FP, static: true, off: !msg.Receiving}, nil
}

func (s *Service) post(ctx context.Context, address, fp, path string, body, out any) error {
	return s.do(ctx, http.MethodPost, address, fp, path, body, out)
}

// do sends one request to another SpyDB over HTTPS. Its certificate is its
// own (nobody signs it): when fp is known, the certificate must have that
// fingerprint, the one it announced.
func (s *Service) do(ctx context.Context, method, address, fp, path string, body, out any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, "https://"+address+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{
			MinVersion:         tls.VersionTLS13,
			InsecureSkipVerify: true, // checked just below, by fingerprint
			VerifyConnection: func(cs tls.ConnectionState) error {
				if len(cs.PeerCertificates) == 0 {
					return errors.New("no certificate")
				}
				if fp != "" && fingerprint(cs.PeerCertificates[0].Raw) != fp {
					return errors.New("its certificate isn’t the one it announced")
				}
				return nil
			},
		},
		DisableKeepAlives: true,
		Proxy:             nil, // straight to the other computer, never through a proxy
	}}
	resp, err := client.Do(req)
	if err != nil {
		if path == "/offer" {
			return fmt.Errorf("%w (%s)", friendlyNetError(err), address)
		}
		return friendlyNetError(err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, maxBody))
	if resp.StatusCode >= 300 {
		var e errorMsg
		if json.Unmarshal(data, &e) == nil && e.Error != "" {
			return errors.New(e.Error)
		}
		return fmt.Errorf("Their SpyDB said %s.", resp.Status)
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

func friendlyNetError(err error) error {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "certificate"):
		return errors.New("Their SpyDB isn’t the one that announced itself, so nothing was sent.")
	case strings.Contains(msg, "refused"):
		return errors.New("Their SpyDB didn’t answer (it may have closed).")
	case strings.Contains(msg, "timeout") || strings.Contains(msg, "deadline"):
		return errors.New("Their computer didn’t answer in time. A firewall may block SpyDB there.")
	}
	return errors.New("Couldn’t reach their SpyDB: " + msg)
}
