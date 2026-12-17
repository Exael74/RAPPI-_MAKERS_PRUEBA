"""Cliente de proveedores LLM (formato OpenAI-compatible) con transporte simulado."""
import httpx
import pytest

from app import config
from app.llm import providers
from app.llm.providers import Provider, ProviderError

from llm_fakes import GEMINI, GROQ, FakeLLM, err, ok, text


@pytest.fixture(autouse=True)
def keys(monkeypatch):
    monkeypatch.setattr(config, "GEMINI_API_KEY", "g-key")
    monkeypatch.setattr(config, "GROQ_API_KEY", "q-key")
    monkeypatch.setattr(config, "OPENROUTER_API_KEY", "")
    monkeypatch.setattr(providers.time, "sleep", lambda s: None)  # sin esperas reales


def test_complete_ok_sends_auth_tools_and_model():
    fake = FakeLLM().script(GEMINI, ok(text("hola")))
    p = Provider("gemini", "gemini-flash-lite-latest")
    with fake.client() as c:
        msg = p.complete(c, [{"role": "user", "content": "hi"}], [{"type": "function"}])
    assert msg["content"] == "hola"
    body = fake.calls(GEMINI)[0]
    assert body["model"] == "gemini-flash-lite-latest" and body["tools"] == [{"type": "function"}]
    assert body["tool_choice"] == "auto" and body["max_tokens"] == config.LLM_MAX_OUTPUT_TOKENS


def test_auth_header_and_url():
    seen = {}

    def handler(req: httpx.Request):
        seen["auth"], seen["url"] = req.headers["authorization"], str(req.url)
        return ok(text("x"))

    with httpx.Client(transport=httpx.MockTransport(handler)) as c:
        Provider("groq", "qwen/qwen3.8-27b").complete(c, [], [])
    assert seen["auth"] == "Bearer q-key"
    assert seen["url"] == "https://api.groq.com/openai/v1/chat/completions"


def test_503_retries_once_then_succeeds():
    fake = FakeLLM().script(GEMINI, err(503), ok(text("ok")))
    with fake.client() as c:
        assert Provider("gemini", "m").complete(c, [], [])["content"] == "ok"
    assert len(fake.calls()) == 2


@pytest.mark.parametrize("status,reason", [(503, "saturado"), (429, "cuota"), (413, "grande"), (500, "error")])
def test_http_errors_raise_provider_error(status, reason):
    fake = FakeLLM().script(GEMINI, err(status), err(status))
    with fake.client() as c, pytest.raises(ProviderError) as exc:
        Provider("gemini", "m").complete(c, [], [])
    assert f"HTTP {status}" in exc.value.reason and reason in exc.value.reason
    assert len(fake.calls()) == (2 if status == 503 else 1)  # solo 503 reintenta


def test_network_error_raises_provider_error():
    fake = FakeLLM().script(GROQ, httpx.ConnectError("boom"))
    with fake.client() as c, pytest.raises(ProviderError, match="red/timeout"):
        Provider("groq", "m").complete(c, [], [])


@pytest.mark.parametrize("resp", [httpx.Response(200, json={"choices": []}), httpx.Response(200, text="no-json")])
def test_malformed_response_raises(resp):
    fake = FakeLLM().script(GEMINI, resp)
    with fake.client() as c, pytest.raises(ProviderError, match="sin choices"):
        Provider("gemini", "m").complete(c, [], [])


def test_chain_skips_missing_keys_and_malformed_items(monkeypatch):
    monkeypatch.setattr(config, "LLM_CHAIN", "gemini:a, malformado ,openrouter:b,groq:c,desconocido:d")
    assert [(p.name, p.model) for p in providers.chain()] == [("gemini", "a"), ("groq", "c")]


def test_label_and_error_message():
    assert Provider("groq", "openai/gpt-oss-120b").label == "Groq · gpt-oss-120b"
    e = ProviderError("gemini", "m", "HTTP 429 cuota/rate limit")
    assert str(e) == "gemini:m → HTTP 429 cuota/rate limit"
