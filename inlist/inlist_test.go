package inlist

import (
	"reflect"
	"testing"
)

func TestSplit(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{"", nil},
		{"  ", nil},
		{",", nil},
		{" , ,", nil},
		{"1", []string{"1"}},
		{"1,2,3", []string{"1", "2", "3"}},
		{" 1 , 2 ,3 ", []string{"1", "2", "3"}},
		{"1,,2,", []string{"1", "2"}},
		{"a b, c", []string{"a b", "c"}},
		{"1\n2\n3", []string{"1\n2\n3"}}, // lines are not separators: the app turns a pasted column into commas
		{"O'Brien, D'Arcy", []string{"O'Brien", "D'Arcy"}},
		{`"Smith, John", Doe`, []string{"Smith, John", "Doe"}},
		{`'Smith, John', Doe`, []string{"Smith, John", "Doe"}},
		{`" padded ", x`, []string{" padded ", "x"}},
		{`"say ""hi""", 'it''s'`, []string{`say "hi"`, "it's"}},
		{`"", a`, []string{"", "a"}},
		{`''`, []string{""}},
		{`"open, never closed`, []string{"open, never closed"}},
		{`"a" junk, b`, []string{"a", "b"}},
		{`"a"b`, []string{"a"}},
		{`a"b, c`, []string{`a"b`, "c"}},
		{"x,\t y\t,z", []string{"x", "y", "z"}},
		{"é, 日本, 😀", []string{"é", "日本", "😀"}},
		{`"a,b",'c,d',e`, []string{"a,b", "c,d", "e"}},
	}
	for _, c := range cases {
		if got := Split(c.in); !reflect.DeepEqual(got, c.want) {
			t.Errorf("Split(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
