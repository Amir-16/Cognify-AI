# Cognify AI developer entry points. Run `make` or `make help` to list them.
SHELL := /bin/bash
.DEFAULT_GOAL := help

COMPOSE := docker compose
AI_DIR  := apps/ai
UV      := uv --directory $(AI_DIR)

.PHONY: help
help: ## List available targets
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

# ---------------------------------------------------------------- setup ----
.PHONY: env install
env: ## Create .env with generated local secrets (keeps an existing one)
	@./scripts/init-env.sh

install: ## Install Node (pnpm) and Python (uv) dependencies
	pnpm install --frozen-lockfile
	$(UV) sync --frozen

# ------------------------------------------------------- infrastructure ----
.PHONY: infra-up infra-down up down tools-up ps logs reset
infra-up: ## Start Postgres, Redis, Kafka and S3 storage, then create topics and bucket
	$(COMPOSE) up -d --wait postgres redis kafka storage
	$(COMPOSE) run --rm kafka-init
	$(COMPOSE) run --rm storage-init

infra-down: ## Stop infrastructure (data is kept)
	$(COMPOSE) stop postgres redis kafka storage

up: infra-up ## Build and start everything in containers, wait until healthy
	$(COMPOSE) --profile app up -d --build --wait

down: ## Stop and remove all containers (data volumes are kept)
	$(COMPOSE) --profile app --profile tools down

tools-up: ## Start Kafka UI on http://localhost:8080
	$(COMPOSE) --profile tools up -d kafka-ui

ps: ## Show container status
	$(COMPOSE) --profile app --profile tools ps

logs: ## Follow logs of all running containers
	$(COMPOSE) --profile app --profile tools logs -f --tail=100

reset: ## DELETE all local data volumes (asks first)
	@read -p "This deletes all local Postgres, Redis, Kafka and storage data. Continue? [y/N] " ans; \
	  [[ "$$ans" == "y" ]] && $(COMPOSE) --profile app --profile tools --profile init down -v || echo "Aborted."

# ---------------------------------------------------- run apps on host ----
.PHONY: dev-api dev-web dev-ai-api dev-ai-worker
dev-api: ## Run the NestJS API with hot reload (port 4000)
	pnpm --filter @cognify/api dev

dev-web: ## Run the Next.js web app with hot reload (port 3000)
	pnpm --filter @cognify/web dev

dev-ai-api: ## Run the FastAPI AI service with hot reload (port 8000)
	$(UV) run uvicorn cognify_ai.main_api:app --reload --port 8000 --no-access-log

dev-ai-worker: ## Run the AI worker
	$(UV) run python -m cognify_ai.main_worker

# ------------------------------------------------------------- quality ----
.PHONY: lint format typecheck test test-int test-int-ai eval build check
lint: ## Lint everything
	pnpm lint
	pnpm format:check
	$(UV) run ruff check .
	$(UV) run ruff format --check .

format: ## Auto-format everything
	pnpm format
	$(UV) run ruff check --fix .
	$(UV) run ruff format .

typecheck: ## Type-check TypeScript and Python
	pnpm typecheck
	$(UV) run mypy

test: ## Run all unit and integration tests
	pnpm test
	$(UV) run pytest

test-int: ## API integration tests: RLS, RBAC, auth (needs Docker)
	pnpm --filter @cognify/api test:int

test-int-ai: ## Python integration tests: pgvector search, tenant isolation, retrieval quality (needs Docker)
	@./scripts/with-test-db.sh $(UV) --directory apps/ai run pytest -m integration

eval: ## Retrieval evaluation: Hit@k / MRR / relevance threshold sweep (needs Docker)
	@./scripts/with-test-db.sh $(UV) --directory apps/ai run python -m tests.eval.runner --verbose

build: ## Build the TypeScript apps
	pnpm build

check: lint typecheck test build ## Full local quality gate: lint, typecheck, tests, build
