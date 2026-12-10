package mongodb

import (
	"context"
	"slices"
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

// ⌘P finds a collection in any database: ListAllCollections lists every
// database's collections and views, A to Z, without counting documents.
func TestListAllCollections(t *testing.T) {
	s, a := testServer(t)
	ctx := context.Background()
	b := a.Client().Database(a.Name() + "_b")
	t.Cleanup(func() {
		if strings.HasPrefix(b.Name(), "spydb_test_") {
			b.Drop(context.Background())
		}
	})
	if _, err := b.Collection("orders").InsertOne(ctx, bson.D{{Key: "_id", Value: 1}, {Key: "status", Value: "OTHER"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Collection("only_b").InsertOne(ctx, bson.D{{Key: "x", Value: 1}}); err != nil {
		t.Fatal(err)
	}
	if err := b.CreateView(ctx, "big_orders", "orders", bson.A{bson.D{{Key: "$match", Value: bson.D{}}}}); err != nil {
		t.Fatal(err)
	}

	all, err := s.ListAllCollections(ctx)
	if err != nil {
		t.Fatal(err)
	}
	of := func(name string) DatabaseCollections {
		i := slices.IndexFunc(all, func(d DatabaseCollections) bool { return d.Database == name })
		if i < 0 {
			t.Fatalf("%s not listed: %+v", name, all)
		}
		return all[i]
	}
	names := func(d DatabaseCollections) string {
		var out []string
		for _, c := range d.Collections {
			if c.Count != nil {
				t.Errorf("%s.%s has a count: nothing is counted for ⌘P", d.Database, c.Name)
			}
			out = append(out, c.Name+":"+c.Kind)
		}
		return strings.Join(out, " ")
	}
	if da := of(a.Name()); da.Error != "" || names(da) != "orders:collection people:collection" {
		t.Fatalf("%s: %q %q", a.Name(), names(da), da.Error)
	}
	if db := of(b.Name()); db.Error != "" || names(db) != "big_orders:view only_b:collection orders:collection system.views:collection" { // as ListCollections; ⌘P leaves system.* out
		t.Fatalf("%s: %q %q", b.Name(), names(db), db.Error)
	}
	// The databases come A to Z, as the database picker lists them; the open one stays open.
	if !slices.IsSortedFunc(all, func(x, y DatabaseCollections) int { return strings.Compare(x.Database, y.Database) }) {
		t.Fatalf("not A to Z: %+v", all)
	}
	if info := s.ActiveConnection(); info == nil || info.Database != a.Name() {
		t.Fatalf("the open database changed: %+v", info)
	}

	// Not connected: an error, not a list.
	if _, err := (&Service{}).ListAllCollections(ctx); err == nil {
		t.Fatal("no error when not connected")
	}
}
