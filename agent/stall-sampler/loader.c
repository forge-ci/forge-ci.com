// SPDX-License-Identifier: GPL-2.0-only
#define _GNU_SOURCE
#include <bpf/bpf.h>
#include <bpf/libbpf.h>
#include <ctype.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "stall.h"

#define SYMBOL_LEN 128

struct row {
	struct stall_key key;
	struct stall_value value;
};

static struct stall_key keys[MAX_ROWS];
static struct row rows[MAX_ROWS];
static __u64 stacks[STACK_ENTRIES][STACK_DEPTH];
static unsigned char seen[STACK_ENTRIES];
static __u64 addresses[MAX_ADDRESSES];
static char symbols[MAX_ADDRESSES][SYMBOL_LEN];
static volatile sig_atomic_t stopping;

static void stop(int signal_number)
{
	(void)signal_number;
	stopping = 1;
}

static int compare_address(const void *left, const void *right)
{
	__u64 a = *(const __u64 *)left, b = *(const __u64 *)right;
	return (a > b) - (a < b);
}

static int snapshot_rows(int fd, __u64 window)
{
	size_t nkeys = 0;
	int nrows = 0;
	struct stall_key next;
	struct stall_key *previous = NULL;

	/* The map is capped. Gather keys before deleting to avoid restarting
	 * iteration on a missing key while the tracepoint inserts new rows.
	 */
	while (nkeys < MAX_ROWS && bpf_map_get_next_key(fd, previous, &next) == 0) {
		keys[nkeys] = next;
		previous = &keys[nkeys++];
	}
	for (size_t i = 0; i < nkeys; i++) {
		struct stall_key *key = &keys[i];
		if (key->window > window)
			continue;
		if (key->window < window) {
			bpf_map_delete_elem(fd, key);
			continue;
		}
		struct row *row = &rows[nrows];
		if (bpf_map_lookup_and_delete_elem(fd, key, &row->value))
			return -1;
		row->key = *key;
		nrows++;
	}
	return nrows;
}

static size_t stack_addresses(int stack_fd, int nrows)
{
	size_t size = 0;
	memset(seen, 0, sizeof(seen));

	for (int i = 0; i < nrows; i++) {
		int stack = rows[i].key.stack;
		if (stack < 0 || stack >= STACK_ENTRIES || seen[stack])
			continue;
		seen[stack] = 1;
		memset(stacks[stack], 0, sizeof(stacks[stack]));
		if (bpf_map_lookup_elem(stack_fd, &stack, stacks[stack]))
			continue;
		for (size_t j = 0; j < STACK_DEPTH && stacks[stack][j]; j++)
			addresses[size++] = stacks[stack][j];
	}
	qsort(addresses, size, sizeof(*addresses), compare_address);
	size_t unique = 0;
	for (size_t i = 0; i < size; i++)
		if (unique == 0 || addresses[i] != addresses[unique - 1])
			addresses[unique++] = addresses[i];

	return unique;
}

static int symbolize(int map_fd, int link_fd, size_t size)
{
	if (size == 0)
		return 0;

	for (__u32 i = 0; i < size; i++) {
		symbols[i][0] = '\0';
		if (bpf_map_update_elem(map_fd, &addresses[i], &i, BPF_NOEXIST))
			return -1;
	}

	int fd = bpf_iter_create(link_fd);
	if (fd < 0)
		return -1;
	FILE *stream = fdopen(fd, "r");
	if (!stream) {
		close(fd);
		return -1;
	}

	char line[256], symbol[SYMBOL_LEN];
	unsigned int index;
	while (fgets(line, sizeof(line), stream)) {
		if (sscanf(line, "%u %127[A-Za-z0-9_.]", &index, symbol) == 2 &&
		    index < size && (isalpha((unsigned char)symbol[0]) || symbol[0] == '_'))
			strcpy(symbols[index], symbol);
	}
	int failed = ferror(stream);
	fclose(stream);

	for (size_t i = 0; i < size; i++)
		if (bpf_map_delete_elem(map_fd, &addresses[i]))
			return -1;
	return failed ? -1 : 0;
}

static void write_row(FILE *out, const struct row *row, size_t size)
{
	char name[NAME_LEN];
	for (size_t i = 0; i < sizeof(name); i++) {
		unsigned char ch = row->value.cgroup_name[i];
		name[i] = ch == '\0' ? '\0' : (ch > ' ' && ch <= '~' ? ch : '_');
		if (ch == '\0')
			break;
	}
	name[NAME_LEN - 1] = '\0';
	fprintf(out, "%llu\t%s\t%llu", row->key.cgroup, name, row->value.count);
	int stack = row->key.stack;
	if (stack >= 0 && stack < STACK_ENTRIES) {
		for (size_t i = 0; i < STACK_DEPTH && stacks[stack][i]; i++) {
			const __u64 *match = bsearch(&stacks[stack][i], addresses, size,
						    sizeof(*addresses), compare_address);
			if (match && symbols[match - addresses][0])
				fprintf(out, "\t%s", symbols[match - addresses]);
		}
	}
	fputc('\n', out);
}

static int publish(const char *path, int nrows, size_t size)
{
	char *temporary = NULL;
	if (asprintf(&temporary, "%s.XXXXXX", path) < 0)
		return -1;
	int fd = mkstemp(temporary);
	if (fd < 0) {
		free(temporary);
		return -1;
	}
	FILE *out = fdopen(fd, "w");
	int failed = 1;
	if (out) {
		fprintf(out, "forge-stalls-v1\t%lld\n", (long long)time(NULL));
		for (int i = 0; i < nrows; i++)
			write_row(out, &rows[i], size);
		failed = fflush(out) || fchmod(fd, 0644);
		if (fclose(out))
			failed = 1;
		if (!failed && rename(temporary, path))
			failed = 1;
	} else {
		close(fd);
	}
	if (failed)
		unlink(temporary);
	free(temporary);
	return failed ? -1 : 0;
}

static int sample(struct bpf_object *object, int link_fd, const char *path)
{
	int counts_fd = bpf_object__find_map_fd_by_name(object, "counts");
	int stack_fd = bpf_object__find_map_fd_by_name(object, "stacks");
	int map_fd = bpf_object__find_map_fd_by_name(object, "addresses");
	if (counts_fd < 0 || stack_fd < 0 || map_fd < 0)
		return -1;

	struct timespec now;
	if (clock_gettime(CLOCK_MONOTONIC, &now))
		return -1;
	__u64 window = (now.tv_sec * 1000000000ULL + now.tv_nsec) / WINDOW_NS;
	while (!stopping) {
		/* Let tracepoint invocations at the boundary finish before draining. */
		__u64 boundary = (++window * WINDOW_NS) + 100000000ULL;
		struct timespec deadline = {
			.tv_sec = boundary / 1000000000ULL,
			.tv_nsec = boundary % 1000000000ULL,
		};
		int error;
		do {
			error = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &deadline, NULL);
		} while (error == EINTR && !stopping);
		if (stopping)
			break;
		if (error) {
			errno = error;
			return -1;
		}
		if (clock_gettime(CLOCK_MONOTONIC, &now))
			return -1;
		window = (now.tv_sec * 1000000000ULL + now.tv_nsec) / WINDOW_NS;
		int nrows = snapshot_rows(counts_fd, window - 1);
		if (nrows < 0)
			return -1;
		size_t size = stack_addresses(stack_fd, nrows);
		if (symbolize(map_fd, link_fd, size) || publish(path, nrows, size))
			return -1;
	}
	return 0;
}

int main(int argc, char **argv)
{
	if (argc != 3) {
		fprintf(stderr, "Usage: %s BPF_OBJECT OUTPUT_FILE\n", argv[0]);
		return 2;
	}
	signal(SIGINT, stop);
	signal(SIGTERM, stop);
	struct bpf_object *object = bpf_object__open_file(argv[1], NULL);
	struct bpf_link *iterator = NULL, *switches = NULL;
	int result = 1;
	if (!object || bpf_object__load(object))
		goto done;

	int map_fd = bpf_object__find_map_fd_by_name(object, "addresses");
	if (map_fd < 0)
		goto done;
	union bpf_iter_link_info info = { .map.map_fd = map_fd };
	LIBBPF_OPTS(bpf_iter_attach_opts, options, .link_info = &info, .link_info_len = sizeof(info));
	struct bpf_program *program = bpf_object__find_program_by_name(object, "symbolize");
	if (!program || !(iterator = bpf_program__attach_iter(program, &options)))
		goto done;
	program = bpf_object__find_program_by_name(object, "sample_switch");
	if (!program || !(switches = bpf_program__attach_trace(program)))
		goto done;
	result = sample(object, bpf_link__fd(iterator), argv[2]) != 0;

done:
	if (result)
		fprintf(stderr, "forge stall sampler failed: %s\n", strerror(errno));
	bpf_link__destroy(switches);
	bpf_link__destroy(iterator);
	bpf_object__close(object);
	return result;
}
