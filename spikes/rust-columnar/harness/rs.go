// Package harness drives the Rust store (rstore serve, JSON lines) next to the Go store and the
// DuckDB oracle: the three-way differential, the crash loop with a Rust writer, cross-language opens.
package harness

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

// RustBin is the rstore binary: $RSTORE, else target/release/rstore next to this module.
func RustBin() string {
	if b := os.Getenv("RSTORE"); b != "" {
		return b
	}
	_, f, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(f), "..", "target", "release", "rstore")
}

// Rust is one rstore serve process.
type Rust struct {
	cmd *exec.Cmd
	in  io.WriteCloser
	out *bufio.Reader
}

func StartRust(env ...string) (*Rust, error) {
	c := exec.Command(RustBin(), "serve")
	c.Env = append(os.Environ(), env...)
	c.Stderr = os.Stderr
	in, err := c.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := c.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := c.Start(); err != nil {
		return nil, err
	}
	return &Rust{cmd: c, in: in, out: bufio.NewReaderSize(out, 1<<20)}, nil
}

// RustError is an error reported by the Rust store.
type RustError struct{ Msg, Kind string }

func (e *RustError) Error() string { return fmt.Sprintf("rust (%s): %s", e.Kind, e.Msg) }

// Call sends one request and decodes the response into out (may be nil).
func (r *Rust) Call(req map[string]any, out any) error {
	b, err := json.Marshal(req)
	if err != nil {
		return err
	}
	if _, err := r.in.Write(append(b, '\n')); err != nil {
		return err
	}
	line, err := r.out.ReadBytes('\n')
	if err != nil {
		return fmt.Errorf("rust: %v", err)
	}
	var head struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Kind  string `json:"kind"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		return fmt.Errorf("rust: bad response %q: %v", line, err)
	}
	if !head.OK {
		return &RustError{head.Error, head.Kind}
	}
	if out != nil {
		return json.Unmarshal(line, out)
	}
	return nil
}

func (r *Rust) Close() {
	r.in.Close()
	r.cmd.Wait()
}
