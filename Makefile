# Test and dev entry points. Integration tests live in tests/integration/ and
# need the test services (compose.test.yaml); the dev targets use the dev
# services (compose.yaml). Each target starts what it needs first: starting it
# again is quick, as `up --wait` and the migrations skip what is done.

.PHONY: help services services-down test test-unit test-integration test-one \
	dev-services dev-data chat

help:
	@echo "make test                 unit and integration tests (starts the services)"
	@echo "make test-unit            unit tests only, no services started"
	@echo "make test-integration     integration tests only (starts the services)"
	@echo "make test-one FILE=path [NAME=pattern]   one file, or the tests in it matching NAME"
	@echo "make services             start, migrate and initialize the test services"
	@echo "make services-down        stop the test services, deleting their data"
	@echo "make dev-services         start, migrate and initialize the dev services"
	@echo "make dev-data             upload the sample docs and ingest them (calls the embedding API)"
	@echo "make chat                 chat with the answer agent over every data source"
	@echo "make chat DATA_SOURCES=\"a b\"  the same, over only those"
	@echo "make chat CONVERSATION=uid  continue a conversation (quitting chat prints its uid)"

services:
	bun run test:services

services-down:
	docker compose -f compose.test.yaml down

test: services
	bun test

test-unit:
	bun test --path-ignore-patterns='tests/integration/**'

test-integration: services
	bun test tests/integration

# Starts the services only for a file in tests/integration/.
test-one:
	@test -n "$(FILE)" || { echo "Usage: make test-one FILE=tests/... [NAME=pattern]"; exit 2; }
	$(if $(findstring tests/integration/,$(FILE)),bun run test:services)
	bun test "$(FILE)" $(if $(NAME),--test-name-pattern "$(NAME)")

dev-services:
	docker compose up -d --wait
	bun run db:migrate
	bun run qdrant:init

# Run once, and again after dev/sample-docs/ changes: ingest only processes
# what changed, but that still calls the embedding API.
dev-data: dev-services
	bun run storage:seed
	bun run ingest

# Each run starts a new conversation, unless CONVERSATION names one. The values
# reach the shell through the environment ("$$DATA_SOURCES"), not pasted into
# the command line, so quotes or "$" in them can't break it.
chat:
	@$(MAKE) --no-print-directory dev-services
	@set -f; set --; for name in $$DATA_SOURCES; do set -- "$$@" --data-source "$$name"; done; \
	if [ -n "$$CONVERSATION" ]; then set -- "$$@" --conversation "$$CONVERSATION"; fi; \
	exec bun run --silent chat "$$@"
