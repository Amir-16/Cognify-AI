from collections.abc import Iterator

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from cognify_ai.api.app import create_app
from cognify_ai.api.routers.health import get_health_checks
from cognify_ai.config import Settings
from tests.unit.test_readiness import FakeCheck


@pytest.fixture
def app(settings: Settings) -> FastAPI:
    return create_app(settings)


@pytest.fixture
def client(app: FastAPI) -> Iterator[TestClient]:
    with TestClient(app, raise_server_exceptions=False) as test_client:
        yield test_client


def test_live_returns_ok_and_echoes_request_id(client: TestClient) -> None:
    res = client.get("/health/live", headers={"X-Request-Id": "req-42"})

    assert res.status_code == 200
    assert res.json() == {"status": "ok"}
    assert res.headers["x-request-id"] == "req-42"


def test_unsafe_request_id_is_replaced(client: TestClient) -> None:
    res = client.get("/health/live", headers={"X-Request-Id": "bad id\nwith newline"})

    assert res.headers["x-request-id"] != "bad id\nwith newline"


def test_ready_returns_200_when_dependencies_are_up(app: FastAPI, client: TestClient) -> None:
    app.dependency_overrides[get_health_checks] = lambda: [FakeCheck("postgres")]

    res = client.get("/health/ready")

    assert res.status_code == 200
    body = res.json()
    assert body["checks"]["postgres"]["status"] == "up"
    assert "latencyMs" in body["checks"]["postgres"]  # camelCase on the wire


def test_ready_returns_503_without_error_details(app: FastAPI, client: TestClient) -> None:
    app.dependency_overrides[get_health_checks] = lambda: [FakeCheck("redis", fail=True)]

    res = client.get("/health/ready")

    assert res.status_code == 503
    assert res.json()["status"] == "error"
    assert "refused" not in res.text


def test_unknown_route_returns_problem_details(client: TestClient) -> None:
    res = client.get("/nope", headers={"X-Request-Id": "req-7"})

    assert res.status_code == 404
    assert res.headers["content-type"].startswith("application/problem+json")
    assert res.json() == {
        "type": "about:blank",
        "title": "Not Found",
        "status": 404,
        "code": "NOT_FOUND",
        "instance": "/nope",
        "detail": "Not Found",
        "traceId": "req-7",
    }


def test_unexpected_errors_are_hidden(app: FastAPI, client: TestClient) -> None:
    @app.get("/boom")
    async def boom() -> None:
        raise RuntimeError("postgres://user:password@db leaked?")

    res = client.get("/boom")

    assert res.status_code == 500
    assert res.json()["code"] == "INTERNAL_ERROR"
    assert "password" not in res.text
