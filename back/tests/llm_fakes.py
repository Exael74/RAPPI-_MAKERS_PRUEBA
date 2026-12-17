"""Proveedor LLM simulado: httpx.MockTransport con respuestas guionadas por host.

Permite probar la cadena de respaldo, el bucle de tool calling y la caché sin red ni cuota.
"""
from __future__ import annotations

import json
from collections import defaultdict, deque

import httpx


def tool_call(name: str, args: dict | str, call_id: str = "c1", extra: dict | None = None) -> dict:
    tc = {"id": call_id, "type": "function",
          "function": {"name": name, "arguments": args if isinstance(args, str) else json.dumps(args)}}
    if extra:
        tc["extra_content"] = extra
    return {"role": "assistant", "content": None, "tool_calls": [tc]}


def text(content: str) -> dict:
    return {"role": "assistant", "content": content}


def ok(message: dict) -> httpx.Response:
    return httpx.Response(200, json={"choices": [{"index": 0, "message": message}]})


def err(status: int, body: str = "error") -> httpx.Response:
    return httpx.Response(status, text=body)


class FakeLLM:
    """Cola de respuestas por host ('generativelanguage.googleapis.com', 'api.groq.com', ...)."""

    def __init__(self):
        self.queues: dict[str, deque] = defaultdict(deque)
        self.requests: list[tuple[str, dict]] = []

    def script(self, host: str, *responses) -> "FakeLLM":
        self.queues[host].extend(responses)
        return self

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.requests.append((request.url.host, body))
        q = self.queues[request.url.host]
        if not q:
            raise AssertionError(f"llamada inesperada a {request.url.host}")
        r = q.popleft()
        if isinstance(r, Exception):
            raise r
        return r

    def client(self) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self.handler))

    def calls(self, host: str | None = None) -> list[dict]:
        return [b for h, b in self.requests if host is None or h == host]


GEMINI = "generativelanguage.googleapis.com"
GROQ = "api.groq.com"
