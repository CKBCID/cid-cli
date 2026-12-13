# Prefer CURDIR (set by `make -C`) so paths with spaces stay intact.
# Do not derive the contract dir via $(dir $(abspath ...)) — GNU Make's
# `dir` splits on whitespace and breaks `cid process new --dir "./with spaces"`.
CONTRACT_DIR := $(CURDIR)
TOP := $(CONTRACT_DIR)/../..
CUSTOM_RUSTFLAGS := -C debug-assertions=yes
FULL_RUSTFLAGS := -C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic $(CUSTOM_RUSTFLAGS)
CARGO_ARGS :=
MODE := release
# Quote the helper path so spaces in CONTRACT_DIR survive $(shell ...).
CLANG := $(shell "$(CONTRACT_DIR)/scripts/find_clang")
BUILD_DIR := build/release
BINARIES := {{CONTRACT_CRATE}}
CARGO_TARGET_DIR ?= $(TOP)/target

export CARGO_TARGET_DIR

ifeq (release,$(MODE))
	MODE_ARGS := --release
endif

default: build

build:
	# ckb-std's build script honors CLANG (not only TARGET_CC). Pass both so a
	# versioned-only install (clang-16..clang-18 from find_clang) still works.
	RUSTFLAGS="$(FULL_RUSTFLAGS)" TARGET_CC="$(CLANG)" CLANG="$(CLANG)" \
		cargo build --target=riscv64imac-unknown-none-elf $(MODE_ARGS) $(CARGO_ARGS) -p {{CONTRACT_CRATE}}
	@set -eu; \
	if [ "x$(BUILD_DIR)" != "x" ]; then \
		mkdir -p "$(TOP)/$(BUILD_DIR)"; \
		for binary in $(BINARIES); do \
			echo "Copying binary $$binary to build directory"; \
			cp "$(CARGO_TARGET_DIR)/riscv64imac-unknown-none-elf/$(MODE)/$$binary" "$(TOP)/$(BUILD_DIR)/"; \
		done \
	fi

prepare:
	rustup target add riscv64imac-unknown-none-elf

.PHONY: build prepare
