package dynamo

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/anujkaushik1/SpyDB/findvalue"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// Find a value in every table, DynamoDB's way: never a Scan (AWS charges
// for every item a Scan reads, and a big table has millions). A table is
// searched only by its keys: a Query on the table's partition key, and one
// on each global secondary index's partition key, each when the key's type
// fits the value (any value is text; only a number is a number). A Query
// counts the items (Select COUNT), at most findvalue.CountCap of them. A
// value in a field that is no key's can't be found this way.

// KeyCount is one key a table was searched by, and how many items hold the value in it.
type KeyCount struct {
	Index  string `json:"index"`  // the index; "" for the table's own key
	Key    string `json:"key"`    // the partition key field, e.g. userId
	Type   string `json:"type"`   // its type: S text, N number
	Count  int    `json:"count"`  // items that hold the value, at most findvalue.CountCap
	Capped bool   `json:"capped"` // the count reached the cap: "1,000+"
}

// TableSearch is the result of one table's search.
type TableSearch struct {
	Table      string     `json:"table"`
	Found      []KeyCount `json:"found"`    // the keys that hold the value
	Searched   []KeyCount `json:"searched"` // every key searched, with its count
	Skipped    string     `json:"skipped"`  // why no key was searched; "" when one was
	TimedOut   string     `json:"timedOut"` // the key (index: field) whose Query took longer than the time limit
	Error      string     `json:"error"`
	DurationMs int        `json:"durationMs"`
}

// searchKey is a key to Query: the table's or a global index's partition key.
type searchKey struct {
	index, field, kind string
}

// searchKeys lists the keys a value can be found by: the table's partition
// key, then each index's, when its type fits the value (S always; N for a
// number; never B). An index whose partition key is the table's (a local
// index, or a global one on the same field) adds nothing: the table's own
// Query finds those items already.
func searchKeys(details TableDetails, value string) []searchKey {
	fits := func(kind string) bool {
		switch kind {
		case "S":
			return true
		case "N":
			shape := findvalue.ShapeOf(value)
			return (shape == findvalue.Integer || shape == findvalue.Decimal) && numberText.MatchString(value)
		}
		return false
	}
	var keys []searchKey
	if details.PartitionKey != "" && fits(details.KeyTypes[details.PartitionKey]) {
		keys = append(keys, searchKey{"", details.PartitionKey, details.KeyTypes[details.PartitionKey]})
	}
	for _, ix := range details.Indexes {
		if ix.PartitionKey == "" || ix.PartitionKey == details.PartitionKey || !fits(details.KeyTypes[ix.PartitionKey]) {
			continue
		}
		keys = append(keys, searchKey{ix.Name, ix.PartitionKey, details.KeyTypes[ix.PartitionKey]})
	}
	return keys
}

// keyLabel is how a result names a key: "userId", or "cityIndex: city".
func keyLabel(k searchKey) string {
	if k.index == "" {
		return k.field
	}
	return k.index + ": " + k.field
}

const maxValueLength = 1000

// searchTimeout is how long one Query may take (a test makes it shorter).
var searchTimeout = findvalue.DefaultTimeout

// SearchTableForValue searches one table for value by its keys (see the
// file's top). It only reads: DescribeTable (once per table) and Query.
// Wails cancels ctx when the frontend cancels the call (Stop), and the
// Query in flight stops with it.
func (s *Service) SearchTableForValue(ctx context.Context, value, table string) (TableSearch, error) {
	client, err := s.dynamoClient()
	if err != nil {
		return TableSearch{}, err
	}
	value = findvalue.Clean(value)
	switch {
	case value == "":
		return TableSearch{}, errors.New("Type a value to find.")
	case len(value) > maxValueLength:
		return TableSearch{}, fmt.Errorf("The value is too long: find at most %d characters.", maxValueLength)
	}
	started := time.Now()
	result := TableSearch{Table: table, Found: []KeyCount{}, Searched: []KeyCount{}}
	defer func() { result.DurationMs = int(time.Since(started).Milliseconds()) }()

	details, err := s.tableDetails(ctx, table)
	if err != nil {
		if ctx.Err() != nil {
			return TableSearch{}, ctx.Err()
		}
		result.Error = err.Error()
		return result, nil
	}
	keys := searchKeys(details, value)
	if len(keys) == 0 {
		result.Skipped = "no key of it holds this kind of value"
		return result, nil
	}
	for _, k := range keys {
		count, err := s.countByKey(ctx, client, table, k, value)
		if err != nil {
			if ctx.Err() != nil {
				return TableSearch{}, ctx.Err()
			}
			if errors.Is(err, context.DeadlineExceeded) {
				result.TimedOut = keyLabel(k)
			} else {
				result.Error = fmt.Sprintf("%s: %s", keyLabel(k), awsError(err).Error())
			}
			break
		}
		hit := KeyCount{Index: k.index, Key: k.field, Type: k.kind, Count: count, Capped: count >= findvalue.CountCap}
		result.Searched = append(result.Searched, hit)
		if count > 0 {
			result.Found = append(result.Found, hit)
		}
	}
	return result, nil
}

// countByKey counts the items whose key k is value, up to
// findvalue.CountCap: a Query that hands back only the count, page after
// page (AWS stops a page at 1 MB read), with a time limit.
func (s *Service) countByKey(ctx context.Context, client *dynamodb.Client, table string, k searchKey, value string) (int, error) {
	release, err := s.searchSlots.Take(ctx)
	if err != nil {
		return 0, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(ctx, searchTimeout)
	defer cancel()

	var v types.AttributeValue = &types.AttributeValueMemberS{Value: value}
	if k.kind == "N" {
		v = &types.AttributeValueMemberN{Value: value}
	}
	in := &dynamodb.QueryInput{
		TableName:                 aws.String(table),
		KeyConditionExpression:    aws.String("#k = :v"),
		ExpressionAttributeNames:  map[string]string{"#k": k.field},
		ExpressionAttributeValues: map[string]types.AttributeValue{":v": v},
		Select:                    types.SelectCount,
	}
	if k.index != "" {
		in.IndexName = aws.String(k.index)
	}
	count := 0
	for {
		in.Limit = aws.Int32(int32(findvalue.CountCap - count))
		out, err := client.Query(ctx, in)
		if err != nil {
			return 0, err
		}
		count += int(out.Count)
		if count >= findvalue.CountCap || len(out.LastEvaluatedKey) == 0 {
			return min(count, findvalue.CountCap), nil
		}
		in.ExclusiveStartKey = out.LastEvaluatedKey
	}
}
