package mongodb

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// DocumentEdit is one document's changed fields.
type DocumentEdit struct {
	ID      string                 `json:"id"`      // its _id (Document.ID)
	Old     map[string]Shown       `json:"old"`     // each changed field as loaded, with its hash: the save stops if one isn't exactly that any more
	Changes map[string]FieldChange `json:"changes"` // field → its new value
}

// DocumentDelete is one document to delete, as it was loaded.
type DocumentDelete struct {
	ID   string           `json:"id"`
	Hash string           `json:"hash"` // its Document.Hash as loaded: nothing is deleted unless it is still exactly that
	Old  map[string]Shown `json:"old"`  // its fields as the grid showed them, to say which one changed
}

// maxWrites is how many documents one save or delete changes: a transaction
// is kept small, and nobody edits more than this by hand.
const maxWrites = 1000

// write is one document's update or delete, checked and ready.
type write struct {
	name   string // for messages: "_id 64f1…"
	filter bson.D // finds the document, only as it was loaded
	update bson.D // $set / $unset; nil for a delete
	id     any
}

// beforeWrite, when set (only by tests), runs after document i was checked
// and before it is written: a test changes it there, as someone else could.
var beforeWrite func(i int)

// SaveDocuments saves edited fields of documents of the target collection:
// each changed field gets its new value with $set (it keeps its type, see
// newValue) or goes with $unset. Nothing else of a document is written.
//
// A document is found by its _id and changed only while each changed
// field is still exactly what was loaded: the same BSON, type included
// (Shown.Hash). The update's filter holds the _id and those values, so a
// document that changes between the check and the write isn't matched.
// Each write must match exactly one document.
//
// On a replica set or sharded cluster, every document is checked and
// written in one transaction: all of them, or none. A single server
// (standalone) can't run transactions: there every document is checked
// first, then each is written with its own filter; if one of them changed
// in the moment between, the error names the ones already saved.
// It returns the saved documents as they are now.
func (s *Service) SaveDocuments(ctx context.Context, target Target, edits []DocumentEdit) ([]Document, error) {
	if len(edits) == 0 {
		return []Document{}, nil
	}
	if len(edits) > maxWrites {
		return nil, fmt.Errorf("Save at most %d documents at a time (you changed %d).", maxWrites, len(edits))
	}
	// Everything that can be told without the server first.
	ids := make([]any, len(edits))
	seen := map[string]bool{}
	for i, edit := range edits {
		id, err := parseID(edit.ID)
		if err != nil {
			return nil, err
		}
		name := "_id " + idText(id)
		if seen[normalID(edit.ID)] {
			return nil, fmt.Errorf("%s is in the save twice. Nothing was saved: reload and edit it again.", name)
		}
		seen[normalID(edit.ID)] = true
		if len(edit.Changes) == 0 {
			return nil, fmt.Errorf("%s: nothing to save.", name)
		}
		for field := range edit.Changes {
			if err := editableField(field); err != nil {
				return nil, fmt.Errorf("%s: %v Nothing was saved.", name, err)
			}
		}
		ids[i] = id
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	coll, txns, err := s.writeTarget(ctx, target, "saved")
	if err != nil {
		return nil, err
	}
	check := func(ctx context.Context, i int) (write, error) {
		return planEdit(ctx, coll, ids[i], edits[i])
	}
	if err := apply(ctx, coll, txns, len(edits), check, "saved"); err != nil {
		return nil, err
	}

	saved, err := findByIDs(ctx, coll, bson.A(ids))
	if err != nil {
		return nil, fmt.Errorf("Saved, but couldn’t read the documents back: %v. Reload to see them.", err)
	}
	out := make([]Document, 0, len(edits))
	for _, edit := range edits {
		if doc, ok := saved[normalID(edit.ID)]; ok {
			out = append(out, doc)
		}
	}
	return out, nil
}

// planEdit reads one document as it is now, checks each changed field is
// still exactly what was loaded, and makes its update.
func planEdit(ctx context.Context, coll *mongo.Collection, id any, edit DocumentEdit) (write, error) {
	w := write{name: "_id " + idText(id), id: id}
	current, err := coll.FindOne(ctx, bson.D{{Key: "_id", Value: id}}).Raw()
	if errors.Is(err, mongo.ErrNoDocuments) {
		return write{}, fmt.Errorf("The document with %s isn’t there any more: someone deleted it. Nothing was saved.", w.name)
	}
	if err != nil {
		return write{}, err
	}
	if !sameID(current.Lookup("_id"), id) {
		return write{}, fmt.Errorf("The document with %s isn’t the one you loaded (another _id matched it). Nothing was saved.", w.name)
	}

	set, unset := bson.D{}, bson.D{}
	checks := bson.A{}
	w.filter = bson.D{{Key: "_id", Value: id}}
	for _, field := range sortedKeys(edit.Changes) {
		change := edit.Changes[field]
		now, lookupErr := current.LookupErr(field)
		has := lookupErr == nil
		was, nowShown := edit.Old[field], shownAs(now, has)
		if !sameShown(was, nowShown) {
			return write{}, fmt.Errorf("%s: %s changed since you loaded it (it was %s, now %s). Nothing was saved: reload to see it.",
				w.name, field, shownText(was), shownText(nowShown))
		}
		if !sameExactly(was, nowShown) {
			if was.Hash == "" {
				return write{}, fmt.Errorf("%s: SpyDB can’t tell exactly what %s held when you loaded it. Nothing was saved: reload and edit it again.", w.name, field)
			}
			return write{}, fmt.Errorf("%s: %s changed since you loaded it: it shows the same, but its type or something inside it is different now. Nothing was saved: reload to see it.", w.name, field)
		}
		// The document is only changed while the field still holds exactly that.
		if has {
			checks = append(checks, sameValueExpr(field, now)...)
		} else {
			w.filter = append(w.filter, bson.E{Key: field, Value: bson.D{{Key: "$exists", Value: false}}})
		}
		if change.Remove {
			if has {
				unset = append(unset, bson.E{Key: field, Value: ""})
			}
			continue
		}
		v, err := newValue(change, now, has)
		if err != nil {
			return write{}, fmt.Errorf("%s, %s: %v", w.name, field, err)
		}
		set = append(set, bson.E{Key: field, Value: v})
	}
	if len(checks) > 0 {
		w.filter = append(w.filter, bson.E{Key: "$expr", Value: bson.D{{Key: "$and", Value: checks}}})
	}
	if len(set) > 0 {
		w.update = append(w.update, bson.E{Key: "$set", Value: set})
	}
	if len(unset) > 0 {
		w.update = append(w.update, bson.E{Key: "$unset", Value: unset})
	}
	if len(w.update) == 0 {
		// Only fields removed that the document hasn't got: a no-op, still held to its filter.
		w.update = bson.D{{Key: "$set", Value: bson.D{{Key: "_id", Value: id}}}}
	}
	return w, nil
}

// sameValueExpr is an $expr check that field holds exactly v: the same
// BSON type ($type), and equal. ($eq alone takes an int 5 for a long 5.)
func sameValueExpr(field string, v bson.RawValue) bson.A {
	path := "$" + field
	checks := bson.A{bson.D{{Key: "$eq", Value: bson.A{path, bson.D{{Key: "$literal", Value: v}}}}}}
	if alias, ok := typeAliases[v.Type]; ok {
		checks = append(checks, bson.D{{Key: "$eq", Value: bson.A{bson.D{{Key: "$type", Value: path}}, alias}}})
	}
	return checks
}

// typeAliases are BSON's types as $type names them.
var typeAliases = map[bson.Type]string{
	bson.TypeDouble:           "double",
	bson.TypeString:           "string",
	bson.TypeEmbeddedDocument: "object",
	bson.TypeArray:            "array",
	bson.TypeBinary:           "binData",
	bson.TypeObjectID:         "objectId",
	bson.TypeBoolean:          "bool",
	bson.TypeDateTime:         "date",
	bson.TypeNull:             "null",
	bson.TypeRegex:            "regex",
	bson.TypeJavaScript:       "javascript",
	bson.TypeInt32:            "int",
	bson.TypeTimestamp:        "timestamp",
	bson.TypeInt64:            "long",
	bson.TypeDecimal128:       "decimal",
	bson.TypeMinKey:           "minKey",
	bson.TypeMaxKey:           "maxKey",
}

// sameID says whether a document's _id is exactly id: the same type and
// bytes. A query for _id 5 also finds a long 5 or a double 5.0 (only one
// of them can be in a collection), so a found document is checked.
func sameID(got bson.RawValue, id any) bool {
	want, ok := id.(bson.RawValue)
	if !ok {
		return false
	}
	return got.Type == want.Type && string(got.Value) == string(want.Value)
}

// editableField refuses fields SpyDB can't change with $set: _id (a
// document's _id never changes), and names with a dot or starting with $,
// which $set would read as a path or an operator.
func editableField(field string) error {
	switch {
	case field == "_id":
		return errors.New("_id can’t be changed (MongoDB never changes a document’s _id).")
	case field == "":
		return errors.New("a field needs a name.")
	case strings.Contains(field, ".") || strings.HasPrefix(field, "$"):
		return fmt.Errorf("SpyDB can’t change “%s”: a name with a dot or starting with $ would be read as a path. Use the query editor.", field)
	case strings.ContainsRune(field, 0):
		return errors.New("a field name can’t hold a NUL character.")
	}
	return nil
}

// DeleteDocuments deletes documents of the target collection, each only
// while it is still exactly the document that was loaded: the same BSON,
// every field, type and order (Document.Hash). The delete's filter holds
// the _id and the whole document, and must match exactly one. All of them
// or none, as SaveDocuments; it returns how many were deleted.
func (s *Service) DeleteDocuments(ctx context.Context, target Target, deletes []DocumentDelete) (int, error) {
	if len(deletes) == 0 {
		return 0, nil
	}
	if len(deletes) > maxWrites {
		return 0, fmt.Errorf("Delete at most %d documents at a time (you picked %d).", maxWrites, len(deletes))
	}
	ids := make([]any, len(deletes))
	seen := map[string]bool{}
	for i, d := range deletes {
		id, err := parseID(d.ID)
		if err != nil {
			return 0, err
		}
		if seen[normalID(d.ID)] {
			return 0, fmt.Errorf("_id %s is picked twice. Nothing was deleted.", idText(id))
		}
		seen[normalID(d.ID)] = true
		if d.Hash == "" {
			return 0, fmt.Errorf("SpyDB can’t tell exactly what the document with _id %s held when you loaded it. Nothing was deleted: reload and pick it again.", idText(id))
		}
		ids[i] = id
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	coll, txns, err := s.writeTarget(ctx, target, "deleted")
	if err != nil {
		return 0, err
	}
	check := func(ctx context.Context, i int) (write, error) {
		return planDelete(ctx, coll, ids[i], deletes[i])
	}
	if err := apply(ctx, coll, txns, len(deletes), check, "deleted"); err != nil {
		return 0, err
	}
	return len(deletes), nil
}

// planDelete reads one document as it is now, checks it is exactly the one
// loaded, and makes its delete: by _id and the whole document.
func planDelete(ctx context.Context, coll *mongo.Collection, id any, d DocumentDelete) (write, error) {
	name := "_id " + idText(id)
	current, err := coll.FindOne(ctx, bson.D{{Key: "_id", Value: id}}).Raw()
	if errors.Is(err, mongo.ErrNoDocuments) {
		return write{}, fmt.Errorf("The document with %s isn’t there any more. Nothing was deleted.", name)
	}
	if err != nil {
		return write{}, err
	}
	if !sameID(current.Lookup("_id"), id) {
		return write{}, fmt.Errorf("The document with %s isn’t the one you loaded (another _id matched it). Nothing was deleted.", name)
	}
	if documentHash(current) != d.Hash {
		// Say which field, when one shows differently.
		for _, field := range sortedKeys(d.Old) {
			now, lookupErr := current.LookupErr(field)
			if nowShown := shownAs(now, lookupErr == nil); !sameShown(d.Old[field], nowShown) {
				return write{}, fmt.Errorf("%s: %s changed since you loaded it (it was %s, now %s). Nothing was deleted: reload to see it.",
					name, field, shownText(d.Old[field]), shownText(nowShown))
			}
		}
		if elements, err := current.Elements(); err == nil {
			for _, e := range elements {
				// _id isn't among the grid's fields (it can't be edited); it was matched exactly above.
				if _, known := d.Old[e.Key()]; !known && e.Key() != "_id" {
					return write{}, fmt.Errorf("%s: %s was added since you loaded it. Nothing was deleted: reload to see it.", name, e.Key())
				}
			}
		}
		return write{}, fmt.Errorf("The document with %s changed since you loaded it (a field was added, or a value’s type or something inside it changed). Nothing was deleted: reload to see it.", name)
	}
	// Only exactly the document checked, whole.
	filter := bson.D{{Key: "_id", Value: id}, {Key: "$expr", Value: bson.D{{Key: "$eq", Value: bson.A{"$$ROOT", bson.D{{Key: "$literal", Value: current}}}}}}}
	return write{name: name, filter: filter, id: id}, nil
}

// errChangedMeanwhile stops a write whose document changed after it was checked.
var errChangedMeanwhile = errors.New("changed meanwhile")

// apply checks and writes n documents. check(ctx, i) reads document i as
// it is now, refuses it unless it is exactly as loaded, and makes its
// write, whose filter holds it to that. done is "saved" or "deleted".
//
// With transactions (a replica set or sharded cluster) each document is
// checked and written inside one transaction: a change by someone else
// after the check makes the write conflict, and the transaction starts
// again from the check, which then refuses it. Nothing is written unless
// everything is. Without them (a single server) every document is checked
// before the first write, then each is written by its own filter; the
// error says which were written when one of them changed in between.
func apply(ctx context.Context, coll *mongo.Collection, txns bool, n int, check func(context.Context, int) (write, error), done string) error {
	if txns {
		session, err := coll.Database().Client().StartSession()
		if err != nil {
			return err
		}
		defer session.EndSession(context.Background())
		_, err = session.WithTransaction(ctx, func(ctx context.Context) (any, error) {
			for i := range n {
				w, err := check(ctx, i)
				if err != nil {
					return nil, err
				}
				if beforeWrite != nil {
					beforeWrite(i)
				}
				if err := writeOne(ctx, coll, w); err != nil {
					return nil, err
				}
			}
			return nil, nil
		})
		if errors.Is(err, errChangedMeanwhile) {
			return fmt.Errorf("The document with %s changed while it was being %s, so nothing was %s. Reload to see it.", strings.TrimPrefix(err.Error(), errChangedMeanwhile.Error()+": "), done, done)
		}
		return err
	}

	writes := make([]write, n)
	for i := range n {
		w, err := check(ctx, i)
		if err != nil {
			return err
		}
		writes[i] = w
	}
	for i, w := range writes {
		if beforeWrite != nil {
			beforeWrite(i)
		}
		if err := writeOne(ctx, coll, w); err != nil {
			reason := err.Error()
			if errors.Is(err, errChangedMeanwhile) {
				reason = "it changed a moment ago"
			}
			if i == 0 {
				return fmt.Errorf("The document with %s wasn’t %s: %s. Nothing was %s; reload to see it.", w.name, done, reason, done)
			}
			// A single server has no transactions to undo the ones before.
			return fmt.Errorf("%d of %d documents were %s (%s), then the one with %s wasn’t: %s. The rest (%s) weren’t %s either. This server isn’t a replica set, so it can’t undo the ones %s: reload to see them.",
				i, len(writes), done, names(writes[:i]), w.name, reason, names(writes[i+1:]), done, done)
		}
	}
	return nil
}

// writeOne runs one checked write; it must match exactly one document.
func writeOne(ctx context.Context, coll *mongo.Collection, w write) error {
	var matched int64
	if w.update == nil {
		res, err := coll.DeleteOne(ctx, w.filter)
		if err != nil {
			return err
		}
		matched = res.DeletedCount
	} else {
		res, err := coll.UpdateOne(ctx, w.filter, w.update)
		if err != nil {
			return err
		}
		matched = res.MatchedCount
	}
	if matched != 1 {
		return fmt.Errorf("%w: %s", errChangedMeanwhile, w.name)
	}
	return nil
}

// names lists writes' documents for a message, at most 20 of them.
func names(writes []write) string {
	if len(writes) == 0 {
		return "none"
	}
	var out []string
	for i, w := range writes {
		if i == 20 {
			out = append(out, fmt.Sprintf("and %d more", len(writes)-20))
			break
		}
		out = append(out, w.name)
	}
	return strings.Join(out, ", ")
}

// findByIDs reads documents by _id, keyed by their Document.ID.
func findByIDs(ctx context.Context, coll *mongo.Collection, ids bson.A) (map[string]Document, error) {
	cursor, err := coll.Find(ctx, bson.D{{Key: "_id", Value: bson.D{{Key: "$in", Value: ids}}}})
	if err != nil {
		return nil, err
	}
	defer cursor.Close(ctx)
	out := map[string]Document{}
	for cursor.Next(ctx) {
		doc, err := toDocument(cursor.Current)
		if err != nil {
			return nil, err
		}
		out[doc.ID] = doc
	}
	return out, cursor.Err()
}

// normalID is an ID as toDocument writes it, whatever spacing the screen sent.
func normalID(id string) string {
	v, err := parseID(id)
	if err != nil {
		return id
	}
	return extJSON(v, true)
}

// idText is an _id for messages: an ObjectId's hex, a string as it is.
func idText(id any) string {
	if v, ok := id.(bson.RawValue); ok {
		return shorten(toValue(v).Text, 40)
	}
	return fmt.Sprint(id)
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}
