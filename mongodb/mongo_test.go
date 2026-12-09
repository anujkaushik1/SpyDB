package mongodb

import (
	"context"
	"fmt"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// testServer connects a Service to the MongoDB at SPYDB_MONGO_URL (e.g.
// mongodb://127.0.0.1:27017), in a new database spydb_test_<random> filled
// with made-up documents; the database is dropped afterwards. Only
// spydb_test_* databases are ever written. Skipped without the variable.
func testServer(t *testing.T) (*Service, *mongo.Database) {
	t.Helper()
	url := os.Getenv("SPYDB_MONGO_URL")
	if url == "" {
		t.Skip("set SPYDB_MONGO_URL to a MongoDB to test against (only spydb_test_* databases are written)")
	}
	// Recent connections go to a settings folder of the test's own.
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)

	b := make([]byte, 4)
	rand.Read(b)
	name := "spydb_test_" + hex.EncodeToString(b)
	client, err := mongo.Connect(options.Client().ApplyURI(url))
	if err != nil {
		t.Fatal(err)
	}
	db := client.Database(name)
	t.Cleanup(func() {
		if !strings.HasPrefix(db.Name(), "spydb_test_") {
			t.Fatalf("refusing to drop %s", db.Name())
		}
		db.Drop(context.Background())
		client.Disconnect(context.Background())
	})
	ctx := context.Background()
	orders := bson.A{}
	for i := 1; i <= 120; i++ {
		order := bson.D{
			{Key: "_id", Value: int32(i)},
			{Key: "status", Value: []string{"PAID", "NEW", "SHIPPED"}[i%3]},
			{Key: "total", Value: int64(i * 100)},
			{Key: "placed", Value: bson.NewDateTimeFromTime(time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, i))},
			{Key: "address", Value: bson.D{{Key: "city", Value: "Delhi"}, {Key: "pin", Value: int64(110001)}}},
		}
		if i%10 == 0 {
			order = append(order, bson.E{Key: "note", Value: "gift"})
		}
		orders = append(orders, order)
	}
	if _, err := db.Collection("orders").InsertMany(ctx, []any(orders)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Collection("people").InsertOne(ctx, bson.D{{Key: "name", Value: "Asha"}}); err != nil {
		t.Fatal(err)
	}

	s := &Service{}
	t.Cleanup(s.Disconnect)
	info, err := s.Connect(Config{URI: url, Database: name})
	if err != nil {
		t.Fatal(err)
	}
	if info.Database != name || info.ServerVersion == "" {
		t.Fatalf("connected to %+v", info)
	}
	return s, db
}

func TestBrowse(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()

	names, err := s.ListDatabases(ctx)
	if err != nil || !slices.Contains(names, db.Name()) {
		t.Fatalf("databases: %v %v", names, err)
	}
	colls, err := s.ListCollections(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(colls) != 2 || colls[0].Name != "orders" || colls[0].Count == nil || *colls[0].Count != 120 || colls[1].Name != "people" {
		t.Fatalf("collections: %+v", colls)
	}

	page, err := s.FindDocuments(ctx, DocumentQuery{Collection: "orders", PageSize: 50})
	if err != nil || len(page.Documents) != 50 || !page.HasMore {
		t.Fatalf("first page: %d documents, more %v, %v", len(page.Documents), page.HasMore, err)
	}
	doc := page.Documents[0]
	if doc.ID != `{"$numberInt":"1"}` || strings.Join(doc.Order, ",") != "_id,status,total,placed,address" ||
		doc.Fields["total"].Type != "long" || doc.Fields["total"].Text != "100" || doc.Fields["total"].Hash == "" || doc.Hash == "" || doc.Fields["placed"].Text != "2024-01-02T00:00:00.000Z" {
		t.Fatalf("document: %+v", doc)
	}
	last, err := s.FindDocuments(ctx, DocumentQuery{Collection: "orders", PageSize: 50, Page: 2})
	if err != nil || len(last.Documents) != 20 || last.HasMore {
		t.Fatalf("last page: %d, more %v, %v", len(last.Documents), last.HasMore, err)
	}

	found, err := s.FindDocuments(ctx, DocumentQuery{Collection: "orders", PageSize: 50, SortBy: "total", SortDesc: true, Filters: []Filter{
		{Field: "status", Operator: "eq", Value: "PAID"},
		{Field: "total", Operator: "gte", Value: "6000", Type: "number"},
		{Field: "address.city", Operator: "starts", Value: "Del"},
		{Field: "placed", Operator: "lt", Value: "2024-04-01", Type: "date"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	// PAID is every 3rd; total ≥ 6000 is i ≥ 60; placed before April is i ≤ 90.
	var ids []string
	for _, d := range found.Documents {
		ids = append(ids, d.Fields["_id"].Text)
	}
	if strings.Join(ids, ",") != "90,87,84,81,78,75,72,69,66,63,60" {
		t.Fatalf("filtered, sorted: %v", ids)
	}
	gifts, _ := s.FindDocuments(ctx, DocumentQuery{Collection: "orders", PageSize: 50, Filters: []Filter{{Field: "note", Operator: "exists"}}})
	if len(gifts.Documents) != 12 {
		t.Fatalf("note exists: %d", len(gifts.Documents))
	}
}

// read is one document straight from the server.
func read(t *testing.T, db *mongo.Database, id any) bson.Raw {
	t.Helper()
	r, err := db.Collection("orders").FindOne(context.Background(), bson.D{{Key: "_id", Value: id}}).Raw()
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestSaveDocuments(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	page := load(t, s, DocumentQuery{Collection: "orders", PageSize: 10})
	d1, d2 := page.doc(t, int32(1)), page.doc(t, int32(2))

	saved, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{
		editOf(d1, map[string]FieldChange{
			"total":   {Text: "150"},                                                     // a typed cell: stays a long
			"status":  {Remove: true},                                                    // ✕ in the cell editor
			"rating":  {Text: "4.5", Type: "double"},                                     // an added column of numbers
			"address": {Text: `{"city":"Pune","pin":110001}`, Type: "json", Typed: true}, // the JSON view
		}),
		editOf(d2, map[string]FieldChange{"note": {Text: "5", Type: "number", Typed: true}}),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(saved) != 2 || saved[0].Fields["total"].Text != "150" || saved[1].Fields["note"].Type != "int" || saved[1].Fields["note"].Text != "5" {
		t.Fatalf("saved: %+v", saved)
	}
	r := read(t, db, int32(1))
	if r.Lookup("total").Type != bson.TypeInt64 || r.Lookup("total").Int64() != 150 {
		t.Errorf("total: %v", r.Lookup("total"))
	}
	if _, err := r.LookupErr("status"); err == nil {
		t.Error("status should be gone")
	}
	if r.Lookup("rating").Double() != 4.5 {
		t.Errorf("rating: %v", r.Lookup("rating"))
	}
	if pin := r.Lookup("address", "pin"); pin.Type != bson.TypeInt64 || r.Lookup("address", "city").StringValue() != "Pune" {
		t.Errorf("address: %v (pin should stay a long)", r.Lookup("address"))
	}

	// Someone else changes order 3's total after it was loaded: nothing saves, order 4 included.
	if _, err := db.Collection("orders").UpdateOne(ctx, bson.D{{Key: "_id", Value: int32(3)}}, bson.D{{Key: "$set", Value: bson.D{{Key: "total", Value: int64(999)}}}}); err != nil {
		t.Fatal(err)
	}
	_, err = s.SaveDocuments(ctx, page.Target, []DocumentEdit{
		editOf(page.doc(t, int32(4)), map[string]FieldChange{"total": {Text: "1"}}),
		editOf(page.doc(t, int32(3)), map[string]FieldChange{"total": {Text: "1"}}),
	})
	if err == nil || !strings.Contains(err.Error(), "changed since you loaded it (it was “300”, now “999”)") {
		t.Fatalf("conflict: %v", err)
	}
	if read(t, db, int32(4)).Lookup("total").Int64() != 400 {
		t.Error("order 4 was saved although order 3 had changed")
	}

	fresh := load(t, s, DocumentQuery{Collection: "orders", PageSize: 10}).doc(t, int32(1))
	for _, bad := range []DocumentEdit{
		editOf(fresh, map[string]FieldChange{"_id": {Text: "9"}}),
		editOf(fresh, map[string]FieldChange{"total": {Text: "lots"}}),
		editOf(fresh, map[string]FieldChange{"a.b": {Text: "x"}}),
		{ID: `{"$numberInt":"9999"}`, Old: map[string]Shown{"total": {}}, Changes: map[string]FieldChange{"total": {Text: "1"}}},
	} {
		if _, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{bad}); err == nil {
			t.Errorf("%+v should be refused", bad)
		}
	}
}

func TestDeleteDocuments(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	page := load(t, s, DocumentQuery{Collection: "orders", PageSize: 3})
	// Order 3 changes behind the grid's back: nothing is deleted.
	db.Collection("orders").UpdateOne(ctx, bson.D{{Key: "_id", Value: int32(3)}}, bson.D{{Key: "$set", Value: bson.D{{Key: "status", Value: "X"}}}})
	_, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.Documents[0]), deleteOf(page.Documents[2])})
	if err == nil || !strings.Contains(err.Error(), "status changed since you loaded it") {
		t.Fatalf("conflict: %v", err)
	}
	n, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.Documents[0]), deleteOf(page.Documents[1])})
	if err != nil || n != 2 {
		t.Fatalf("deleted %d: %v", n, err)
	}
	if left, _ := db.Collection("orders").CountDocuments(ctx, bson.D{}); left != 118 {
		t.Fatalf("%d left", left)
	}
}

func TestRunQuery(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	run := func(text string) QueryResult {
		t.Helper()
		r, err := s.RunQuery(ctx, "tab1", "", text)
		if err != nil {
			t.Fatalf("%s: %v", text, err)
		}
		return r
	}

	r := run(`db.orders.find({status: 'PAID'}).sort({total: -1})`)
	if len(r.Documents) != 40 || r.More || !r.Editable || !r.Deletable || r.Documents[0].Fields["total"].Text != "12000" || r.Target.Database != db.Name() || r.Target.UUID == "" {
		t.Fatalf("find: %d docs, more %v, editable %v", len(r.Documents), r.More, r.Editable)
	}
	r = run(`db.orders.find({}, {total: 1})`)
	if len(r.Documents) != 50 || !r.More || len(r.Documents[0].Order) != 2 || !r.Editable || r.Deletable {
		t.Fatalf("find all: %d, more %v, fields %v", len(r.Documents), r.More, r.Documents[0].Order)
	}
	total := len(r.Documents)
	for more := r.More; more; {
		p, err := s.FetchMore(ctx, "tab1", r.RunID)
		if err != nil {
			t.Fatal(err)
		}
		total += len(p.Documents)
		more = p.More
	}
	if total != 120 {
		t.Fatalf("paged through %d", total)
	}
	if _, err := s.FetchMore(ctx, "tab1", r.RunID); err == nil {
		t.Error("a finished result should be closed")
	}

	r = run(`db.orders.aggregate([{$group: {_id: "$status", n: {$sum: 1}}}, {$sort: {_id: 1}}])`)
	if len(r.Documents) != 3 || r.Editable || r.Documents[0].Fields["_id"].Text != "NEW" || r.Documents[0].Fields["n"].Text != "40" {
		t.Fatalf("aggregate: %+v", r.Documents)
	}
	if r = run(`db.orders.countDocuments({note: {$exists: true}})`); r.Message != "12 documents" {
		t.Fatalf("count: %q", r.Message)
	}
	if r = run(`db.orders.distinct("status")`); len(r.Documents) != 3 || r.Message != "3 distinct values" {
		t.Fatalf("distinct: %+v %q", r.Documents, r.Message)
	}
	if r = run(`db.people.insertOne({_id: ObjectId("64f1c0ffee0000000000abcd"), name: 'Ravi', joined: ISODate("2024-05-01T00:00:00Z")})`); r.Message != "Inserted 1 document (_id 64f1c0ffee0000000000abcd)" {
		t.Fatalf("insertOne: %q", r.Message)
	}
	if r = run(`db.people.insertMany([{name: "A"}, {name: "B"}])`); r.Message != "Inserted 2 documents" {
		t.Fatalf("insertMany: %q", r.Message)
	}
	if r = run(`db.orders.updateMany({status: "NEW"}, {$set: {status: "OPEN"}})`); r.Message != "Matched 40 documents, changed 40" {
		t.Fatalf("updateMany: %q", r.Message)
	}
	if r = run(`db.people.updateOne({name: "Zed"}, {$set: {age: 3}}, {upsert: true})`); !strings.HasPrefix(r.Message, "Matched 0 documents, changed 0, inserted 1 (_id ") {
		t.Fatalf("upsert: %q", r.Message)
	}
	if r = run(`db.orders.deleteMany({status: "OPEN"})`); r.Message != "Deleted 40 documents" {
		t.Fatalf("deleteMany: %q", r.Message)
	}
	if r = run(`db.people.findOne({name: "Ravi"})`); len(r.Documents) != 1 || r.Documents[0].Fields["joined"].Type != "date" {
		t.Fatalf("findOne: %+v", r.Documents)
	}
	if n, _ := db.Collection("orders").CountDocuments(ctx, bson.D{}); n != 80 {
		t.Fatalf("%d orders left", n)
	}

	var syntax *SyntaxError
	if _, err := s.RunQuery(ctx, "tab1", "", "db.orders.find({a: })"); !errors.As(err, &syntax) {
		t.Errorf("a typo should be a SyntaxError: %v", err)
	}
	if _, err := s.RunQuery(ctx, "tab1", "", "db.orders.drop()"); err == nil || !strings.Contains(err.Error(), "doesn’t run drop") {
		t.Errorf("drop: %v", err)
	}

	// Esc: the call's context ends.
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := s.RunQuery(cancelled, "tab1", "", `db.orders.find({$where: "sleep(100) || true"})`); err == nil {
		t.Error("a cancelled run should fail")
	}
}

func TestSavedConnections(t *testing.T) {
	s, _ := testServer(t) // its Connect put one in Recent
	lists, err := s.SavedConnections()
	if err != nil || len(lists.Recent) != 1 || len(lists.Saved) != 0 {
		t.Fatalf("after connecting: %+v %v", lists, err)
	}
	saved, err := s.SaveConnection(SavedConnection{Name: " Local ", Config: lists.Recent[0].Config})
	if err != nil || saved.Name != "Local" || saved.ID == "" {
		t.Fatalf("save: %+v %v", saved, err)
	}
	// The connect form keeps every connection that works: the same target
	// again is the same entry (its name kept), never a second one.
	again, err := s.SaveConnection(SavedConnection{Name: "", Config: saved.Config})
	if err != nil || again.ID != saved.ID || again.Name != "Local" {
		t.Fatalf("the same target again: %+v %v", again, err)
	}
	if lists, _ := s.SavedConnections(); len(lists.Saved) != 1 {
		t.Fatalf("saved twice: %+v", lists.Saved)
	}
	// A new one without a name is named after its database and first host.
	other := saved.Config
	other.Database = "spydb_test_other"
	named, err := s.SaveConnection(SavedConnection{Config: other})
	if err != nil || named.ID == saved.ID || !strings.HasPrefix(named.Name, "spydb_test_other @ ") {
		t.Fatalf("a nameless new one: %+v %v", named, err)
	}
	if err := s.DeleteConnection(named.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteConnection(saved.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.ClearRecent(); err != nil {
		t.Fatal(err)
	}
	if lists, _ := s.SavedConnections(); len(lists.Saved)+len(lists.Recent) != 0 {
		t.Fatalf("after clearing: %+v", lists)
	}
}

// dumpAll is every document of a collection as canonical extended JSON,
// keyed by its _id's: equal strings mean the document is exactly the same.
func dumpAll(t *testing.T, coll *mongo.Collection) map[string]string {
	t.Helper()
	cursor, err := coll.Find(context.Background(), bson.D{})
	if err != nil {
		t.Fatal(err)
	}
	defer cursor.Close(context.Background())
	out := map[string]string{}
	for cursor.Next(context.Background()) {
		id, _ := bson.MarshalExtJSON(bson.D{{Key: "_id", Value: cursor.Current.Lookup("_id")}}, true, false)
		doc, _ := bson.MarshalExtJSON(cursor.Current, true, false)
		out[string(id)] = string(doc)
	}
	return out
}

// Saving or deleting a document touches that document and no other,
// whatever its _id is: a number, text or an ObjectId.
func TestOnlyThatDocumentChanges(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	// mixed: 30 documents with _ids of the three kinds, alike otherwise.
	coll := db.Collection("mixed")
	var docs bson.A
	var ids []any
	for i := 0; i < 30; i++ {
		var id any
		switch i % 3 {
		case 0:
			id = int32(i)
		case 1:
			id = fmt.Sprintf("doc-%d", i)
		default:
			id = bson.NewObjectID()
		}
		ids = append(ids, id)
		docs = append(docs, bson.D{{Key: "_id", Value: id}, {Key: "city", Value: "Delhi"}, {Key: "total", Value: int64(100)}, {Key: "tags", Value: bson.A{"a", "b"}}})
	}
	if _, err := coll.InsertMany(ctx, docs); err != nil {
		t.Fatal(err)
	}
	// The _ids as the screen sends them (Document.ID): as FindDocuments lists them.
	reload := func() DocumentPage {
		page, err := s.FindDocuments(ctx, DocumentQuery{Collection: "mixed", PageSize: 100})
		if err != nil || len(page.Documents) == 0 {
			t.Fatalf("%d documents, %v", len(page.Documents), err)
		}
		return page
	}
	page := reload()
	keyOf := func(id any) string {
		b, _ := bson.MarshalExtJSON(bson.D{{Key: "_id", Value: id}}, true, false)
		return string(b)
	}
	docOf := func(id any) Document {
		for _, d := range page.Documents {
			if d.Fields["_id"].Text == screenIDText(id) {
				return d
			}
		}
		t.Fatalf("no document shown with _id %v", id)
		return Document{}
	}

	expectOnly := func(what string, before, after map[string]string, changed ...any) {
		t.Helper()
		want := map[string]bool{}
		for _, id := range changed {
			want[keyOf(id)] = true
		}
		for key, was := range before {
			if want[key] {
				if after[key] == was {
					t.Errorf("%s: %s should have changed", what, key)
				}
				continue
			}
			if after[key] != was {
				t.Errorf("%s: %s changed too:\n  was %s\n  now %s", what, key, was, after[key])
			}
		}
		if len(after) != len(before)-countDeleted(before, after, want) {
			t.Errorf("%s: %d documents, was %d", what, len(after), len(before))
		}
	}

	for i, picked := range []int{3, 4, 5} { // one of each kind of _id, one at a time
		before := dumpAll(t, coll)
		_, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{
			editOf(docOf(ids[picked]), map[string]FieldChange{"city": {Text: fmt.Sprintf("Pune%d", i)}, "note": {Text: "added"}}),
		})
		if err != nil {
			t.Fatal(err)
		}
		expectOnly(fmt.Sprintf("save %v", ids[picked]), before, dumpAll(t, coll), ids[picked])
	}

	// Several at once (one transaction, or one by one on a single server).
	before := dumpAll(t, coll)
	_, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{
		editOf(docOf(ids[9]), map[string]FieldChange{"total": {Text: "900"}}),
		editOf(docOf(ids[10]), map[string]FieldChange{"total": {Text: "1000"}}),
		editOf(docOf(ids[11]), map[string]FieldChange{"tags": {Remove: true}}),
	})
	if err != nil {
		t.Fatal(err)
	}
	expectOnly("save 9, 10, 11", before, dumpAll(t, coll), ids[9], ids[10], ids[11])

	// Delete one of each kind, then two at once.
	page = reload()
	for _, picked := range []int{15, 16, 17} {
		before := dumpAll(t, coll)
		n, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(docOf(ids[picked]))})
		if err != nil || n != 1 {
			t.Fatal(n, err)
		}
		after := dumpAll(t, coll)
		if _, there := after[keyOf(ids[picked])]; there {
			t.Errorf("%v wasn't deleted", ids[picked])
		}
		expectOnly(fmt.Sprintf("delete %v", ids[picked]), before, after, ids[picked])
	}
	before = dumpAll(t, coll)
	if n, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(docOf(ids[20])), deleteOf(docOf(ids[22]))}); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	after := dumpAll(t, coll)
	expectOnly("delete 20 and 22", before, after, ids[20], ids[22])
	if len(after) != 25 {
		t.Errorf("%d documents left; want 25", len(after))
	}
}

// screenIDText is an _id as Document.Fields["_id"].Text shows it.
func screenIDText(id any) string {
	switch v := id.(type) {
	case int32:
		return fmt.Sprint(v)
	case string:
		return v
	case bson.ObjectID:
		return v.Hex()
	}
	return fmt.Sprint(id)
}

// countDeleted is how many of the changed documents (want) are gone from after.
func countDeleted(before, after map[string]string, want map[string]bool) int {
	n := 0
	for key := range want {
		if _, was := before[key]; was {
			if _, is := after[key]; !is {
				n++
			}
		}
	}
	return n
}
