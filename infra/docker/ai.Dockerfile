# syntax=docker/dockerfile:1
# One image for both Python processes (ADR 0001):
#   ai-api:    default CMD (uvicorn)
#   ai-worker: command override `python -m cognify_ai.main_worker`
ARG PYTHON_IMAGE=python:3.12.16-slim-bookworm

FROM ${PYTHON_IMAGE} AS build
COPY --from=ghcr.io/astral-sh/uv:0.14.0 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /src
# Dependencies first (cached until the lockfile changes), then the project itself.
COPY apps/ai/pyproject.toml apps/ai/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --extra ml --no-install-project
COPY apps/ai/README.md ./
COPY apps/ai/src ./src
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --extra ml --no-editable

# Bake the models into the image, so the worker and ai-api need no internet at runtime
# and a cold start never waits on a download. Same value as EMBEDDING_MODEL in config.
ARG EMBEDDING_MODEL=BAAI/bge-small-en-v1.5
ENV HF_HOME=/models
# The cross-encoder that reranks search results (ai-api) is baked in the same way.
ARG RERANK_MODEL=cross-encoder/ms-marco-MiniLM-L-6-v2
RUN /app/.venv/bin/python -c "import sys; from sentence_transformers import SentenceTransformer, CrossEncoder; SentenceTransformer(sys.argv[1]); CrossEncoder(sys.argv[2])" "${EMBEDDING_MODEL}" "${RERANK_MODEL}"

FROM ${PYTHON_IMAGE} AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PATH=/app/.venv/bin:$PATH \
    HF_HOME=/models HF_HUB_OFFLINE=1
RUN groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --no-create-home --shell /usr/sbin/nologin app
WORKDIR /app
COPY --from=build --chown=app:app /app/.venv /app/.venv
COPY --from=build --chown=app:app /models /models
USER app
EXPOSE 8000
CMD ["uvicorn", "cognify_ai.main_api:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
