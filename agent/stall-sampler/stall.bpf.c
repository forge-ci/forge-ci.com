// SPDX-License-Identifier: GPL-2.0-only
#include <linux/bpf.h>
#include <stdbool.h>
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>

#include "stall.h"

#define TASK_UNINTERRUPTIBLE 0x0002
#define TASK_NOLOAD 0x0400

/* Only the CO-RE fields used by this program. No build-host BTF required. */
#pragma clang attribute push (__attribute__((preserve_access_index)), apply_to = record)
struct kernfs_node { const char *name; };
struct cgroup { struct kernfs_node *kn; };
struct css_set { struct cgroup *dfl_cgrp; };
struct task_struct { struct css_set *cgroups; };
struct seq_file;
struct bpf_iter_meta { struct seq_file *seq; };
struct bpf_iter__bpf_map_elem {
	struct bpf_iter_meta *meta;
	void *key;
	void *value;
};
#pragma clang attribute pop

struct {
	__uint(type, BPF_MAP_TYPE_STACK_TRACE);
	__uint(max_entries, STACK_ENTRIES);
	__type(key, __u32);
	__type(value, __u64[STACK_DEPTH]);
} stacks SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, MAX_ROWS);
	__type(key, struct stall_key);
	__type(value, struct stall_value);
} counts SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
	__uint(max_entries, 1);
	__type(key, __u32);
	__type(value, __u64);
} last_sample SEC(".maps");

/* Userspace supplies only addresses read from the stack map. Symbol lookup
 * stays in the kernel, so kallsyms visibility sysctls can stay hardened.
 */
struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, MAX_ADDRESSES);
	__type(key, __u64);
	__type(value, __u32);
} addresses SEC(".maps");

SEC("iter/bpf_map_elem")
int symbolize(struct bpf_iter__bpf_map_elem *ctx)
{
	const __u64 *address = ctx->key;
	const __u32 *index = ctx->value;

	if (address && index)
		BPF_SEQ_PRINTF(ctx->meta->seq, "%u %ps\n", *index, *address);
	return 0;
}

SEC("tp_btf/sched_switch")
int BPF_PROG(sample_switch, bool preempt, struct task_struct *prev,
	     struct task_struct *next, unsigned int prev_state)
{
	/* Count TASK_KILLABLE waits, but skip TASK_IDLE kernel threads. */
	if (preempt || (prev_state & (TASK_UNINTERRUPTIBLE | TASK_NOLOAD)) != TASK_UNINTERRUPTIBLE)
		return 0;

	__u32 zero = 0;
	__u64 now = bpf_ktime_get_ns();
	__u64 *last = bpf_map_lookup_elem(&last_sample, &zero);

	if (!last || now - *last < 1000000)
		return 0;
	*last = now;

	struct stall_key key = {
		.window = now / WINDOW_NS,
		.cgroup = bpf_get_current_cgroup_id(),
		.pid = bpf_get_current_pid_tgid() >> 32,
		.stack = bpf_get_stackid(ctx, &stacks, 0),
	};
	if (key.stack < 0)
		key.stack = -1;

	struct stall_value *value = bpf_map_lookup_elem(&counts, &key);
	if (value) {
		__sync_fetch_and_add(&value->count, 1);
		return 0;
	}

	struct stall_value initial = { .count = 1 };
	const char *name = BPF_CORE_READ(prev, cgroups, dfl_cgrp, kn, name);
	bpf_probe_read_kernel_str(initial.cgroup_name, sizeof(initial.cgroup_name), name);
	if (bpf_map_update_elem(&counts, &key, &initial, BPF_NOEXIST)) {
		value = bpf_map_lookup_elem(&counts, &key);
		if (value)
			__sync_fetch_and_add(&value->count, 1);
	}
	return 0;
}

char LICENSE[] SEC("license") = "GPL";
