// Package tableexport writes rows to a CSV or Excel file, for every database
// SpyDB exports from. Values arrive as text (nil for NULL); numbers and
// booleans are typed in Excel by their column's category.
package tableexport

import (
	"bufio"
	"encoding/csv"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"

	"github.com/xuri/excelize/v2"
)

// Excel's limits: rows per sheet and characters per cell.
const (
	excelMaxRows      = 1_048_576
	excelMaxCellChars = 32_767
)

// Writer writes rows to a file. Abort removes the partial file and returns
// err; Close finishes the file and returns how many rows it holds.
type Writer interface {
	Write(row []*string) error
	Close() (int, error)
	Abort(err error) error
}

// New starts a file at path in format ("csv" or "xlsx") with a header of
// names; categories (number, bool, …) say how Excel types each column.
func New(path, format string, names, categories []string) (Writer, error) {
	switch format {
	case "csv":
		return newCSVWriter(path, names)
	case "xlsx":
		return newExcelWriter(path, names, categories)
	}
	_, _, err := Format(format)
	return nil, err
}

// Format is a format's file extension and label, for the Save dialog.
func Format(format string) (ext, label string, err error) {
	switch format {
	case "csv":
		return ".csv", "CSV", nil
	case "xlsx":
		return ".xlsx", "Excel workbook", nil
	}
	return "", "", fmt.Errorf("Unknown export format %q.", format)
}

// csvWriter: a header row, then one line per row. NULL becomes an empty field.
type csvWriter struct {
	path string
	file *os.File
	buf  *bufio.Writer
	csv  *csv.Writer
	rows int
}

func newCSVWriter(path string, names []string) (*csvWriter, error) {
	file, err := os.Create(path)
	if err != nil {
		return nil, err
	}
	buf := bufio.NewWriter(file)
	w := &csvWriter{path: path, file: file, buf: buf, csv: csv.NewWriter(buf)}
	if err := w.csv.Write(names); err != nil {
		return nil, w.Abort(err)
	}
	return w, nil
}

func (w *csvWriter) Write(row []*string) error {
	record := make([]string, len(row))
	for i, v := range row {
		if v != nil {
			record[i] = *v
		}
	}
	w.rows++
	return w.csv.Write(record)
}

func (w *csvWriter) Close() (int, error) {
	w.csv.Flush()
	if err := w.csv.Error(); err != nil {
		return 0, w.Abort(err)
	}
	if err := w.buf.Flush(); err != nil {
		return 0, w.Abort(err)
	}
	if err := w.file.Close(); err != nil {
		os.Remove(w.path)
		return 0, err
	}
	return w.rows, nil
}

func (w *csvWriter) Abort(err error) error {
	w.file.Close()
	os.Remove(w.path)
	return err
}

// excelWriter streams rows into one sheet with a bold, frozen header row.
// Numbers and booleans are written as real numbers and booleans, so Excel can
// sum and sort them; everything else as text.
type excelWriter struct {
	path       string
	file       *excelize.File
	stream     *excelize.StreamWriter
	categories []string
	rows       int
}

func newExcelWriter(path string, names, categories []string) (*excelWriter, error) {
	file := excelize.NewFile()
	w := &excelWriter{path: path, file: file, categories: categories}
	stream, err := file.NewStreamWriter("Sheet1")
	if err != nil {
		return nil, w.Abort(err)
	}
	w.stream = stream
	bold, err := file.NewStyle(&excelize.Style{Font: &excelize.Font{Bold: true}})
	if err != nil {
		return nil, w.Abort(err)
	}
	if err := stream.SetPanes(&excelize.Panes{Freeze: true, YSplit: 1, TopLeftCell: "A2", ActivePane: "bottomLeft"}); err != nil {
		return nil, w.Abort(err)
	}
	if len(names) > 0 {
		if err := stream.SetColWidth(1, len(names), 18); err != nil {
			return nil, w.Abort(err)
		}
	}
	header := make([]any, len(names))
	for i, name := range names {
		header[i] = excelize.Cell{StyleID: bold, Value: name}
	}
	if err := stream.SetRow("A1", header); err != nil {
		return nil, w.Abort(err)
	}
	return w, nil
}

func (w *excelWriter) Write(row []*string) error {
	if w.rows+1 >= excelMaxRows {
		return fmt.Errorf("Excel sheets hold at most %d rows. Export as CSV instead.", excelMaxRows)
	}
	values := make([]any, len(row))
	for i, v := range row {
		if v == nil {
			continue // an empty cell
		}
		category := ""
		if i < len(w.categories) {
			category = w.categories[i]
		}
		values[i] = excelValue(*v, category)
	}
	w.rows++
	cell, err := excelize.CoordinatesToCellName(1, w.rows+1)
	if err != nil {
		return err
	}
	return w.stream.SetRow(cell, values)
}

func (w *excelWriter) Close() (int, error) {
	if err := w.stream.Flush(); err != nil {
		return 0, w.Abort(err)
	}
	if err := w.file.SaveAs(w.path); err != nil {
		return 0, w.Abort(err)
	}
	w.file.Close()
	return w.rows, nil
}

func (w *excelWriter) Abort(err error) error {
	w.file.Close()
	os.Remove(w.path)
	return err
}

// excelValue turns a text value into what Excel should store. Numbers become
// numbers only if a float holds them exactly (no more than 15 significant
// digits); longer ones, like big IDs, stay text so no digit is lost.
// Booleans are Postgres's t / f or ClickHouse's true / false.
func excelValue(v, category string) any {
	switch category {
	case "number":
		digits := strings.TrimLeft(strings.TrimPrefix(v, "-"), "0.")
		digits = strings.ReplaceAll(digits, ".", "")
		if f, err := strconv.ParseFloat(v, 64); err == nil && len(digits) <= 15 && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f
		}
	case "bool":
		switch v {
		case "t", "true":
			return true
		case "f", "false":
			return false
		}
	}
	if len(v) > excelMaxCellChars {
		return v[:excelMaxCellChars]
	}
	return v
}
