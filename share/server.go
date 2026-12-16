package share

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"
)

// Offer is a query someone sent you, waiting for Accept or Reject.
type Offer struct {
	ID        string `json:"id"`
	From      Person `json:"from"`
	Engine    string `json:"engine"`   // postgres, clickhouse or duckdb
	Database  string `json:"database"` // the sender's database, as a hint ("" if none)
	SQL       string `json:"sql"`
	Note      string `json:"note"`
	SentAt    int64  `json:"sentAt"`    // Unix ms, this computer's clock
	ExpiresAt int64  `json:"expiresAt"` // Unix ms: not answered by then, it goes
}

type incoming struct {
	offer   Offer
	replyTo string // the sender's server: its address and the port it gave
	fp      string // the sender's certificate fingerprint, as it gave it
	timer   *time.Timer
}

// The messages between two SpyDBs, as JSON over HTTPS.
type helloMsg struct {
	V         int    `json:"v"`
	Person    Person `json:"person"`
	Port      int    `json:"port"`
	FP        string `json:"fp"`
	Receiving bool   `json:"receiving"`
}

type offerMsg struct {
	V        int    `json:"v"`
	ID       string `json:"id"`
	From     Person `json:"from"`
	Port     int    `json:"port"` // the sender's server, for the answer
	FP       string `json:"fp"`
	Engine   string `json:"engine"`
	Database string `json:"database"`
	SQL      string `json:"sql"`
	Note     string `json:"note"`
}

type answerMsg struct {
	V        int    `json:"v"`
	Offer    string `json:"offer"`
	From     Person `json:"from"`
	Accepted bool   `json:"accepted"`
}

type byeMsg struct {
	V  int    `json:"v"`
	ID string `json:"id"`
}

type errorMsg struct {
	Error string `json:"error"`
}

// The engines a query can be sent for: SpyDB's SQL query tabs.
var engines = map[string]bool{"postgres": true, "clickhouse": true, "duckdb": true}

func (s *Service) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /hello", s.onHello)
	mux.HandleFunc("POST /offer", s.onOffer)
	mux.HandleFunc("POST /answer", s.onAnswer)
	mux.HandleFunc("POST /bye", s.onBye)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Only computers on the local network: never one on the internet,
		// even if a router lets it through.
		if ip := remoteIP(r); ip == nil || !localAddress(ip) {
			reply(w, http.StatusForbidden, errorMsg{"Only computers on the local network can send to SpyDB."})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		mux.ServeHTTP(w, r)
	})
}

func (s *Service) onHello(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	msg := helloMsg{V: wireVersion, Person: s.me, Port: s.port, FP: s.fp, Receiving: s.receiving()}
	s.mu.Unlock()
	reply(w, http.StatusOK, msg)
}

func (s *Service) onOffer(w http.ResponseWriter, r *http.Request) {
	var msg offerMsg
	if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			reply(w, http.StatusRequestEntityTooLarge, errorMsg{"That query is too big to send (the most is 512 KB)."})
			return
		}
		reply(w, http.StatusBadRequest, errorMsg{"That wasn’t a query SpyDB understands."})
		return
	}
	if msg.V != wireVersion {
		reply(w, http.StatusBadRequest, errorMsg{"The other SpyDB is a different version. Update both to the newest SpyDB."})
		return
	}
	if problem := checkOffer(msg); problem != "" {
		reply(w, http.StatusBadRequest, errorMsg{problem})
		return
	}
	ip := remoteIP(r)
	now := time.Now()
	s.mu.Lock()
	if !s.receiving() {
		name := s.me.Name
		s.mu.Unlock()
		reply(w, http.StatusForbidden, errorMsg{name + " has turned off receiving queries."})
		return
	}
	key := ip.String()
	recent := s.sends[key][:0]
	for _, t := range s.sends[key] {
		if now.Sub(t) < time.Minute {
			recent = append(recent, t)
		}
	}
	if len(recent) >= perMinute {
		s.sends[key] = recent
		s.mu.Unlock()
		reply(w, http.StatusTooManyRequests, errorMsg{"Too many queries in the last minute. Wait a moment, then send again."})
		return
	}
	s.sends[key] = append(recent, now)
	if _, dup := s.incoming[msg.ID]; dup {
		s.mu.Unlock()
		reply(w, http.StatusAccepted, struct{}{})
		return
	}
	offer := Offer{
		ID: msg.ID, From: msg.From, Engine: msg.Engine, Database: clip(msg.Database, 200), SQL: msg.SQL, Note: msg.Note,
		SentAt: now.UnixMilli(), ExpiresAt: now.Add(offerLife).UnixMilli(),
	}
	in := &incoming{offer: offer, replyTo: net.JoinHostPort(ip.String(), strconv.Itoa(msg.Port)), fp: msg.FP}
	in.timer = time.AfterFunc(offerLife, func() { s.expireIncoming(msg.ID) })
	s.incoming[msg.ID] = in
	// The sender is someone this SpyDB can answer and send to, listed or not.
	if p, ok := s.peers[msg.From.ID]; !ok || p.Address != in.replyTo {
		s.peers[msg.From.ID] = &Peer{Person: msg.From, Address: in.replyTo, SeenAt: now.UnixMilli(), fp: msg.FP}
		defer s.emitPeers()
	}
	s.mu.Unlock()
	s.emit(EventOffer, offer)
	reply(w, http.StatusAccepted, struct{}{})
}

// checkOffer: what is wrong with an offer, or "".
func checkOffer(msg offerMsg) string {
	switch {
	case len(msg.ID) < 8 || len(msg.ID) > 64:
		return "That query has no ID."
	case len(msg.From.ID) != 32 || msg.From.Name == "":
		return "That query doesn’t say who sent it."
	case msg.Port <= 0 || msg.Port > 65535:
		return "That query doesn’t say where to answer."
	case !engines[msg.Engine]:
		return "SpyDB can’t open a query for " + strconv.Quote(clip(msg.Engine, 20)) + "."
	case msg.SQL == "":
		return "That query is empty."
	case len(msg.SQL) > maxSQL:
		return "That query is too big to send (the most is 512 KB)."
	case utf8.RuneCountInString(msg.Note) > maxNote:
		return "That note is too long (the most is 500 characters)."
	}
	return ""
}

func (s *Service) expireIncoming(id string) {
	s.mu.Lock()
	_, had := s.incoming[id]
	delete(s.incoming, id)
	s.mu.Unlock()
	if had {
		s.emit(EventOfferGone, id)
	}
}

func (s *Service) onAnswer(w http.ResponseWriter, r *http.Request) {
	var msg answerMsg
	if err := json.NewDecoder(r.Body).Decode(&msg); err != nil || msg.V != wireVersion {
		reply(w, http.StatusBadRequest, errorMsg{"That wasn’t an answer SpyDB understands."})
		return
	}
	s.mu.Lock()
	out, ok := s.outgoing[msg.Offer]
	if !ok || out.to.ID != msg.From.ID { // only the person it went to can answer it
		s.mu.Unlock()
		reply(w, http.StatusNotFound, errorMsg{"That query isn’t waiting for an answer any more."})
		return
	}
	delete(s.outgoing, msg.Offer)
	out.timer.Stop()
	s.mu.Unlock()
	status := "rejected"
	if msg.Accepted {
		status = "accepted"
	}
	s.emit(EventAnswer, Answer{OfferID: msg.Offer, From: out.to, Status: status})
	reply(w, http.StatusOK, struct{}{})
}

func (s *Service) onBye(w http.ResponseWriter, r *http.Request) {
	var msg byeMsg
	if err := json.NewDecoder(r.Body).Decode(&msg); err != nil {
		reply(w, http.StatusBadRequest, errorMsg{"?"})
		return
	}
	s.mu.Lock()
	p, had := s.peers[msg.ID]
	// Only from the address it was listed at: nobody else can take it off the list.
	if had && sameHost(p.Address, remoteIP(r)) {
		delete(s.peers, msg.ID)
	} else {
		had = false
	}
	s.mu.Unlock()
	if had {
		s.emitPeers()
	}
	reply(w, http.StatusOK, struct{}{})
}

func remoteIP(r *http.Request) net.IP {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return nil
	}
	return net.ParseIP(host)
}

func sameHost(address string, ip net.IP) bool {
	host, _, err := net.SplitHostPort(address)
	return err == nil && ip != nil && net.ParseIP(host).Equal(ip)
}

func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
