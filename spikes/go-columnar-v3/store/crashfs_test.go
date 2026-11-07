package store

import (
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// crashFS is an in-memory filesystem with power-loss semantics:
//   - file data survives only if fsynced; a crash keeps the synced prefix plus a random part of the
//     unsynced bytes, possibly zeroed or scrambled (a torn or reordered write);
//   - directory entries (create, rename, remove) survive only after SyncDir of that directory, except
//     that a crash may also persist a random prefix of a directory's pending operations.
//
// kill -9 cannot test any of this: the page cache survives a process death.
type crashFS struct {
	mu      sync.Mutex
	dirs    map[string]*memDir
	opsLeft int // crash when it reaches 0; negative means never
	crashed bool
	eioLeft int // inject one I/O error when it reaches 0; negative means never
	r       *rand.Rand
	ops     int
}

type memInode struct {
	data    []byte // what readers see
	durable []byte // what survives a crash
}

type dirOp struct {
	kind string // "add", "del"
	name string
	ino  *memInode
}

type memDir struct {
	live    map[string]*memInode
	durable map[string]*memInode
	pending []dirOp
}

var errCrashed = errors.New("simulated power loss")
var errEIO = errors.New("simulated EIO")

func newCrashFS(seed uint64) *crashFS {
	return &crashFS{dirs: map[string]*memDir{}, opsLeft: -1, eioLeft: -1, r: rand.New(rand.NewPCG(seed, 11))}
}

// step accounts for one operation. Callers hold mu.
func (c *crashFS) step() error {
	if c.crashed {
		return errCrashed
	}
	c.ops++
	if c.opsLeft > 0 {
		c.opsLeft--
		if c.opsLeft == 0 {
			c.crashed = true
			return errCrashed
		}
	}
	if c.eioLeft > 0 {
		c.eioLeft--
		if c.eioLeft == 0 {
			return errEIO
		}
	}
	return nil
}

func (c *crashFS) dir(p string) *memDir {
	d := c.dirs[p]
	if d == nil {
		d = &memDir{live: map[string]*memInode{}, durable: map[string]*memInode{}}
		c.dirs[p] = d
	}
	return d
}

func (c *crashFS) MkdirAll(p string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.step(); err != nil {
		return err
	}
	c.dir(p)
	return nil
}

func (c *crashFS) lookup(p string) (*memInode, bool) {
	d := c.dirs[filepath.Dir(p)]
	if d == nil {
		return nil, false
	}
	i, ok := d.live[filepath.Base(p)]
	return i, ok
}

type memFile struct {
	c    *crashFS
	ino  *memInode
	ro   bool
	path string
}

func (c *crashFS) Create(p string) (File, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.step(); err != nil {
		return nil, err
	}
	d := c.dir(filepath.Dir(p))
	ino := &memInode{}
	name := filepath.Base(p)
	d.live[name] = ino
	d.pending = append(d.pending, dirOp{"add", name, ino})
	return &memFile{c: c, ino: ino, path: p}, nil
}

func (c *crashFS) OpenAppend(p string) (File, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.step(); err != nil {
		return nil, err
	}
	ino, ok := c.lookup(p)
	if !ok {
		return nil, fmt.Errorf("%s: %w", p, errNotExist)
	}
	return &memFile{c: c, ino: ino, path: p}, nil
}

var errNotExist = errors.New("no such file")

func (c *crashFS) Open(p string) (File, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.crashed {
		return nil, errCrashed
	}
	ino, ok := c.lookup(p)
	if !ok {
		return nil, fmt.Errorf("%s: %w", p, errNotExist)
	}
	return &memFile{c: c, ino: ino, ro: true, path: p}, nil
}

func (c *crashFS) ReadFile(p string) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.crashed {
		return nil, errCrashed
	}
	ino, ok := c.lookup(p)
	if !ok {
		return nil, fmt.Errorf("%s: %w", p, errNotExist)
	}
	return append([]byte(nil), ino.data...), nil
}

func (c *crashFS) Rename(from, to string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.step(); err != nil {
		return err
	}
	if filepath.Dir(from) != filepath.Dir(to) {
		return errors.New("cross-directory rename")
	}
	d := c.dir(filepath.Dir(from))
	ino, ok := d.live[filepath.Base(from)]
	if !ok {
		return fmt.Errorf("%s: %w", from, errNotExist)
	}
	delete(d.live, filepath.Base(from))
	d.live[filepath.Base(to)] = ino
	// one atomic pending step: "add new name, drop old name"
	d.pending = append(d.pending, dirOp{"rename:" + filepath.Base(from), filepath.Base(to), ino})
	return nil
}

func (c *crashFS) Remove(p string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.step(); err != nil {
		return err
	}
	d := c.dir(filepath.Dir(p))
	if _, ok := d.live[filepath.Base(p)]; !ok {
		return fmt.Errorf("%s: %w", p, errNotExist)
	}
	delete(d.live, filepath.Base(p))
	d.pending = append(d.pending, dirOp{"del", filepath.Base(p), nil})
	return nil
}

func (c *crashFS) ReadDir(p string) ([]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.crashed {
		return nil, errCrashed
	}
	d := c.dirs[p]
	if d == nil {
		// a directory exists if a subdirectory does
		return c.subdirs(p), nil
	}
	out := c.subdirs(p)
	for n := range d.live {
		out = append(out, n)
	}
	sort.Strings(out)
	return out, nil
}

func (c *crashFS) subdirs(p string) []string {
	var out []string
	pre := p + string(filepath.Separator)
	for k := range c.dirs {
		if rest, ok := strings.CutPrefix(k, pre); ok && !strings.Contains(rest, string(filepath.Separator)) {
			out = append(out, rest)
		}
	}
	return out
}

func applyOp(m map[string]*memInode, op dirOp) {
	switch {
	case op.kind == "add":
		m[op.name] = op.ino
	case op.kind == "del":
		delete(m, op.name)
	case strings.HasPrefix(op.kind, "rename:"):
		delete(m, strings.TrimPrefix(op.kind, "rename:"))
		m[op.name] = op.ino
	}
}

func (c *crashFS) SyncDir(p string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.step(); err != nil {
		return err
	}
	d := c.dir(p)
	for _, op := range d.pending {
		applyOp(d.durable, op)
	}
	d.pending = nil
	return nil
}

func (f *memFile) Write(b []byte) (int, error) {
	f.c.mu.Lock()
	defer f.c.mu.Unlock()
	if f.ro {
		return 0, errors.New("read-only file")
	}
	if err := f.c.step(); err != nil {
		return 0, err
	}
	f.ino.data = append(f.ino.data, b...)
	return len(b), nil
}

func (f *memFile) ReadAt(b []byte, off int64) (int, error) {
	f.c.mu.Lock()
	defer f.c.mu.Unlock()
	if off >= int64(len(f.ino.data)) {
		return 0, io.EOF
	}
	n := copy(b, f.ino.data[off:])
	if n < len(b) {
		return n, io.EOF
	}
	return n, nil
}

func (f *memFile) Sync() error {
	f.c.mu.Lock()
	defer f.c.mu.Unlock()
	if err := f.c.step(); err != nil {
		return err
	}
	f.ino.durable = append(f.ino.durable[:0], f.ino.data...)
	return nil
}

func (f *memFile) Close() error { return nil }

func (f *memFile) Size() (int64, error) {
	f.c.mu.Lock()
	defer f.c.mu.Unlock()
	return int64(len(f.ino.data)), nil
}

func (f *memFile) Truncate(n int64) error {
	f.c.mu.Lock()
	defer f.c.mu.Unlock()
	if err := f.c.step(); err != nil {
		return err
	}
	if n > int64(len(f.ino.data)) {
		return errors.New("truncate past the end")
	}
	f.ino.data = f.ino.data[:n:n]
	return nil
}

// reboot returns a new filesystem holding what a power loss now would leave on disk.
func (c *crashFS) reboot() *crashFS {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := newCrashFS(c.r.Uint64())
	inodes := map[*memInode]*memInode{}
	survive := func(i *memInode) *memInode {
		if x, ok := inodes[i]; ok {
			return x
		}
		data := append([]byte(nil), i.durable...)
		if extra := len(i.data) - len(i.durable); extra > 0 && hasPrefix(i.data, i.durable) {
			// The unsynced tail: some prefix made it, maybe mangled.
			k := c.r.IntN(extra + 1)
			if c.r.IntN(3) == 0 {
				k = extra // the size reached the disk, its data pages may not have
			}
			tail := append([]byte(nil), i.data[len(i.durable):len(i.durable)+k]...)
			switch c.r.IntN(4) {
			case 0: // an unwritten extent reads as zeros
				for j := c.r.IntN(len(tail) + 1); j < len(tail); j++ {
					tail[j] = 0
				}
			case 1: // a page in the middle did not reach the disk
				if len(tail) > 0 {
					j := c.r.IntN(len(tail))
					for e := min(j+4096, len(tail)); j < e; j++ {
						tail[j] = byte(c.r.IntN(256))
					}
				}
			}
			data = append(data, tail...)
		}
		x := &memInode{data: data, durable: append([]byte(nil), data...)}
		inodes[i] = x
		return x
	}
	for p, d := range c.dirs {
		m := make(map[string]*memInode, len(d.durable))
		for k, v := range d.durable {
			m[k] = v
		}
		k := c.r.IntN(len(d.pending) + 1)
		for _, op := range d.pending[:k] {
			applyOp(m, op)
		}
		nd := n.dir(p)
		for name, ino := range m {
			s := survive(ino)
			nd.live[name] = s
			nd.durable[name] = s
		}
	}
	return n
}

func hasPrefix(b, pre []byte) bool {
	return len(b) >= len(pre) && string(b[:len(pre)]) == string(pre)
}
