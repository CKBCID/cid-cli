.PHONY: build prepare test check clean

# A new project has no Cargo.lock yet. Pass CARGO_ARGS=--locked after it exists.
build prepare:
	@set -e; for file in contracts/*/Makefile; do \
		$(MAKE) -C "$${file%/Makefile}" $@ CARGO_ARGS="$(CARGO_ARGS)"; \
	done

test:
	cargo test $(CARGO_ARGS) -p {{POLICY_PACKAGE}}

check: test build

clean:
	cargo clean
	rm -rf build/release
