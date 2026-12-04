CLANG ?= clang
PKG_CONFIG ?= pkg-config
OUT ?= .

all: $(OUT)/forge-stall-sampler $(OUT)/stall.bpf.o

$(OUT)/forge-stall-sampler: loader.c stall.h
	$(CC) $(CPPFLAGS) $(CFLAGS) -O2 -Wall -Wextra -Werror -o $@ loader.c \
		$$($(PKG_CONFIG) --cflags --libs libbpf) $(LDFLAGS)

# Pass BPF_CPPFLAGS for Linux UAPI headers on systems with a separate include
# directory (e.g. -I/usr/include/x86_64-linux-gnu on Debian).
$(OUT)/stall.bpf.o: stall.bpf.c stall.h
	$(CLANG) -target bpf -g -O2 -Wall -Werror $(BPF_CPPFLAGS) \
		$$($(PKG_CONFIG) --cflags libbpf) -c $< -o $@
