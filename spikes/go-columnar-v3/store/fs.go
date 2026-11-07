package store

import (
	"io"
	"os"
	"path/filepath"
	"sort"
)

// File is the subset of *os.File the store uses. Everything durable goes through FS
// so tests can simulate power loss: kill -9 keeps the page cache and therefore cannot
// detect a missing fsync, only a simulated FS can.
type File interface {
	io.Writer
	io.ReaderAt
	Sync() error
	Close() error
	Size() (int64, error)
	Truncate(n int64) error
}

// FS abstracts the filesystem operations with crash-relevant semantics.
type FS interface {
	MkdirAll(path string) error
	Create(path string) (File, error)     // create or truncate, write-only cursor at 0
	OpenAppend(path string) (File, error) // existing file, writes go to the end
	Open(path string) (File, error)       // read-only
	ReadFile(path string) ([]byte, error)
	Rename(from, to string) error
	Remove(path string) error
	ReadDir(path string) ([]string, error) // sorted names; a missing dir is an empty list
	SyncDir(path string) error
}

type osFS struct{}

type osFile struct{ *os.File }

func (f osFile) Size() (int64, error) {
	st, err := f.File.Stat()
	if err != nil {
		return 0, err
	}
	return st.Size(), nil
}

func (osFS) MkdirAll(p string) error { return os.MkdirAll(p, 0o755) }
func (osFS) Create(p string) (File, error) {
	f, err := os.OpenFile(p, os.O_CREATE|os.O_TRUNC|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	return osFile{f}, nil
}
func (osFS) OpenAppend(p string) (File, error) {
	f, err := os.OpenFile(p, os.O_RDWR|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	return osFile{f}, nil
}
func (osFS) Open(p string) (File, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	return osFile{f}, nil
}
func (osFS) ReadFile(p string) ([]byte, error) { return os.ReadFile(p) }
func (osFS) Rename(a, b string) error          { return os.Rename(a, b) }
func (osFS) Remove(p string) error             { return os.Remove(p) }
func (osFS) ReadDir(p string) ([]string, error) {
	es, err := os.ReadDir(p)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out := make([]string, len(es))
	for i, e := range es {
		out[i] = e.Name()
	}
	sort.Strings(out)
	return out, nil
}
func (osFS) SyncDir(p string) error {
	d, err := os.Open(p)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// OSFS is the production filesystem.
var OSFS FS = osFS{}

// writeFileAtomic writes tmp, fsyncs it, renames it over path and fsyncs the directory.
func writeFileAtomic(fs FS, path string, data []byte, fp string) error {
	tmp := path + ".tmp"
	f, err := fs.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	failpoint(fp + "-before-rename")
	if err := fs.Rename(tmp, path); err != nil {
		return err
	}
	failpoint(fp + "-before-dirsync")
	return fs.SyncDir(filepath.Dir(path))
}

// Failpoint, when non-nil, is called at named points of multi-step operations.
// The crash worker kills itself from it. It is nil in production.
var Failpoint func(name string)

func failpoint(name string) {
	if Failpoint != nil {
		Failpoint(name)
	}
}
