package mongodb

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// These tests prove that a save or a delete touches exactly the documents
// meant, or nothing: each compares every document of the database (the
// collection edited and a bystander beside it) before and after. They run
// against SPYDB_MONGO_URL, a single server or a replica set (run them
// against both).

// loaded is a page as the grid has it: its documents and their Target.
type loaded struct{ DocumentPage }

func load(t *testing.T, s *Service, q DocumentQuery) loaded {
	t.Helper()
	if q.PageSize == 0 {
		q.PageSize = 100
	}
	page, err := s.FindDocuments(context.Background(), q)
	if err != nil {
		t.Fatal(err)
	}
	if page.Target.Collection != q.Collection || page.Target.Database == "" || page.Target.Conn == 0 {
		t.Fatalf("target: %+v", page.Target)
	}
	return loaded{page}
}

// doc is the loaded document with this _id (a Go value: int32(1), "1", an ObjectID…).
func (l loaded) doc(t *testing.T, id any) Document {
	t.Helper()
	want := extJSON(id, true)
	for _, d := range l.Documents {
		if d.ID == want {
			return d
		}
	}
	t.Fatalf("no document loaded with _id %s", want)
	return Document{}
}

// shownOf is a field as the grid sends it back: its text and hash, or absent.
func shownOf(d Document, field string) Shown {
	v, ok := d.Fields[field]
	if !ok {
		return Shown{}
	}
	return Shown{Has: true, Null: v.Type == "null", Text: v.Text, Hash: v.Hash}
}

// editOf is a save of changes to a loaded document, as the grid makes it.
func editOf(d Document, changes map[string]FieldChange) DocumentEdit {
	old := map[string]Shown{}
	for field := range changes {
		old[field] = shownOf(d, field)
	}
	return DocumentEdit{ID: d.ID, Old: old, Changes: changes}
}

// deleteOf is a delete of a loaded document, as the grid makes it: every
// field but _id (the grid can't edit _id, so it doesn't send it).
func deleteOf(d Document) DocumentDelete {
	old := map[string]Shown{}
	for field := range d.Fields {
		if field != "_id" {
			old[field] = shownOf(d, field)
		}
	}
	return DocumentDelete{ID: d.ID, Hash: d.Hash, Old: old}
}

// dumpDB is every document of every collection of db as canonical Extended
// JSON, keyed "collection|{"_id":…}": equal strings, the same document.
func dumpDB(t *testing.T, db *mongo.Database) map[string]string {
	t.Helper()
	names, err := db.ListCollectionNames(context.Background(), bson.D{})
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, name := range names {
		for id, doc := range dumpAll(t, db.Collection(name)) {
			out[name+"|"+id] = doc
		}
	}
	return out
}

// docKey is a document's key in dumpDB.
func docKey(collection string, id any) string {
	b, _ := bson.MarshalExtJSON(bson.D{{Key: "_id", Value: id}}, true, false)
	return collection + "|" + string(b)
}

// expectOnly checks that exactly the documents keys changed (or went)
// between before and after: no other document of the database.
func expectOnly(t *testing.T, what string, before, after map[string]string, keys ...string) {
	t.Helper()
	var diff []string
	for k, was := range before {
		if after[k] != was {
			diff = append(diff, k)
		}
	}
	for k := range after {
		if _, ok := before[k]; !ok {
			diff = append(diff, k)
		}
	}
	slices.Sort(diff)
	want := slices.Clone(keys)
	slices.Sort(want)
	if !slices.Equal(diff, want) {
		t.Errorf("%s: changed %v; want exactly %v", what, diff, want)
	}
}

// insert puts documents in a collection of db, failing the test on error.
func insert(t *testing.T, db *mongo.Database, collection string, docs ...bson.D) {
	t.Helper()
	all := make([]any, len(docs))
	for i, d := range docs {
		all[i] = d
	}
	if _, err := db.Collection(collection).InsertMany(context.Background(), all); err != nil {
		t.Fatal(err)
	}
}

// mustFail checks err is a refusal that says what (and that nothing was changed).
func mustFail(t *testing.T, what string, err error, says string) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: should be refused", what)
	}
	if !strings.Contains(err.Error(), says) {
		t.Fatalf("%s: %v; want …%s…", what, err, says)
	}
}

// Two documents with the same fields and values: only the one picked changes.
func TestTwinDocuments(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	twin := func(id int32) bson.D {
		return bson.D{{Key: "_id", Value: id}, {Key: "name", Value: "Asha"}, {Key: "city", Value: "Delhi"}, {Key: "total", Value: int64(100)}}
	}
	insert(t, db, "twins", twin(1), twin(2), twin(3), twin(4))
	insert(t, db, "bystander", twin(1), twin(2), twin(3), twin(4))
	page := load(t, s, DocumentQuery{Collection: "twins"})

	before := dumpDB(t, db)
	if _, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(page.doc(t, int32(2)), map[string]FieldChange{"city": {Text: "Pune"}})}); err != nil {
		t.Fatal(err)
	}
	expectOnly(t, "save twin 2", before, dumpDB(t, db), docKey("twins", int32(2)))

	before = dumpDB(t, db)
	if n, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.doc(t, int32(3)))}); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	expectOnly(t, "delete twin 3", before, dumpDB(t, db), docKey("twins", int32(3)))

	// Several twins at once: 1 and 4 only.
	before = dumpDB(t, db)
	if n, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.doc(t, int32(1))), deleteOf(page.doc(t, int32(4)))}); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	expectOnly(t, "delete twins 1 and 4", before, dumpDB(t, db), docKey("twins", int32(1)), docKey("twins", int32(4)))
}

// _ids that look alike but are different values: 1 and "1", an ObjectId
// and its hex as text, 1.5 and "1.5", {a, b} and {b, a}, null. Each edit
// and delete hits only its own document; an _id that only equals another
// as a number (a long 1 for an int 1) is refused, not taken for it.
func TestLookalikeIDs(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	oid := bson.NewObjectID()
	ids := []any{
		int32(1), "1",
		oid, oid.Hex(),
		1.5, "1.5",
		bson.D{{Key: "a", Value: int32(1)}, {Key: "b", Value: int32(2)}},
		bson.D{{Key: "b", Value: int32(2)}, {Key: "a", Value: int32(1)}},
		nil, "null",
		true, "true",
	}
	var docs []bson.D
	for _, id := range ids {
		docs = append(docs, bson.D{{Key: "_id", Value: id}, {Key: "city", Value: "Delhi"}, {Key: "n", Value: int64(7)}})
	}
	insert(t, db, "alike", docs...)
	insert(t, db, "bystander", docs...)
	page := load(t, s, DocumentQuery{Collection: "alike"})
	if len(page.Documents) != len(ids) {
		t.Fatalf("%d documents loaded", len(page.Documents))
	}

	for i, id := range ids {
		before := dumpDB(t, db)
		if _, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(page.doc(t, id), map[string]FieldChange{"city": {Text: fmt.Sprintf("edited %d", i)}})}); err != nil {
			t.Fatalf("save %v: %v", id, err)
		}
		expectOnly(t, fmt.Sprintf("save _id %v", id), before, dumpDB(t, db), docKey("alike", id))
	}

	// The same number as another type finds the int document: refused, nothing changed.
	page = load(t, s, DocumentQuery{Collection: "alike"})
	one := page.doc(t, int32(1))
	before := dumpDB(t, db)
	for _, other := range []string{`{"$numberLong":"1"}`, `{"$numberDouble":"1.0"}`, `{"$numberDecimal":"1"}`} {
		edit := editOf(one, map[string]FieldChange{"city": {Text: "wrong"}})
		edit.ID = other
		_, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{edit})
		mustFail(t, "save by "+other, err, "isn’t the one you loaded")
		del := deleteOf(one)
		del.ID = other
		_, err = s.DeleteDocuments(ctx, page.Target, []DocumentDelete{del})
		mustFail(t, "delete by "+other, err, "isn’t the one you loaded")
	}
	// A document's fields sent with the _id of its look-alike: refused (they don't hold the same).
	text1 := page.doc(t, "1")
	edit := editOf(one, map[string]FieldChange{"city": {Text: "wrong"}})
	edit.ID = text1.ID
	_, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{edit})
	mustFail(t, "int 1's fields with \"1\"'s _id", err, "changed since you loaded it")
	del := deleteOf(one)
	del.ID = text1.ID
	_, err = s.DeleteDocuments(ctx, page.Target, []DocumentDelete{del})
	mustFail(t, "delete int 1 by \"1\"'s _id", err, "changed since you loaded it")
	expectOnly(t, "refused look-alikes", before, dumpDB(t, db))

	// Delete each one alone, then the rest together.
	for _, id := range ids[:6] {
		before := dumpDB(t, db)
		if n, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.doc(t, id))}); err != nil || n != 1 {
			t.Fatalf("delete %v: %d, %v", id, n, err)
		}
		expectOnly(t, fmt.Sprintf("delete _id %v", id), before, dumpDB(t, db), docKey("alike", id))
	}
	before = dumpDB(t, db)
	var rest []DocumentDelete
	var keys []string
	for _, id := range ids[6:] {
		rest = append(rest, deleteOf(page.doc(t, id)))
		keys = append(keys, docKey("alike", id))
	}
	if n, err := s.DeleteDocuments(ctx, page.Target, rest); err != nil || n != len(rest) {
		t.Fatal(n, err)
	}
	expectOnly(t, "delete the rest together", before, dumpDB(t, db), keys...)
	if n, _ := db.Collection("bystander").CountDocuments(ctx, bson.D{}); n != int64(len(ids)) {
		t.Fatalf("bystander has %d documents", n)
	}
}

// Someone else changes a document between load and save: the save or
// delete is refused and nothing at all is written, even when the change
// shows the same in the grid (a long 100 made an int 100, a long inside
// an object made an int, a field added, the fields reordered).
func TestChangedMeanwhile(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	coll := db.Collection("orders")
	set := func(id int32, update bson.D) {
		t.Helper()
		if _, err := coll.UpdateOne(ctx, bson.D{{Key: "_id", Value: id}}, update); err != nil {
			t.Fatal(err)
		}
	}
	page := load(t, s, DocumentQuery{Collection: "orders", PageSize: 30})

	cases := []struct {
		what    string
		id      int32
		meddle  func()
		changes map[string]FieldChange
		says    string
	}{
		{"a value", 1, func() { set(1, bson.D{{Key: "$set", Value: bson.D{{Key: "total", Value: int64(5)}}}}) },
			map[string]FieldChange{"total": {Text: "7"}}, "it was “100”, now “5”"},
		{"the type only (long 200 → int 200)", 2, func() { set(2, bson.D{{Key: "$set", Value: bson.D{{Key: "total", Value: int32(200)}}}}) },
			map[string]FieldChange{"total": {Text: "7"}}, "its type or something inside it is different now"},
		{"inside an object (pin long → int)", 3, func() { set(3, bson.D{{Key: "$set", Value: bson.D{{Key: "address.pin", Value: int32(110001)}}}}) },
			map[string]FieldChange{"address": {Text: `{"city":"Pune","pin":110001}`, Type: "json", Typed: true}}, "its type or something inside it is different now"},
		{"a field removed", 4, func() { set(4, bson.D{{Key: "$unset", Value: bson.D{{Key: "status", Value: ""}}}}) },
			map[string]FieldChange{"status": {Text: "PAID"}}, "now nothing (no such field)"},
		{"a field added where there was none", 5, func() { set(5, bson.D{{Key: "$set", Value: bson.D{{Key: "note", Value: "hi"}}}}) },
			map[string]FieldChange{"note": {Text: "mine"}}, "it was nothing (no such field), now “hi”"},
		{"the document deleted", 6, func() { coll.DeleteOne(ctx, bson.D{{Key: "_id", Value: int32(6)}}) },
			map[string]FieldChange{"total": {Text: "7"}}, "isn’t there any more"},
	}
	for _, c := range cases {
		c.meddle()
		before := dumpDB(t, db)
		// With a good document beside it: neither is saved.
		_, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{
			editOf(page.doc(t, int32(20)), map[string]FieldChange{"total": {Text: "1"}}),
			editOf(page.doc(t, c.id), c.changes),
		})
		mustFail(t, "save after "+c.what, err, c.says)
		expectOnly(t, "refused save after "+c.what, before, dumpDB(t, db))
	}

	// A change to another field doesn't stop a save of this one, and stays.
	set(7, bson.D{{Key: "$set", Value: bson.D{{Key: "status", Value: "THEIRS"}}}})
	before := dumpDB(t, db)
	if _, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(page.doc(t, int32(7)), map[string]FieldChange{"total": {Text: "777"}})}); err != nil {
		t.Fatal(err)
	}
	expectOnly(t, "save of another field", before, dumpDB(t, db), docKey("orders", int32(7)))
	if r := read(t, db, int32(7)); r.Lookup("status").StringValue() != "THEIRS" || r.Lookup("total").Int64() != 777 {
		t.Fatalf("order 7: %v", r)
	}

	// Deletes: any change at all to the document stops it.
	dels := []struct {
		what   string
		id     int32
		meddle func()
		says   string
	}{
		{"a value", 8, func() { set(8, bson.D{{Key: "$set", Value: bson.D{{Key: "status", Value: "X"}}}}) }, "status changed since you loaded it"},
		{"a field added", 9, func() { set(9, bson.D{{Key: "$set", Value: bson.D{{Key: "extra", Value: 1}}}}) }, "extra was added since you loaded it"},
		{"the type only", 11, func() { set(11, bson.D{{Key: "$set", Value: bson.D{{Key: "total", Value: int32(1100)}}}}) }, "a value’s type or something inside it changed"},
		{"inside an object", 12, func() { set(12, bson.D{{Key: "$set", Value: bson.D{{Key: "address.pin", Value: 110001.0}}}}) }, "address changed since you loaded it"},
		{"the fields reordered", 13, func() {
			doc := read(t, db, int32(13))
			elems, _ := doc.Elements()
			re := bson.D{{Key: "_id", Value: int32(13)}}
			for i := len(elems) - 1; i >= 0; i-- {
				if elems[i].Key() != "_id" {
					re = append(re, bson.E{Key: elems[i].Key(), Value: elems[i].Value()})
				}
			}
			if _, err := coll.ReplaceOne(ctx, bson.D{{Key: "_id", Value: int32(13)}}, re); err != nil {
				t.Fatal(err)
			}
		}, "changed since you loaded it"},
		{"the document deleted", 14, func() { coll.DeleteOne(ctx, bson.D{{Key: "_id", Value: int32(14)}}) }, "isn’t there any more"},
	}
	for _, c := range dels {
		c.meddle()
		before := dumpDB(t, db)
		_, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.doc(t, int32(21))), deleteOf(page.doc(t, c.id))})
		mustFail(t, "delete after "+c.what, err, c.says)
		expectOnly(t, "refused delete after "+c.what, before, dumpDB(t, db))
	}
}

// Compare: the same collection on both sides. The side that loaded first
// is stale after the other side's save or delete: its save of the changed
// field, and its edit or delete of a document the other side deleted, are
// refused, and the collection stays as the other side left it.
func TestTwoSidesOfCompare(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	left := load(t, s, DocumentQuery{Collection: "orders", PageSize: 20})
	right := load(t, s, DocumentQuery{Collection: "orders", PageSize: 20})
	if left.Target != right.Target {
		t.Fatalf("two loads of one collection: %+v, %+v", left.Target, right.Target)
	}

	// Left saves order 5's total; right's save of it is refused.
	before := dumpDB(t, db)
	if _, err := s.SaveDocuments(ctx, left.Target, []DocumentEdit{editOf(left.doc(t, int32(5)), map[string]FieldChange{"total": {Text: "555"}})}); err != nil {
		t.Fatal(err)
	}
	expectOnly(t, "left's save", before, dumpDB(t, db), docKey("orders", int32(5)))
	before = dumpDB(t, db)
	_, err := s.SaveDocuments(ctx, right.Target, []DocumentEdit{editOf(right.doc(t, int32(5)), map[string]FieldChange{"total": {Text: "999"}})})
	mustFail(t, "right's stale save", err, "it was “500”, now “555”")
	// …and its delete of order 5 (changed) too.
	_, err = s.DeleteDocuments(ctx, right.Target, []DocumentDelete{deleteOf(right.doc(t, int32(5)))})
	mustFail(t, "right's delete of a changed document", err, "total changed since you loaded it")
	expectOnly(t, "right's refused writes", before, dumpDB(t, db))

	// Left deletes order 6; right's edit and delete of it are refused.
	if n, err := s.DeleteDocuments(ctx, left.Target, []DocumentDelete{deleteOf(left.doc(t, int32(6)))}); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	before = dumpDB(t, db)
	_, err = s.SaveDocuments(ctx, right.Target, []DocumentEdit{editOf(right.doc(t, int32(6)), map[string]FieldChange{"status": {Text: "BACK"}})})
	mustFail(t, "right's edit of a deleted document", err, "isn’t there any more")
	_, err = s.DeleteDocuments(ctx, right.Target, []DocumentDelete{deleteOf(right.doc(t, int32(6)))})
	mustFail(t, "right's delete of a deleted document", err, "isn’t there any more")
	expectOnly(t, "nothing written or put back", before, dumpDB(t, db))

	// Right's save of another document, still as loaded, works.
	if _, err := s.SaveDocuments(ctx, right.Target, []DocumentEdit{editOf(right.doc(t, int32(9)), map[string]FieldChange{"status": {Text: "RIGHT"}})}); err != nil {
		t.Fatal(err)
	}
	expectOnly(t, "right's good save", before, dumpDB(t, db), docKey("orders", int32(9)))
}

// Saves and deletes of documents picked from a sorted, filtered page touch
// those documents, found by _id, not by their place in the page.
func TestSortedAndFiltered(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	page := load(t, s, DocumentQuery{Collection: "orders", SortBy: "total", SortDesc: true, PageSize: 10,
		Filters: []Filter{{Field: "status", Operator: "eq", Value: "PAID"}, {Field: "total", Operator: "lt", Value: "9000", Type: "number"}}})
	// PAID is every 3rd _id; total < 9000 is _id < 90; sorted by total, largest first.
	var shown []string
	for _, d := range page.Documents {
		shown = append(shown, d.Fields["_id"].Text)
	}
	if strings.Join(shown, ",") != "87,84,81,78,75,72,69,66,63,60" {
		t.Fatalf("page: %v", shown)
	}
	before := dumpDB(t, db)
	if _, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(page.Documents[3], map[string]FieldChange{"note": {Text: "4th shown"}})}); err != nil {
		t.Fatal(err)
	}
	expectOnly(t, "save the 4th shown", before, dumpDB(t, db), docKey("orders", int32(78)))

	before = dumpDB(t, db)
	if n, err := s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.Documents[0]), deleteOf(page.Documents[9])}); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	expectOnly(t, "delete the 1st and 10th shown", before, dumpDB(t, db), docKey("orders", int32(87)), docKey("orders", int32(60)))

	// Sorted by a field many documents share (status): ties keep _id order, and the picked one is the one changed.
	page = load(t, s, DocumentQuery{Collection: "orders", SortBy: "status", PageSize: 5, Filters: []Filter{{Field: "note", Operator: "exists"}}})
	before = dumpDB(t, db)
	picked := page.Documents[2]
	if _, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(picked, map[string]FieldChange{"status": {Null: true}})}); err != nil {
		t.Fatal(err)
	}
	id, _ := parseID(picked.ID)
	expectOnly(t, "set the 3rd shown to null", before, dumpDB(t, db), "orders|"+fmt.Sprintf(`{"_id":%s}`, extJSON(id, true)))
}

// A save of one field writes that field only: every other field keeps its
// exact BSON (types the grid shows as text, too). An edited field keeps
// its type, in a cell and in the JSON view, inside objects too.
func TestTypesKept(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	dec, _ := bson.ParseDecimal128("12.50")
	when := bson.NewDateTimeFromTime(time.Date(2024, 5, 1, 10, 30, 0, 123e6, time.UTC))
	oid := bson.NewObjectID()
	insert(t, db, "kinds", bson.D{
		{Key: "_id", Value: "k"},
		{Key: "str", Value: "text"},
		{Key: "i32", Value: int32(5)},
		{Key: "i64", Value: int64(5)},
		{Key: "dbl", Value: 5.0},
		{Key: "dec", Value: dec},
		{Key: "date", Value: when},
		{Key: "oid", Value: oid},
		{Key: "bin", Value: bson.Binary{Subtype: 4, Data: []byte("0123456789abcdef")}},
		{Key: "ts", Value: bson.Timestamp{T: 1700000000, I: 3}},
		{Key: "re", Value: bson.Regex{Pattern: "^a", Options: "i"}},
		{Key: "obj", Value: bson.D{{Key: "a", Value: int64(1)}, {Key: "b", Value: 2.0}, {Key: "c", Value: when}, {Key: "d", Value: dec}}},
		{Key: "arr", Value: bson.A{int64(1), int32(2), 3.0}},
		{Key: "nul", Value: nil},
		{Key: "yes", Value: true},
		{Key: "big", Value: strings.Repeat("x", 100_000)},
	})
	raw := func() bson.Raw {
		r, err := db.Collection("kinds").FindOne(ctx, bson.D{{Key: "_id", Value: "k"}}).Raw()
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	same := func(what string, was, now bson.Raw, changed ...string) {
		t.Helper()
		elems, _ := was.Elements()
		for _, e := range elems {
			if slices.Contains(changed, e.Key()) {
				continue
			}
			v := now.Lookup(e.Key())
			if v.Type != e.Value().Type || string(v.Value) != string(e.Value().Value) {
				t.Errorf("%s: %s changed: was %v, now %v", what, e.Key(), e.Value(), v)
			}
		}
	}
	saveField := func(field string, change FieldChange) bson.Raw {
		t.Helper()
		page := load(t, s, DocumentQuery{Collection: "kinds"})
		was := raw()
		if _, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(page.doc(t, "k"), map[string]FieldChange{field: change})}); err != nil {
			t.Fatalf("%s: %v", field, err)
		}
		now := raw()
		same("save "+field, was, now, field)
		return now
	}

	saveField("str", FieldChange{Text: "other"})
	for _, c := range []struct {
		field, text string
		want        bson.Type
	}{
		{"i32", "6", bson.TypeInt32}, {"i64", "6", bson.TypeInt64}, {"dbl", "6", bson.TypeDouble}, {"dec", "6.75", bson.TypeDecimal128},
		{"date", "2025-01-02T03:04:05Z", bson.TypeDateTime}, {"oid", bson.NewObjectID().Hex(), bson.TypeObjectID}, {"yes", "f", bson.TypeBoolean},
	} {
		if got := saveField(c.field, FieldChange{Text: c.text}).Lookup(c.field); got.Type != c.want {
			t.Errorf("%s became %v; want %v", c.field, got.Type, c.want)
		}
	}
	// The JSON view: numbers typed as JSON keep the field's own number type.
	for _, c := range []struct {
		field, text string
		want        bson.Type
	}{{"i64", "7", bson.TypeInt64}, {"dbl", "7", bson.TypeDouble}, {"dec", "7.25", bson.TypeDecimal128}, {"i32", "7", bson.TypeInt32}} {
		if got := saveField(c.field, FieldChange{Text: c.text, Type: "number", Typed: true}).Lookup(c.field); got.Type != c.want {
			t.Errorf("JSON view %s became %v; want %v", c.field, got.Type, c.want)
		}
	}
	// An object changed in the JSON view: the changed number keeps its type, the rest stay exactly.
	now := saveField("obj", FieldChange{Text: `{"a": 9, "b": 2.0, "c": {"$date": "2024-05-01T10:30:00.123Z"}, "d": {"$numberDecimal": "12.50"}}`, Type: "json", Typed: true})
	obj := now.Lookup("obj").Document()
	if obj.Lookup("a").Type != bson.TypeInt64 || obj.Lookup("a").Int64() != 9 || obj.Lookup("b").Type != bson.TypeDouble ||
		obj.Lookup("c").Type != bson.TypeDateTime || obj.Lookup("d").Type != bson.TypeDecimal128 || obj.Lookup("d").Decimal128().String() != "12.50" {
		t.Errorf("obj: %v", obj)
	}
	now = saveField("arr", FieldChange{Text: `[1, 5, 3]`, Type: "json", Typed: true})
	if vals, _ := now.Lookup("arr").Array().Values(); vals[0].Type != bson.TypeInt64 || vals[1].Type != bson.TypeInt32 || vals[2].Type != bson.TypeDouble {
		t.Errorf("arr: %v", now.Lookup("arr"))
	}
	// The huge value is never written by a save of another field (checked by same()); set to null, it becomes null.
	if v := saveField("big", FieldChange{Null: true}).Lookup("big"); v.Type != bson.TypeNull {
		t.Errorf("big: %v", v.Type)
	}
}

// A save goes to the collection the documents were read from, over the
// same connection, and nowhere else: not to the database the sidebar
// shows now, not to a collection of the same name in another database,
// not after reconnecting, not to a collection dropped and made again.
func TestSavesGoWhereTheDocumentsCameFrom(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	other := db.Client().Database(db.Name() + "_b")
	t.Cleanup(func() {
		if strings.HasPrefix(other.Name(), "spydb_test_") {
			other.Drop(context.Background())
		}
	})
	// The other database holds the same orders, the same _ids and values.
	var same []bson.D
	for i := int32(1); i <= 20; i++ {
		same = append(same, bson.D{{Key: "_id", Value: i}, {Key: "status", Value: []string{"PAID", "NEW", "SHIPPED"}[i%3]}, {Key: "total", Value: int64(i * 100)}})
	}
	insert(t, other, "orders", same...)
	page := load(t, s, DocumentQuery{Collection: "orders", PageSize: 20})
	both := func() map[string]string {
		out := dumpDB(t, db)
		for k, v := range dumpDB(t, other) {
			out["b:"+k] = v
		}
		return out
	}

	// The sidebar switches to the other database: a save of the loaded page still goes to the first.
	if _, err := s.SwitchDatabase(other.Name()); err != nil {
		t.Fatal(err)
	}
	before := both()
	if _, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(page.doc(t, int32(2)), map[string]FieldChange{"note": {Text: "first db"}})}); err != nil {
		t.Fatal(err)
	}
	expectOnly(t, "save after switching databases", before, both(), docKey("orders", int32(2)))
	page = load(t, s, DocumentQuery{Database: db.Name(), Collection: "orders", PageSize: 20})

	// The target pointed at the other database (its own orders, same _ids): refused, nothing changes anywhere.
	wrong := page.Target
	wrong.Database = other.Name()
	before = both()
	_, err := s.SaveDocuments(ctx, wrong, []DocumentEdit{editOf(page.doc(t, int32(4)), map[string]FieldChange{"total": {Text: "1"}})})
	mustFail(t, "save into another database", err, "isn’t the collection these documents were read from")
	_, err = s.DeleteDocuments(ctx, wrong, []DocumentDelete{deleteOf(page.doc(t, int32(4)))})
	mustFail(t, "delete in another database", err, "isn’t the collection these documents were read from")
	expectOnly(t, "refused other database", before, both())

	// Connected again (a new connection, maybe another server): the old target is refused.
	cfg := s.cfg
	if _, err := s.Connect(cfg); err != nil {
		t.Fatal(err)
	}
	before = both()
	_, err = s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(page.doc(t, int32(4)), map[string]FieldChange{"total": {Text: "1"}})})
	mustFail(t, "save after reconnecting", err, "connected again since these documents were read")
	_, err = s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.doc(t, int32(4)))})
	mustFail(t, "delete after reconnecting", err, "connected again since these documents were read")
	expectOnly(t, "refused after reconnecting", before, both())

	// The collection dropped and made again with the very same documents: refused.
	page = load(t, s, DocumentQuery{Database: db.Name(), Collection: "orders", PageSize: 20})
	docs := dumpAll(t, db.Collection("orders"))
	if err := db.Collection("orders").Drop(ctx); err != nil {
		t.Fatal(err)
	}
	var again []any
	for _, text := range docs {
		var d bson.D
		if err := bson.UnmarshalExtJSON([]byte(text), true, &d); err != nil {
			t.Fatal(err)
		}
		again = append(again, d)
	}
	if _, err := db.Collection("orders").InsertMany(ctx, again); err != nil {
		t.Fatal(err)
	}
	before = both()
	_, err = s.SaveDocuments(ctx, page.Target, []DocumentEdit{editOf(page.doc(t, int32(4)), map[string]FieldChange{"total": {Text: "1"}})})
	mustFail(t, "save into a collection made again", err, "it was dropped, or made again")
	_, err = s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.doc(t, int32(4)))})
	mustFail(t, "delete in a collection made again", err, "it was dropped, or made again")
	expectOnly(t, "refused after the drop", before, both())
}

// Field names a save can't write safely are refused before anything is sent.
func TestFieldNamesRefused(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	page := load(t, s, DocumentQuery{Collection: "orders", PageSize: 5})
	before := dumpDB(t, db)
	for _, field := range []string{"_id", "address.city", "$set", "$where", "", "a\x00b"} {
		_, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{
			editOf(page.doc(t, int32(2)), map[string]FieldChange{"total": {Text: "1"}}),
			editOf(page.doc(t, int32(1)), map[string]FieldChange{field: {Text: "x"}}),
		})
		if err == nil {
			t.Errorf("field %q should be refused", field)
		}
	}
	// The same document twice in one save, or one delete: refused.
	_, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{
		editOf(page.doc(t, int32(1)), map[string]FieldChange{"total": {Text: "1"}}),
		editOf(page.doc(t, int32(1)), map[string]FieldChange{"status": {Text: "x"}}),
	})
	mustFail(t, "one document twice", err, "is in the save twice")
	_, err = s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.doc(t, int32(1))), deleteOf(page.doc(t, int32(1)))})
	mustFail(t, "one delete twice", err, "is picked twice")
	// A delete without the document's hash can't be checked whole: refused.
	noHash := deleteOf(page.doc(t, int32(3)))
	noHash.Hash = ""
	_, err = s.DeleteDocuments(ctx, page.Target, []DocumentDelete{noHash})
	mustFail(t, "a delete without its hash", err, "can’t tell exactly what")
	// An edit without the field's hash: refused.
	noFieldHash := editOf(page.doc(t, int32(3)), map[string]FieldChange{"total": {Text: "1"}})
	old := noFieldHash.Old["total"]
	old.Hash = ""
	noFieldHash.Old["total"] = old
	_, err = s.SaveDocuments(ctx, page.Target, []DocumentEdit{noFieldHash})
	mustFail(t, "an edit without its hash", err, "can’t tell exactly what total held")
	expectOnly(t, "refused names", before, dumpDB(t, db))
}

// A document changed by someone else after the check and before its
// write: on a replica set the transaction starts again, the check refuses
// it, and nothing is written; on a single server the documents before it
// stay written, and the error names them and the ones not written.
func TestChangedBetweenCheckAndWrite(t *testing.T) {
	s, db := testServer(t)
	ctx := context.Background()
	coll := db.Collection("orders")
	page := load(t, s, DocumentQuery{Collection: "orders", PageSize: 20})
	meddle := func(id int32) {
		var once sync.Once
		beforeWrite = func(i int) {
			if i == 1 {
				once.Do(func() {
					if _, err := coll.UpdateOne(context.Background(), bson.D{{Key: "_id", Value: id}}, bson.D{{Key: "$set", Value: bson.D{{Key: "total", Value: int64(-1)}}}}); err != nil {
						t.Error(err)
					}
				})
			}
		}
		t.Cleanup(func() { beforeWrite = nil })
	}

	meddle(2)
	before := dumpDB(t, db)
	_, err := s.SaveDocuments(ctx, page.Target, []DocumentEdit{
		editOf(page.doc(t, int32(1)), map[string]FieldChange{"total": {Text: "11"}}),
		editOf(page.doc(t, int32(2)), map[string]FieldChange{"total": {Text: "22"}}),
		editOf(page.doc(t, int32(3)), map[string]FieldChange{"total": {Text: "33"}}),
	})
	after := dumpDB(t, db)
	if s.txns {
		mustFail(t, "replica set save", err, "it was “200”, now “-1”")
		expectOnly(t, "replica set: nothing of the save written", before, after, docKey("orders", int32(2)))
	} else {
		mustFail(t, "single server save", err, "1 of 3 documents were saved (_id 1), then the one with _id 2 wasn’t: it changed a moment ago. The rest (_id 3) weren’t saved either")
		expectOnly(t, "single server: only _id 1 of the save", before, after, docKey("orders", int32(1)), docKey("orders", int32(2)))
	}
	beforeWrite = nil

	page = load(t, s, DocumentQuery{Collection: "orders", PageSize: 20})
	meddle(5)
	before = dumpDB(t, db)
	_, err = s.DeleteDocuments(ctx, page.Target, []DocumentDelete{deleteOf(page.doc(t, int32(4))), deleteOf(page.doc(t, int32(5))), deleteOf(page.doc(t, int32(6)))})
	after = dumpDB(t, db)
	if s.txns {
		mustFail(t, "replica set delete", err, "total changed since you loaded it")
		expectOnly(t, "replica set: nothing deleted", before, after, docKey("orders", int32(5)))
	} else {
		mustFail(t, "single server delete", err, "1 of 3 documents were deleted (_id 4), then the one with _id 5 wasn’t")
		expectOnly(t, "single server: only _id 4 deleted", before, after, docKey("orders", int32(4)), docKey("orders", int32(5)))
	}
	t.Logf("transactions: %v", s.txns)
}
