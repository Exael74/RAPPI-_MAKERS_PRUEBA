"""Chat sin red: tools deterministas + router offline (cadena LLM vacía)."""
import json

import pytest

from app import analytics as A
from app import config
from app.llm import chat, offline, tools


@pytest.fixture(autouse=True)
def no_llm(monkeypatch):
    monkeypatch.setattr(config, "LLM_CHAIN", "")  # fuerza modo offline: sin llamadas de red
    chat._cache.clear()


@pytest.fixture(scope="module")
def client():
    from fastapi.testclient import TestClient
    from app.main import app
    with TestClient(app) as c:
        yield c


@pytest.fixture(scope="module")
def ds():
    return A.get_dataset()


def test_tool_args_tolerant():
    assert tools.parse_args("get_stats", '{"":{}}') == {}
    assert tools.parse_args("get_stats", "no-json") == {}
    assert tools.parse_args("get_stats", '{"start":"2026-02-10","x":1}') == {"start": "2026-02-10"}


def test_tool_value_at_incident(ds):
    out = json.loads(tools.run_tool(ds, "get_value_at", {"ts": "2026-02-10T16:00"}, []))
    assert out["value"] < 3_000_000 and "inc-2026-02-10-1524" in out["active_events"]


def test_tool_focus_chart_action(ds):
    actions = []
    tools.run_tool(ds, "focus_chart", {"start": "2026-02-10T14:30", "end": "2026-02-10T17:30"}, actions)
    assert actions == [{"type": "focus_chart", "start": "2026-02-10T14:30:00-05:00", "end": "2026-02-10T17:30:00-05:00"}]


def test_tool_error_is_reported_not_raised(ds):
    out = json.loads(tools.run_tool(ds, "get_value_at", {"ts": "ayer"}, []))
    assert "error" in out


@pytest.mark.parametrize("q,expect", [
    ("¿Cuál fue el pico de tiendas visibles?", "6.198.472"),
    ("¿Cuál fue la peor caída?", "10 feb"),
    ("¿Qué pasó el 10 de febrero a las 3 pm?", "15:00"),
    ("¿A qué hora hay más tiendas visibles?", "La hora con más"),
    ("Compara el lunes con el viernes", "Comparativa"),
    ("¿Hay huecos en los datos?", "Cobertura"),
])
def test_offline_router(ds, q, expect):
    text, _ = offline.answer(ds, q)
    assert expect in text


def test_chat_endpoint_offline(client):
    r = client.post("/api/chat", json={"messages": [{"role": "user", "content": "¿Cuál fue la peor caída?"}]})
    assert r.status_code == 200
    j = r.json()
    assert j["provider"] == "offline" and j["actions"][0]["type"] == "focus_chart"


def test_chat_rate_limit(client, monkeypatch):
    monkeypatch.setattr(config, "CHAT_RATE_LIMIT", 1)
    chat._hits.clear()
    body = {"messages": [{"role": "user", "content": "pico"}]}
    assert client.post("/api/chat", json=body).status_code == 200
    assert client.post("/api/chat", json=body).status_code == 429
    chat._hits.clear()
