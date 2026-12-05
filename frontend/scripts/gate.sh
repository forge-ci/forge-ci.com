#!/bin/sh
# The frontend gate of the image build: the checks, one build, and the browser tests on it.
#
# After every phase it prints one `gate stats` line: wall time, CPU time used, bytes written,
# and how long tasks stalled waiting for CPU, IO and memory (Linux pressure stall
# information). A gate that turns slow or flaky can then be read from the build log (#173):
# CPU time far below wall time times CPUs means the builder is shared; an IO stall means the
# gate waits for a disk.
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

# What the gate runs on. Playwright starts one worker for every two CPUs it can see.
echo "gate machine | $(nproc) CPUs visible, CPU quota $(first_line "$group/cpu.max")," \
  "$(awk '$1 == "MemTotal:" { printf "%.0f", $2 / 1e6 }' /proc/meminfo) GB memory," \
  "memory limit $(first_line "$group/memory.max")," \
  "/ on $(df --output=fstype / | tail -n 1), /tmp on $(df --output=fstype /tmp | tail -n 1)"

# One line of counters; -1 where the kernel does not report one:
#   seconds, bytes passed to write calls, bytes sent to storage, CPU microseconds used,
#   microseconds stalled on CPU, on IO, on memory.
# The byte counts cover this shell and every finished child. The rest covers the container.
snapshot() {
  files="/proc/$$/io"
  for file in "$group/cpu.stat" \
    "$pressure_dir/cpu$pressure_suffix" "$pressure_dir/io$pressure_suffix" \
    "$pressure_dir/memory$pressure_suffix"; do
    if [ -r "$file" ]; then files="$files $file"; fi
  done
  # shellcheck disable=SC2086 # the list is split on purpose
  awk -v now="$(date +%s)" '
    BEGIN { used = -1; stalled["cpu"] = -1; stalled["io"] = -1; stalled["memory"] = -1 }
    $1 == "wchar:" { calls = $2 }
    $1 == "write_bytes:" { stored = $2 }
    $1 == "usage_usec" { used = $2 }
    $1 == "some" {
      name = FILENAME
      sub(/.*\//, "", name)
      sub(/\.pressure$/, "", name)
      split($5, total, "=")
      stalled[name] = total[2]
    }
    END {
      printf "%d %d %d %d %d %d %d\n", now, calls, stored, used, stalled["cpu"], stalled["io"], stalled["memory"]
    }
  ' $files
}

previous="$(snapshot)"

# Run a command and report what it cost.
phase() {
  label="$1"
  shift
  status=0
  "$@" || status=$?
  current="$(snapshot)"
  echo "$previous $current" | awk -v label="$label" -v source="$pressure_dir" '
    function seconds(before, after) {
      return before < 0 || after < 0 ? "n/a" : sprintf("%.1f s", (after - before) / 1e6)
    }
    {
      printf "gate stats | %s: %d s wall, %s CPU, %.1f MB to storage, %.1f MB through write calls, stalled %s on CPU, %s on IO, %s on memory (%s)\n",
        label, $8 - $1, seconds($4, $11), ($10 - $3) / 1e6, ($9 - $2) / 1e6,
        seconds($5, $12), seconds($6, $13), seconds($7, $14), source
    }'
  previous="$current"
  return "$status"
}

phase "checks" npm run check
phase "build" npm run build
phase "browser tests" env FORGE_VISUAL=1 FORGE_PREVIEW_DIR=dist npm run test:browser
