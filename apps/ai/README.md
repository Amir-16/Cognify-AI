# cognify-ai (AI service)

One Python codebase, two processes:

- `ai-api`: internal FastAPI service (retrieval, generation, agents). Never exposed publicly.
- `ai-worker`: background worker (ingestion, evaluation), driven by Kafka.

See the root `README.md` for setup and `PROJECT_GUIDELINES.md` §3.3 for responsibilities.

```bash
uv sync                                   # install deps (Python 3.12 managed by uv)
uv run uvicorn cognify_ai.main_api:app --reload --port 8000
uv run python -m cognify_ai.main_worker
uv run pytest && uv run ruff check . && uv run mypy
```
