package clickhouse

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/anujkaushik1/SpyDB/sshtunnel"
)

// ClickHouse is spoken to over its HTTP interface (port 8123, or 8443 with
// TLS): one POST per query, the SQL as the body, settings and query
// parameters in the URL. Rows come back as TabSeparatedWithNamesAndTypes:
// every value as the text clickhouse-client would print, NULL as \N, which
// no string can be mistaken for (a string "\N" is escaped to "\\N").

const (
	connectTimeout = 30 * time.Second // to reach ClickHouse and say hello; then it fails, not hangs
	killTimeout    = 5 * time.Second  // for the KILL QUERY sent when a query is cancelled
	sessionSeconds = 3600             // how long the editor's session survives idle: ClickHouse's own maximum
	maxErrorBody   = 64 << 10         // of an error reply, kept for the message
	maxRawBody     = 16 << 20         // of a reply in a FORMAT the SQL named itself
)

// client is one ClickHouse server, as a connection form describes it.
type client struct {
	base     string // "http://host:8123"
	user     string
	password string
	database string // the connection's database, sent with every query unless it keeps its session's
	http     *http.Client
	tunnel   *sshtunnel.Tunnel // the SSH connection requests go through, or nil
}

// openClient is a client for cfg: its certificates read, and signed in to
// its SSH server when it has one. close() ends both.
func openClient(cfg Config) (*client, error) {
	tlsCfg, err := cfg.tlsConfig()
	if err != nil {
		return nil, &ConnectionError{Summary: err.Error(), Detail: err.Error()}
	}
	var tunnel *sshtunnel.Tunnel
	if cfg.SSH.Enabled {
		ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
		defer cancel()
		if tunnel, err = sshtunnel.Open(ctx, cfg.SSH); err != nil {
			return nil, &ConnectionError{Summary: describeConnectError(err, cfg), Detail: err.Error()}
		}
	}
	return newClientWith(cfg, tlsCfg, tunnel), nil
}

// newClient is a client for cfg straight to the server, the system's CAs
// checking HTTPS (the tests' setup client).
func newClient(cfg Config) *client { return newClientWith(cfg, nil, nil) }

func newClientWith(cfg Config, tlsCfg *tls.Config, tunnel *sshtunnel.Tunnel) *client {
	scheme := "http"
	if cfg.Secure {
		scheme = "https"
	}
	transport := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		DialContext:         (&net.Dialer{Timeout: connectTimeout}).DialContext,
		TLSClientConfig:     tlsCfg,
		TLSHandshakeTimeout: connectTimeout,
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     90 * time.Second,
	}
	if tunnel != nil {
		// Through the SSH server, which also looks the host up; never through
		// an HTTP proxy, which couldn't reach the far side.
		transport.Proxy = nil
		transport.DialContext = tunnel.DialContext
	}
	return &client{
		base:     scheme + "://" + net.JoinHostPort(strings.TrimSpace(cfg.Host), strconv.Itoa(cfg.Port)),
		user:     strings.TrimSpace(cfg.User),
		password: cfg.Password,
		database: strings.TrimSpace(cfg.Database),
		http:     &http.Client{Transport: transport},
		tunnel:   tunnel,
	}
}

// close lets the client go. Its tunnel closes a little later: a query
// stopped just now still sends its KILL QUERY through it (kill).
func (c *client) close() {
	go func() {
		time.Sleep(killTimeout)
		c.http.CloseIdleConnections()
		c.tunnel.Close()
	}()
}

// tlsConfig is how HTTPS checks the server and shows SpyDB's own
// certificate: nil (Go's defaults, the system's CAs) when nothing is set.
func (c Config) tlsConfig() (*tls.Config, error) {
	if !c.Secure || (c.CACert == "" && c.ClientCert == "" && c.ClientKey == "" && !c.SkipVerify) {
		return nil, nil
	}
	t := &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: c.SkipVerify}
	if p := sshtunnel.ExpandHome(c.CACert); p != "" {
		data, err := os.ReadFile(p)
		if err != nil {
			return nil, fmt.Errorf("Can't read the CA certificate file %s.", p)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(data) {
			return nil, fmt.Errorf("%s isn't a PEM certificate (.crt or .pem).", filepath.Base(p))
		}
		t.RootCAs = pool
	}
	if cert, key := sshtunnel.ExpandHome(c.ClientCert), sshtunnel.ExpandHome(c.ClientKey); cert != "" || key != "" {
		pair, err := tls.LoadX509KeyPair(cert, key)
		if err != nil {
			return nil, fmt.Errorf("Can't use the client certificate and key: %s.", strings.TrimSuffix(err.Error(), "."))
		}
		t.Certificates = []tls.Certificate{pair}
	}
	return t, nil
}

// request is one query to run.
type request struct {
	sql          string
	params       map[string]string // query parameters, {name:Type} in the SQL → param_name
	settings     map[string]string // settings for this query only, e.g. mutations_sync
	session      string            // the session to run in (SET, USE and temporary tables carry over); "" for none
	sessionCheck bool              // fail if the session has gone, rather than quietly start a new one
	keepDatabase bool              // send no database: the session's own (its USE) applies
	queryID      string            // for KILL QUERY; made up when empty
	rawFormat    bool              // the SQL names its own FORMAT: hand the body back as text
}

// reply is what came back.
type reply struct {
	columns  []string
	types    []string
	rowCount int // rows handed to each
	summary  summary
	raw      string // the body as text, for rawFormat
	queryID  string
}

// summary is the X-ClickHouse-Summary header: what the query read and wrote.
type summary struct {
	ReadRows    int64
	WrittenRows int64
	ResultRows  int64
}

// run sends req and reads the reply, handing each row to each as it
// arrives (nil to skip rows). A cancelled ctx kills the query on the server
// too: closing the connection alone would leave it running.
func (c *client) run(ctx context.Context, req request, each func(row []*string) error) (*reply, error) {
	if req.queryID == "" {
		req.queryID = newID()
	}
	q := url.Values{}
	if !req.rawFormat {
		q.Set("default_format", "TabSeparatedWithNamesAndTypes")
	}
	if !req.keepDatabase && c.database != "" {
		q.Set("database", c.database)
	}
	if req.session != "" {
		q.Set("session_id", req.session)
		q.Set("session_timeout", strconv.Itoa(sessionSeconds))
		if req.sessionCheck {
			q.Set("session_check", "1")
		}
	}
	q.Set("query_id", req.queryID)
	for k, v := range req.params {
		q.Set("param_"+k, v)
	}
	for k, v := range req.settings {
		q.Set(k, v)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/?"+q.Encode(), strings.NewReader(req.sql))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "text/plain; charset=utf-8")
	// Always named: a blank user is ClickHouse's "default", and its password
	// (blank or not) must be checked, not skipped.
	user := c.user
	if user == "" {
		user = "default"
	}
	httpReq.Header.Set("X-ClickHouse-User", user)
	httpReq.Header.Set("X-ClickHouse-Key", c.password)

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			c.kill(req.queryID)
		case <-done:
		}
	}()

	resp, err := c.http.Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return nil, toQueryError(ctx.Err())
		}
		return nil, err
	}
	defer resp.Body.Close()
	r := &reply{summary: parseSummary(resp.Header.Get("X-ClickHouse-Summary")), queryID: req.queryID}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
		text := strings.TrimSpace(string(body))
		if text == "" {
			text = resp.Status
		}
		return nil, parseException(text)
	}
	if req.rawFormat {
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxRawBody))
		if err != nil {
			return nil, c.readError(ctx, err)
		}
		r.raw = string(body)
		return r, nil
	}
	if err := parseTSV(resp.Body, r, each); err != nil {
		return nil, c.readError(ctx, err)
	}
	return r, nil
}

// readError is err from reading a reply: a cancelled query, or the connection cut.
func (c *client) readError(ctx context.Context, err error) error {
	var qe *QueryError
	if errors.As(err, &qe) {
		return qe
	}
	if ctx.Err() != nil {
		return toQueryError(ctx.Err())
	}
	return &QueryError{Message: "The connection to ClickHouse was lost while reading the reply: " + err.Error()}
}

// kill asks the server to stop queryID: a cancelled HTTP request alone
// leaves the query running to its end. Best effort, a few seconds at most.
func (c *client) kill(queryID string) {
	ctx, cancel := context.WithTimeout(context.Background(), killTimeout)
	defer cancel()
	_, _ = c.run(ctx, request{sql: "KILL QUERY WHERE query_id = {id:String} ASYNC", params: map[string]string{"id": queryID}, queryID: "kill-" + queryID}, nil)
}

// rows runs req and collects every row.
func (c *client) rows(ctx context.Context, req request) ([][]*string, *reply, error) {
	rows := [][]*string{}
	r, err := c.run(ctx, req, func(row []*string) error {
		rows = append(rows, row)
		return nil
	})
	return rows, r, err
}

// parseTSV reads a TabSeparatedWithNamesAndTypes body: names, types, then
// rows. An error ClickHouse hit after it had started sending rows comes as a
// line "__exception__" followed by the exception text.
func parseTSV(body io.Reader, r *reply, each func(row []*string) error) error {
	br := bufio.NewReaderSize(body, 64<<10)
	names, ok, err := readLine(br)
	if err != nil {
		return err
	}
	if !ok {
		return nil // nothing came back: a statement without rows
	}
	if strings.HasPrefix(names, "Code: ") && strings.Contains(names, "DB::Exception") {
		rest, _ := io.ReadAll(io.LimitReader(br, maxErrorBody))
		return parseException(names + "\n" + string(rest))
	}
	types, _, err := readLine(br)
	if err != nil {
		return err
	}
	r.columns = splitFields(names)
	r.types = splitFields(types)
	for {
		line, ok, err := readLine(br)
		if err != nil {
			return err
		}
		if !ok {
			return nil
		}
		if line == "__exception__" {
			// The marker, if the exception text follows; else a value that happens to read so.
			if next, _ := br.Peek(6); string(next) == "Code: " {
				rest, _ := io.ReadAll(io.LimitReader(br, maxErrorBody))
				return parseException(string(rest))
			}
		}
		fields := strings.Split(line, "\t")
		if len(fields) != len(r.columns) {
			return fmt.Errorf("ClickHouse sent a row with %d values for %d columns", len(fields), len(r.columns))
		}
		row := make([]*string, len(fields))
		for i, f := range fields {
			if f == `\N` {
				continue
			}
			v := unescapeTSV(f)
			row[i] = &v
		}
		r.rowCount++
		if each != nil {
			if err := each(row); err != nil {
				return err
			}
		}
	}
}

// readLine is the next line without its newline; ok is false at the end.
func readLine(br *bufio.Reader) (line string, ok bool, err error) {
	line, err = br.ReadString('\n')
	if err == io.EOF {
		if line == "" {
			return "", false, nil
		}
		return line, true, nil
	}
	if err != nil {
		return "", false, err
	}
	return strings.TrimSuffix(line, "\n"), true, nil
}

func splitFields(line string) []string {
	fields := strings.Split(line, "\t")
	for i, f := range fields {
		fields[i] = unescapeTSV(f)
	}
	return fields
}

// unescapeTSV undoes ClickHouse's TabSeparated escaping: \b \f \r \n \t \0
// \' \\ (and \a \v \xHH, which it also reads); any other \c is c.
func unescapeTSV(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' || i+1 >= len(s) {
			b.WriteByte(s[i])
			continue
		}
		i++
		switch s[i] {
		case 'b':
			b.WriteByte('\b')
		case 'f':
			b.WriteByte('\f')
		case 'r':
			b.WriteByte('\r')
		case 'n':
			b.WriteByte('\n')
		case 't':
			b.WriteByte('\t')
		case '0':
			b.WriteByte(0)
		case 'a':
			b.WriteByte('\a')
		case 'v':
			b.WriteByte('\v')
		case 'x':
			if i+2 < len(s) {
				if v, err := strconv.ParseUint(s[i+1:i+3], 16, 8); err == nil {
					b.WriteByte(byte(v))
					i += 2
					continue
				}
			}
			b.WriteByte('x')
		default:
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

// parseSummary reads the X-ClickHouse-Summary header, whose numbers are strings.
func parseSummary(header string) summary {
	var raw map[string]string
	if header == "" || json.Unmarshal([]byte(header), &raw) != nil {
		return summary{}
	}
	n := func(key string) int64 {
		v, _ := strconv.ParseInt(raw[key], 10, 64)
		return v
	}
	return summary{ReadRows: n("read_rows"), WrittenRows: n("written_rows"), ResultRows: n("result_rows")}
}

// newID is a random id for sessions, queries and saved connections.
func newID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// quoteIdent quotes a database, table or column name for SQL: backticks,
// with backslashes and backticks inside escaped.
func quoteIdent(name string) string {
	return "`" + strings.NewReplacer(`\`, `\\`, "`", "\\`").Replace(name) + "`"
}

// quoteTable is `db`.`table`.
func quoteTable(database, table string) string {
	return quoteIdent(database) + "." + quoteIdent(table)
}
