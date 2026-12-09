package dynamo

import (
	"context"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

func TestSearchKeys(t *testing.T) {
	details := TableDetails{
		PartitionKey: "id", SortKey: "at",
		KeyTypes: map[string]string{"id": "S", "at": "N", "pan": "S", "phone": "N", "blob": "B", "status": "S"},
		Indexes: []IndexDetails{
			{Name: "byPan", PartitionKey: "pan"},
			{Name: "byPhone", PartitionKey: "phone", SortKey: "at"},
			{Name: "byBlob", PartitionKey: "blob"},
			{Name: "byStatus", PartitionKey: "id", SortKey: "status"}, // a local index: the table's partition key
		},
	}
	labels := func(value string) string {
		var out []string
		for _, k := range searchKeys(details, value) {
			out = append(out, keyLabel(k)+"/"+k.kind)
		}
		return strings.Join(out, ",")
	}
	for value, want := range map[string]string{
		"ABCDE1234F":                           "id/S,byPan: pan/S",
		"8f14e45f-ceea-467f-a0e6-2c9b5c1a3f11": "id/S,byPan: pan/S",
		"9876543210":                           "id/S,byPan: pan/S,byPhone: phone/N",
		"-3.5":                                 "id/S,byPan: pan/S,byPhone: phone/N",
	} {
		if got := labels(value); got != want {
			t.Errorf("%s: %s; want %s", value, got, want)
		}
	}
	numbers := TableDetails{PartitionKey: "n", KeyTypes: map[string]string{"n": "N"}}
	if got := searchKeys(numbers, "ABCDE1234F"); len(got) != 0 {
		t.Errorf("a text value has no number key to use: %v", got)
	}
}

// recording is a proxy to DynamoDB Local that notes every call's name, so
// a test can see that a search only describes tables and queries them.
func recording(t *testing.T, target string) (string, func() []string) {
	t.Helper()
	to, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(to)
	var mu sync.Mutex
	var ops []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		ops = append(ops, strings.TrimPrefix(r.Header.Get("X-Amz-Target"), "DynamoDB_20120810."))
		mu.Unlock()
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	return server.URL, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(ops)
	}
}

// searchTablesLocal makes spydb_search_users (key id; global indexes on
// pan, text, and phone, a number) and spydb_search_numbers (key n, a
// number) on DynamoDB Local, with a few items.
func searchTablesLocal(t *testing.T, url string) (users, numbers string) {
	t.Helper()
	setup := connected(t, url)
	client, _ := setup.dynamoClient()
	users, numbers = "spydb_search_users", "spydb_search_numbers"
	for _, name := range []string{users, numbers} {
		client.DeleteTable(t.Context(), &dynamodb.DeleteTableInput{TableName: aws.String(name)})
		t.Cleanup(func() {
			client.DeleteTable(context.Background(), &dynamodb.DeleteTableInput{TableName: aws.String(name)})
		})
	}
	attr := func(name string, kind types.ScalarAttributeType) types.AttributeDefinition {
		return types.AttributeDefinition{AttributeName: aws.String(name), AttributeType: kind}
	}
	hash := func(name string) []types.KeySchemaElement {
		return []types.KeySchemaElement{{AttributeName: aws.String(name), KeyType: types.KeyTypeHash}}
	}
	if _, err := client.CreateTable(t.Context(), &dynamodb.CreateTableInput{
		TableName:            aws.String(users),
		AttributeDefinitions: []types.AttributeDefinition{attr("id", "S"), attr("pan", "S"), attr("phone", "N")},
		KeySchema:            hash("id"),
		GlobalSecondaryIndexes: []types.GlobalSecondaryIndex{
			{IndexName: aws.String("byPan"), KeySchema: hash("pan"), Projection: &types.Projection{ProjectionType: types.ProjectionTypeAll}},
			{IndexName: aws.String("byPhone"), KeySchema: hash("phone"), Projection: &types.Projection{ProjectionType: types.ProjectionTypeKeysOnly}},
		},
		BillingMode: types.BillingModePayPerRequest,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.CreateTable(t.Context(), &dynamodb.CreateTableInput{
		TableName: aws.String(numbers), AttributeDefinitions: []types.AttributeDefinition{attr("n", "N")}, KeySchema: hash("n"),
		BillingMode: types.BillingModePayPerRequest,
	}); err != nil {
		t.Fatal(err)
	}
	s := func(v string) types.AttributeValue { return &types.AttributeValueMemberS{Value: v} }
	n := func(v string) types.AttributeValue { return &types.AttributeValueMemberN{Value: v} }
	for _, item := range []map[string]types.AttributeValue{
		{"id": s("u1"), "pan": s("ABCDE1234F"), "phone": n("9876543210"), "note": s("ABCDE1234F")},
		{"id": s("u2"), "pan": s("ABCDE1234F"), "phone": n("42")},
		{"id": s("42"), "pan": s("ZZZZZ9999Z")},
		{"id": s("ABCDE1234F")},
	} {
		put(t, client, users, item)
	}
	put(t, client, numbers, map[string]types.AttributeValue{"n": n("42")})
	put(t, client, numbers, map[string]types.AttributeValue{"n": n("9876543210")})
	return users, numbers
}

func localURL(t *testing.T) string {
	t.Helper()
	url := os.Getenv("SPYDB_DYNAMO_LOCAL")
	if url == "" {
		t.Skip("set SPYDB_DYNAMO_LOCAL to a DynamoDB Local, e.g. http://127.0.0.1:8001 (these tests write)")
	}
	return url
}

func found(r TableSearch) string {
	var out []string
	for _, k := range r.Found {
		out = append(out, fmt.Sprintf("%s:%s=%d", k.Index, k.Key, k.Count))
	}
	return strings.Join(out, ",")
}

// Only by keys, only reading: DescribeTable and Query, never a Scan or a write.
func TestValueSearchDynamoDBLocal(t *testing.T) {
	local := localURL(t)
	users, numbers := searchTablesLocal(t, local)
	proxy, ops := recording(t, local)
	s := connected(t, proxy)

	r, err := s.SearchTableForValue(t.Context(), " ABCDE1234F ", users)
	if err != nil {
		t.Fatal(err)
	}
	// The table's key (item ABCDE1234F) and byPan (2 items); not "note", which is no key.
	if got := found(r); got != ":id=1,byPan:pan=2" || len(r.Searched) != 2 || r.Error != "" {
		t.Errorf("ABCDE1234F: %s (%+v)", got, r)
	}
	r, _ = s.SearchTableForValue(t.Context(), "ABCDE1234F", numbers)
	if r.Skipped == "" || len(r.Searched) != 0 {
		t.Errorf("a text value in a table keyed by a number: %+v", r)
	}
	// A number: the text key "42", the number index, and the number table.
	r, _ = s.SearchTableForValue(t.Context(), "42", users)
	if got := found(r); got != ":id=1,byPhone:phone=1" {
		t.Errorf("42 in users: %s (%+v)", got, r)
	}
	r, _ = s.SearchTableForValue(t.Context(), "42", numbers)
	if got := found(r); got != ":n=1" {
		t.Errorf("42 in numbers: %s (%+v)", got, r)
	}
	r, _ = s.SearchTableForValue(t.Context(), "nowhere", users)
	if len(r.Found) != 0 || len(r.Searched) != 2 {
		t.Errorf("nowhere: %+v", r)
	}
	for _, op := range ops() {
		if op != "DescribeTable" && op != "Query" {
			t.Errorf("the search called %s", op)
		}
	}
	if !slices.Contains(ops(), "Query") {
		t.Error("no Query went through the proxy")
	}
}

func TestValueSearchCountCappedDynamoDBLocal(t *testing.T) {
	local := localURL(t)
	users, _ := searchTablesLocal(t, local)
	s := connected(t, local)
	client, _ := s.dynamoClient()
	for batch := 0; batch < 44; batch++ {
		var writes []types.WriteRequest
		for i := 0; i < 25; i++ {
			writes = append(writes, types.WriteRequest{PutRequest: &types.PutRequest{Item: map[string]types.AttributeValue{
				"id": &types.AttributeValueMemberS{Value: fmt.Sprintf("bulk-%d-%d", batch, i)}, "pan": &types.AttributeValueMemberS{Value: "SAMEPAN"}}}})
		}
		if _, err := client.BatchWriteItem(t.Context(), &dynamodb.BatchWriteItemInput{RequestItems: map[string][]types.WriteRequest{users: writes}}); err != nil {
			t.Fatal(err)
		}
	}
	r, err := s.SearchTableForValue(t.Context(), "SAMEPAN", users)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Found) != 1 || r.Found[0].Count != 1001 || !r.Found[0].Capped {
		t.Errorf("1100 items should count as 1001, capped: %+v", r)
	}
}

// slowDynamo answers DescribeTable at once and holds every Query until the
// request is given up, for the time limit and Stop.
func slowDynamo(t *testing.T) (string, func() int) {
	t.Helper()
	var mu sync.Mutex
	queries := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body) // read whole: only then does the server see the client go
		op := strings.TrimPrefix(r.Header.Get("X-Amz-Target"), "DynamoDB_20120810.")
		var out any = map[string]any{}
		switch op {
		case "DescribeTable":
			out = map[string]any{"Table": map[string]any{"TableName": "slow",
				"KeySchema":            []any{map[string]any{"AttributeName": "id", "KeyType": "HASH"}},
				"AttributeDefinitions": []any{map[string]any{"AttributeName": "id", "AttributeType": "S"}}}}
		case "Query":
			mu.Lock()
			queries++
			mu.Unlock()
			select {
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
			}
			return
		}
		body, _ := json.Marshal(out)
		w.Header().Set("Content-Type", "application/x-amz-json-1.0")
		w.Header().Set("X-Amz-Crc32", fmt.Sprint(crc32.ChecksumIEEE(body)))
		w.Write(body)
	}))
	t.Cleanup(server.Close)
	return server.URL, func() int { mu.Lock(); defer mu.Unlock(); return queries }
}

func TestValueSearchTimeoutDynamo(t *testing.T) {
	url, queries := slowDynamo(t)
	s := connected(t, url)
	before := searchTimeout
	searchTimeout = 300 * time.Millisecond
	t.Cleanup(func() { searchTimeout = before })
	began := time.Now()
	r, err := s.SearchTableForValue(t.Context(), "ABCDE1234F", "slow")
	if err != nil {
		t.Fatal(err)
	}
	if r.TimedOut != "id" || time.Since(began) > 3*time.Second || queries() < 1 {
		t.Errorf("timed out: %+v after %v", r, time.Since(began))
	}
}

func TestValueSearchCancelDynamo(t *testing.T) {
	url, queries := slowDynamo(t)
	s := connected(t, url)
	ctx, cancel := context.WithCancel(t.Context())
	time.AfterFunc(300*time.Millisecond, cancel)
	began := time.Now()
	if _, err := s.SearchTableForValue(ctx, "ABCDE1234F", "slow"); err == nil {
		t.Fatal("a cancelled search should fail")
	}
	if time.Since(began) > 2*time.Second || queries() != 1 {
		t.Errorf("cancel took %v, %d queries", time.Since(began), queries())
	}
}

func TestValueSearchNotConnectedDynamo(t *testing.T) {
	if _, err := (&Service{}).SearchTableForValue(t.Context(), "x", "t"); err == nil {
		t.Error("expected an error when not connected")
	}
}
