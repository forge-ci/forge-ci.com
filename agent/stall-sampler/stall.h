/* SPDX-License-Identifier: GPL-2.0-only */
#define WINDOW_NS 5000000000ULL
#define MAX_ROWS 2048
#define STACK_DEPTH 32
#define STACK_ENTRIES 8192
#define NAME_LEN 128
#define MAX_ADDRESSES (MAX_ROWS * STACK_DEPTH)

struct stall_key {
	__u64 window;
	__u64 cgroup;
	__u32 pid;
	__s32 stack;
};

struct stall_value {
	__u64 count;
	char cgroup_name[NAME_LEN];
};
