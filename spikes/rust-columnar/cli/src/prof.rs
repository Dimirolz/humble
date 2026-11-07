//! In-process sampling profiler (pprof-rs, SIGPROF at 1 kHz), for builds with `--features prof`.

use std::collections::HashMap;

pub struct Prof {
    path: String,
    guard: pprof::ProfilerGuard<'static>,
}

impl Prof {
    pub fn start(path: String) -> Prof {
        let guard = pprof::ProfilerGuardBuilder::default().frequency(1000).blocklist(&["libc", "libgcc", "pthread", "vdso"]).build().unwrap();
        Prof { path, guard }
    }
}

impl Drop for Prof {
    fn drop(&mut self) {
        let Ok(r) = self.guard.report().build() else { return };
        if let Ok(f) = std::fs::File::create(format!("{}.svg", self.path)) {
            let _ = r.flamegraph(f);
        }
        // Self time per function (leaf frame) and inclusive time (any frame).
        let mut own: HashMap<String, isize> = HashMap::new();
        let mut incl: HashMap<String, isize> = HashMap::new();
        let mut total = 0isize;
        for (frames, n) in &r.data {
            total += n;
            let mut seen = std::collections::HashSet::new();
            for (i, f) in frames.frames.iter().enumerate() {
                for s in f {
                    let name = s.name();
                    if i == 0 && seen.is_empty() {
                        *own.entry(name.clone()).or_default() += n;
                    }
                    if seen.insert(name.clone()) {
                        *incl.entry(name).or_default() += n;
                    }
                }
            }
        }
        let mut out = format!("{total} samples\n-- self --\n");
        let mut v: Vec<_> = own.into_iter().collect();
        v.sort_by(|a, b| b.1.cmp(&a.1));
        for (k, n) in v.iter().take(40) {
            out += &format!("{:5.1}% {k}\n", *n as f64 * 100.0 / total.max(1) as f64);
        }
        out += "-- inclusive --\n";
        let mut v: Vec<_> = incl.into_iter().collect();
        v.sort_by(|a, b| b.1.cmp(&a.1));
        for (k, n) in v.iter().take(60) {
            out += &format!("{:5.1}% {k}\n", *n as f64 * 100.0 / total.max(1) as f64);
        }
        let _ = std::fs::write(format!("{}.txt", self.path), out);
    }
}
