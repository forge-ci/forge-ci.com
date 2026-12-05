#!/bin/sh
# The frontend gate of the image build: the checks, one build, and the browser tests on it.
#
# After every phase it prints one `gate stats` line: wall time, what the machine's CPUs did,
# bytes written, and how long tasks stalled waiting for CPU, IO and memory (Linux pressure
# stall information). A gate that turns slow or flaky can then be read from the build log
# (#173).
set -eu

group=/sys/fs/cgroup

# Stall times of this container when its cgroup reports them, else of the whole machine.
pressure_dir=/proc/pressure
pressure_suffix=""
if [ -r "$group/cpu.pressure" ]; then
  pressure_dir="$group"
  pressure_suffix=".pressure"
fi

first_line() {
  if [ -r "$1" ]; then head -n 1 "$1"; else echo "unknown"; fi
}

# What the gate runs on. Playwright starts one worker for every two CPUs it can see, and a
# container may see many more CPUs than it can use.
echo "gate machine | usable CPUs: $(node scripts/usable-cpus.mjs)"
echo "gate machine | CPU quota $(first_line "$group/cpu.max")," \
  "$(awk '$1 == "MemTotal:" { printf "%.0f", $2 / 1e6 }' /proc/meminfo) GB memory," \
  "memory limit $(first_line "$group/memory.max")," \
  "load average $(cut -d " " -f 1-3 /proc/loadavg)," \
  "/ on $(df --output=fstype / | tail -n 1), /tmp on $(df --output=fstype /tmp | tail -n 1)"

# One line of counters; -1 where the kernel does not report one:
#   seconds; bytes passed to write calls and bytes sent to storage, by this shell and every
#   finished child; ticks the machine's CPUs spent in user code, in the kernel, idle, waiting
#   for IO and stolen by the hypervisor; microseconds stalled on CPU, on IO and on memory.
snapshot() {
  files="/proc/$$/io /proc/stat"
  for resource in cpu io memory; do
    file="$pressure_dir/$resource$pressure_suffix"
    if [ -r "$file" ]; then files="$files $file"; fi
  done
  # shellcheck disable=SC2086 # the list is split on purpose
  awk -v now="$(date +%s)" '
    BEGIN { stalled["cpu"] = -1; stalled["io"] = -1; stalled["memory"] = -1 }
    $1 == "wchar:" { calls = $2 }
    $1 == "write_bytes:" { stored = $2 }
    $1 == "cpu" { user = $2 + $3; kernel = $4 + $7 + $8; idle = $5; iowait = $6; steal = $9 }
    $1 == "some" {
      name = FILENAME
      sub(/.*\//, "", name)
      sub(/\.pressure$/, "", name)
      split($5, total, "=")
      stalled[name] = total[2]
    }
    END {
      printf "%d %d %d %d %d %d %d %d %d %d %d\n", now, calls, stored,
        user, kernel, idle, iowait, steal, stalled["cpu"], stalled["io"], stalled["memory"]
    }
  ' $files
}

ticks_per_second="$(getconf CLK_TCK)"
previous="$(snapshot)"

# Run a command and report what it cost.
phase() {
  label="$1"
  shift
  status=0
  "$@" || status=$?
  current="$(snapshot)"
  echo "$previous $current" | awk -v label="$label" -v source="$pressure_dir" -v hz="$ticks_per_second" '
    function stall(before, after) {
      return before < 0 || after < 0 ? "n/a" : sprintf("%.1f s", (after - before) / 1e6)
    }
    {
      wall = $12 - $1
      user = ($15 - $4) / hz
      kernel = ($16 - $5) / hz
      busy = wall > 0 ? (user + kernel) / wall : 0
      printf "gate stats | %s: %d s wall; machine CPUs: %.1f busy on average, %.0f s in user code, %.0f s in the kernel, %.1f s waiting for IO, %.1f s stolen; writes: %.1f MB to storage, %.1f MB through write calls; stalled: %s on CPU, %s on IO, %s on memory (%s)\n",
        label, wall, busy, user, kernel, ($18 - $7) / hz, ($19 - $8) / hz,
        ($14 - $3) / 1e6, ($13 - $2) / 1e6,
        stall($9, $20), stall($10, $21), stall($11, $22), source
    }'
  previous="$current"
  return "$status"
}

phase "checks" npm run check
phase "build" npm run build
phase "browser tests" env FORGE_VISUAL=1 FORGE_PREVIEW_DIR=dist npm run test:browser
