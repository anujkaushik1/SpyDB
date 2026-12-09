package mongodb

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// Target is where a grid's documents came from: the connection, the
// database and the collection. The screen keeps it with the documents and
// sends it back with their edits and deletes. So a save goes exactly to
// the collection the documents were read from, whatever database the
// sidebar (or another window) shows by then.
type Target struct {
	Conn       uint64 `json:"conn"` // the connection they were read over (ConnectionInfo.Conn)
	Database   string `json:"database"`
	Collection string `json:"collection"`
	// UUID is the collection's own id when they were read. A collection
	// dropped and made again under the same name is another collection,
	// even when its documents have the same _ids. "" when the server
	// didn't say (a view, a collection not made yet, or a user who may not
	// list collections).
	UUID string `json:"uuid"`
}

// readTarget is a collection to read documents from (database "" is the
// open one) and the Target its documents keep.
func (s *Service) readTarget(ctx context.Context, database, collection string) (*mongo.Collection, Target, error) {
	s.mu.Lock()
	client, info, gen := s.client, s.info, s.gen
	s.mu.Unlock()
	if client == nil || info == nil {
		return nil, Target{}, errors.New("Not connected to MongoDB: connect first.")
	}
	if collection == "" {
		return nil, Target{}, errors.New("Pick a collection.")
	}
	if database == "" {
		database = info.Database
	}
	if err := validDatabase(database); err != nil {
		return nil, Target{}, err
	}
	db := client.Database(database)
	uuid, err := collectionUUID(ctx, db, collection)
	if err != nil {
		return nil, Target{}, err
	}
	return db.Collection(collection), Target{Conn: gen, Database: database, Collection: collection, UUID: uuid}, nil
}

// writeTarget is the collection that a save or a delete changes: the one
// t names, and only while it is still the collection the documents were
// read from, over the same connection. It also says whether the server
// can run transactions.
func (s *Service) writeTarget(ctx context.Context, t Target, done string) (*mongo.Collection, bool, error) {
	s.mu.Lock()
	client, gen, txns := s.client, s.gen, s.txns
	s.mu.Unlock()
	if client == nil {
		return nil, false, fmt.Errorf("Not connected to MongoDB: connect first. Nothing was %s.", done)
	}
	if t.Conn != gen {
		return nil, false, fmt.Errorf("SpyDB connected again since these documents were read (maybe to another server), so they can’t be matched to what is there now. Nothing was %s: reload them, then make the change again.", done)
	}
	if t.Database == "" || t.Collection == "" {
		return nil, false, fmt.Errorf("SpyDB doesn’t know which collection these documents came from. Nothing was %s: reload them.", done)
	}
	if err := validDatabase(t.Database); err != nil {
		return nil, false, err
	}
	db := client.Database(t.Database)
	uuid, err := collectionUUID(ctx, db, t.Collection)
	if err != nil {
		return nil, false, err
	}
	if uuid != t.UUID {
		return nil, false, fmt.Errorf("%s.%s isn’t the collection these documents were read from any more: it was dropped, or made again. Nothing was %s: reload it.", t.Database, t.Collection, done)
	}
	return db.Collection(t.Collection), txns, nil
}

// collectionUUID is a collection's id (listCollections' info.uuid) as hex;
// "" for a view, for a collection that isn't there, or when this user may
// not list collections (then the drop-and-make-again check is skipped).
func collectionUUID(ctx context.Context, db *mongo.Database, name string) (string, error) {
	specs, err := db.ListCollectionSpecifications(ctx, bson.D{{Key: "name", Value: name}})
	if err != nil {
		var cmdErr mongo.CommandError
		if errors.As(err, &cmdErr) && (cmdErr.Code == 13 || cmdErr.HasErrorLabel("Unauthorized")) {
			return "", nil
		}
		return "", err
	}
	for _, spec := range specs {
		if spec.Name == name && spec.UUID != nil {
			return hex.EncodeToString(spec.UUID.Data), nil
		}
	}
	return "", nil
}
