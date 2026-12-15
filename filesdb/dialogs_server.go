//go:build server

package filesdb

import "errors"

var errNoDialogs = errors.New("The browser build has no file dialogs: type the file's full path instead.")

// ChooseFiles has no dialog in the browser build.
func (s *Service) ChooseFiles() ([]string, error) { return nil, errNoDialogs }

// ChooseNewDatabase has no dialog in the browser build.
func (s *Service) ChooseNewDatabase(title string) (string, error) { return "", errNoDialogs }
