"""Proveedores LLM gratuitos detrás de UNA interfaz: la API de chat compatible con OpenAI.

Gemini (Google AI Studio) y Groq exponen el mismo formato `/chat/completions` con tool calling,
así que un solo cliente HTTP sirve para ambos (y para OpenRouter). Cambiar de proveedor o de
modelo es configuración (LLM_CHAIN), no código.
"""
from __future__ import annotations

import logging
import time
from dataclasses import dataclass

import httpx

from .. import config

log = logging.getLogger("app.llm")

BASE_URLS = {
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai",
    "groq": "https://api.groq.com/openai/v1",
    "openrouter": "https://openrouter.ai/api/v1",
}
KEYS = {
    "gemini": lambda: config.GEMINI_API_KEY,
    "groq": lambda: config.GROQ_API_KEY,
    "openrouter": lambda: config.OPENROUTER_API_KEY,
}
LABELS = {"gemini": "Gemini", "groq": "Groq", "openrouter": "OpenRouter"}


class ProviderError(Exception):
    """Fallo recuperable: se pasa al siguiente proveedor de la cadena."""

    def __init__(self, provider: str, model: str, reason: str):
        super().__init__(f"{provider}:{model} → {reason}")
        self.provider, self.model, self.reason = provider, model, reason


@dataclass(frozen=True)
class Provider:
    name: str
    model: str

    @property
    def label(self) -> str:
        return f"{LABELS.get(self.name, self.name)} · {self.model.split('/')[-1]}"

    def available(self) -> bool:
        return self.name in BASE_URLS and bool(KEYS[self.name]())

    def complete(self, client: httpx.Client, messages: list[dict], tools: list[dict]) -> dict:
        """Una llamada a /chat/completions. Devuelve el `message` de la primera choice."""
        body = {"model": self.model, "messages": messages, "tools": tools, "tool_choice": "auto",
                "max_tokens": config.LLM_MAX_OUTPUT_TOKENS, "temperature": 0.2}
        for attempt in range(2):
            try:
                r = client.post(f"{BASE_URLS[self.name]}/chat/completions", json=body,
                                headers={"Authorization": f"Bearer {KEYS[self.name]()}"},
                                timeout=config.LLM_TIMEOUT_S)
            except httpx.HTTPError as exc:
                raise ProviderError(self.name, self.model, f"red/timeout ({type(exc).__name__})") from exc
            # 503 = "alta demanda" transitoria (frecuente en Gemini free): un reintento corto.
            if r.status_code == 503 and attempt == 0:
                time.sleep(1.5)
                continue
            break
        if r.status_code != 200:
            log.warning("%s:%s HTTP %s %s", self.name, self.model, r.status_code, r.text[:300])
            reason = {429: "cuota/rate limit", 413: "petición demasiado grande",
                      503: "saturado"}.get(r.status_code, "error")
            raise ProviderError(self.name, self.model, f"HTTP {r.status_code} {reason}")
        try:
            return r.json()["choices"][0]["message"]
        except (ValueError, KeyError, IndexError) as exc:
            raise ProviderError(self.name, self.model, "respuesta sin choices") from exc


def chain() -> list[Provider]:
    out = []
    for item in config.LLM_CHAIN.split(","):
        item = item.strip()
        if ":" not in item:
            continue
        name, model = item.split(":", 1)
        p = Provider(name.strip(), model.strip())
        if p.available():
            out.append(p)
    return out
