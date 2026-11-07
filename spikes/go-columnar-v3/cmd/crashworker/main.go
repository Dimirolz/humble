// crashworker ingests and compacts as fast as it can until it is killed. It reports every
// acknowledged event on stdout (a pipe survives SIGKILL) and, with CRASH_POINT=name:n, kills itself
// the n-th time that failpoint is hit.
package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/Dimirolz/humble/spikes/go-columnar-v3/crashtest"
	"github.com/Dimirolz/humble/spikes/go-columnar-v3/store"
)

var outMu sync.Mutex

func say(line string) {
	outMu.Lock()
	defer outMu.Unlock()
	if _, err := os.Stdout.WriteString(line + "\n"); err != nil {
		os.Exit(3)
	}
}

func main() {
	dir := os.Args[1]
	base, _ := strconv.ParseUint(os.Args[2], 10, 64)

	// Failpoints: name:n dies at the n-th hit. Every failpoint hit is also reported, so the parent
	// knows which windows the loop really exercised.
	spec := os.Getenv("CRASH_POINT")
	var want string
	var at int64
	if spec != "" {
		i := strings.LastIndex(spec, ":")
		want = spec[:i]
		at, _ = strconv.ParseInt(spec[i+1:], 10, 64)
	}
	store.RebuildBufferBytes = 8 << 10 // every rebuild here spills
	var hits atomic.Int64
	store.Failpoint = func(name string) {
		if name == want && hits.Add(1) >= at {
			say("F " + name)
			syscall.Kill(syscall.Getpid(), syscall.SIGKILL)
			select {}
		}
	}
	s, err := store.Open(dir, store.Options{SegmentBytes: 48 << 10, AutoCompactRows: 0, CacheBytes: 8 << 20})
	if err != nil {
		fmt.Fprintln(os.Stderr, "open:", err)
		os.Exit(2)
	}
	say("O")
	var next atomic.Uint64
	next.Store(base)
	var wg sync.WaitGroup

	appendSome := func(site string, old bool, n int) {
		evs := make([]store.Event, n)
		var line strings.Builder
		fmt.Fprintf(&line, "A %s %d", site, map[bool]int{false: 0, true: 1}[old])
		for i := range evs {
			id := next.Add(1)
			evs[i] = crashtest.Event(id, site, old)
			fmt.Fprintf(&line, " %d", id)
		}
		if err := s.Append(evs); err != nil {
			fmt.Fprintln(os.Stderr, "append:", err)
			os.Exit(2)
		}
		say(line.String())
	}
	for w := 0; w < 3; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			site := []string{"a", "b", "a"}[w]
			for i := 0; ; i++ {
				appendSome(site, i%5 == 0, 1+i%60)
			}
		}(w)
	}
	// One goroutine serializes each lifecycle site with its deletes: the parent can then reason about
	// exactly which events each delete covers.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			appendSome("doomed", false, 40)
			appendSome("aged", true, 20)
			appendSome("aged", false, 20)
			switch i % 12 {
			case 5:
				say("I doomed 0")
				if err := s.DeleteSite("doomed"); err != nil {
					fmt.Fprintln(os.Stderr, "delete:", err)
					os.Exit(2)
				}
				say("D doomed 0")
			case 11:
				say("I aged 1")
				if err := s.DropBefore("aged", crashtest.FirstKeptDay); err != nil {
					fmt.Fprintln(os.Stderr, "drop:", err)
					os.Exit(2)
				}
				say("D aged 1")
			}
		}
	}()
	go func() {
		for i := 0; ; i++ {
			if i%13 == 7 {
				if err := s.GCLog(); err != nil {
					fmt.Fprintln(os.Stderr, "gc:", err)
					os.Exit(2)
				}
			} else if i%11 == 3 { // early enough that a 2 s run reaches it
				if err := s.Rebuild(); err != nil {
					fmt.Fprintln(os.Stderr, "rebuild:", err)
					os.Exit(2)
				}
			} else if err := s.Compact(); err != nil {
				fmt.Fprintln(os.Stderr, "compact:", err)
				os.Exit(2)
			}
			time.Sleep(3 * time.Millisecond)
		}
	}()
	wg.Wait()
}
