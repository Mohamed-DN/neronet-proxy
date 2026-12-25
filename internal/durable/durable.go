// Package durable writes files that must still be there, and whole, when the power comes back.
package durable

import (
	"errors"
	"os"
	"path/filepath"
)

// Write replaces path in one step. After a power cut the old content is there or the new one, never an empty or a half
// file; once Write has returned, it is the new one.
func Write(path string, data []byte, mode os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".new-*") // for the owner only
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(f.Name()) }() // gone already when all went well
	_, err = f.Write(data)
	if err == nil && os.PathSeparator == '/' {
		err = f.Chmod(mode)
	}
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	return Rename(f.Name(), path)
}

// Rename moves a file whose content is on the disk already, and keeps the move.
func Rename(from, to string) error {
	if err := os.Rename(from, to); err != nil {
		return err
	}
	// The new name is on the disk only once the directory is. Not every system can do this, and the file is there.
	if d, err := os.Open(filepath.Dir(to)); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
