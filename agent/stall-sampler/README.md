# Kernel stall sampler

The sampler attaches to the BTF-enabled `sched_switch` tracepoint on Linux 6.18.
It records kernel stacks when a task switches out with the
`TASK_UNINTERRUPTIBLE` bit set, excluding `TASK_IDLE`. It counts sampled switch-outs by cgroup ID,
process ID and stack ID in five-second windows. The metrics agent classifies
the symbolized stacks as fsync, O_DIRECT, writeback, journal or other and
publishes the host totals and the 16 busiest cgroups. These counts measure
sampled switch-outs. The existing thread chart measures blocked threads.

Libbpf resolves CO-RE fields and attaches both programs at startup. A BPF map
iterator formats stack addresses with the kernel's symbol resolver. The loader
publishes symbol names and counts in an atomic snapshot at
`/run/forge/forge-stall-sampler/stacks.tsv`. Process IDs and kernel addresses
stay inside the sampler. The metrics agent accepts snapshots up to 12 seconds
old and uses the existing wchan path when a snapshot is unavailable, invalid or
has events without any usable symbols.

The sampler limits stack attempts to one per millisecond per CPU. Its BPF maps
hold at most 2,048 counter rows, 8,192 stacks of 32 frames each, and 65,536
temporary symbol lookups. Rate limiting, saturated maps and stack collisions can
reduce coverage. Rows with failed stack lookups contribute to `other` when the
window contains usable stacks. The service restarts every 15 minutes to reclaim
stack IDs. The agent caps input at 9 MiB and publishes only category counts and
cgroup names. Cgroup labels come from the kernel's leaf cgroup name.

## Build and service configuration

Build on NixOS with
`nix-build --no-out-link -E 'with import <nixpkgs> {}; callPackage ./agent/stall-sampler {}'`
from the repository root. On other distributions install Clang with its BPF
target, Linux UAPI headers, libbpf development files and pkg-config, then run
`make -C agent/stall-sampler`. Pass `BPF_CPPFLAGS` if the target needs an explicit
UAPI include directory.

The host needs cgroup v2, kernel BTF at `/sys/kernel/btf/vmlinux`, BPF tracing
and map iterator support, kernel stack unwinding and kernel symbols. Allow the
loader to run in the initial user namespace with exactly `CAP_BPF` and
`CAP_PERFMON`. The tracepoint uses a BPF link and the symbol iterator does
its own lookup. No sysctl changes are required. Keep unprivileged BPF disabled
(`kernel.unprivileged_bpf_disabled=2` or `1`) and retain the existing
`kernel.perf_event_paranoid` and `kernel.kptr_restrict` settings.
`kernel.perf_event_max_stack` must allow 32 frames (the Linux default is 127).
Kernel lockdown or an LSM policy can still deny tracing.

Example NixOS service with the sampler source vendored at
`./vendor/forge-stall-sampler`:

```nix
let
  sampler = pkgs.callPackage ./vendor/forge-stall-sampler { };
in {
  users.groups.forge-stall-sampler = { };
  users.users.forge-stall-sampler = {
    isSystemUser = true;
    group = "forge-stall-sampler";
  };
  systemd.tmpfiles.rules = [ "d /run/forge 0755 root root -" ];
  systemd.services.forge-stall-sampler = {
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      ExecStart = "${sampler}/bin/forge-stall-sampler ${sampler}/lib/forge-stall-sampler/stall.bpf.o /run/forge/forge-stall-sampler/stacks.tsv";
      User = "forge-stall-sampler";
      Group = "forge-stall-sampler";
      AmbientCapabilities = [ "CAP_BPF" "CAP_PERFMON" ];
      CapabilityBoundingSet = [ "CAP_BPF" "CAP_PERFMON" ];
      NoNewPrivileges = true;
      PrivateUsers = false;
      PrivateNetwork = true;
      ProtectSystem = "strict";
      ProtectHome = true;
      ProtectKernelTunables = true;
      ProtectKernelModules = true;
      RuntimeDirectory = "forge/forge-stall-sampler";
      RuntimeDirectoryMode = "0755";
      MemoryMax = "64M";
      RuntimeMaxSec = "15min";
      Restart = "always";
      RestartSec = "1s";
    };
  };
}
```

Mount the stable parent `/run/forge` read-only at the same path in the metrics
container so it sees new snapshots after atomic replacement and service
restarts. Keep the container's `cap_drop: [ALL]` and
`no-new-privileges` settings. The loader and container do not require
`CAP_SYS_ADMIN`. Use a static system user so systemd publishes the runtime
directory directly under the mounted parent.

## Local measurement

A four-vCPU KVM guest booted the workstation's Linux 6.18.48 kernel and ran
concurrent ext4 fsync and O_DIRECT writes in separate cgroups. The loader ran
with only the two capabilities above, with `kernel.perf_event_paranoid=2`,
`kernel.kptr_restrict=2` and unprivileged BPF disabled. It published distinct
`do_fsync` and `iomap_dio_rw` stacks under the corresponding cgroup names.
Across 15 seconds and about 60,000 scheduler switches, BPF program runtime
plus loader CPU time was about 148 ms, or 0.25% of the guest's CPU capacity.
This measures the loader and BPF programs under that workload.
