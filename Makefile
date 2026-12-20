# Test entry points. Integration tests live in tests/integration/ and need the
# test services (compose.test.yaml), which their targets start first: starting
# them again is quick, as `up --wait` and the migrations skip what is done.
# The e2e test is skipped unless DAPHNE_E2E=1 (see docs/README.md); test-e2e
# sets it and runs the test in its own process, away from the ingest test's
# fake bucket.

.PHONY: help services services-down test test-unit test-integration test-e2e test-one

help:
	@echo "make test                 unit and integration tests (starts the services)"
	@echo "make test-unit            unit tests only, no services started"
	@echo "make test-integration     integration tests only (starts the services)"
	@echo "make test-e2e             e2e test against real AWS and OpenAI (needs .env credentials)"
	@echo "make test-one FILE=path [NAME=pattern]   one file, or the tests in it matching NAME"
	@echo "make services             start, migrate and initialize the test services"
	@echo "make services-down        stop the test services, deleting their data"

services:
	bun run test:services

services-down:
	docker compose -f compose.test.yaml down

test: services
	bun test

test-unit:
	bun test --path-ignore-patterns='tests/integration/**' --path-ignore-patterns='tests/e2e/**'

test-integration: services
	bun test tests/integration

test-e2e: services
	DAPHNE_E2E=1 bun test tests/e2e

# Starts the services only for a file in tests/integration/.
test-one:
	@test -n "$(FILE)" || { echo "Usage: make test-one FILE=tests/... [NAME=pattern]"; exit 2; }
	$(if $(findstring tests/integration/,$(FILE)),bun run test:services)
	bun test "$(FILE)" $(if $(NAME),--test-name-pattern "$(NAME)")
