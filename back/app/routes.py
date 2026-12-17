"""Rutas /api/*. Delegan en app.analytics (las mismas funciones servirán como tools del chatbot)."""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Query, Request
from pydantic import BaseModel, Field
from fastapi.responses import JSONResponse

from . import analytics as A
from . import schemas as S
from .llm import chat as llm_chat

router = APIRouter(prefix="/api")
_ERR = {400: {"model": S.ErrorDetail, "description": "Parámetro inválido"}}


def ds() -> A.Dataset:
    return A.get_dataset()


@router.get("/health", response_model=S.Health)
def health():
    return {"status": "ok", "points": int(len(ds().df))}


@router.get("/summary", response_model=S.Summary)
def summary():
    return A.summary(ds())


@router.get("/series", response_model=S.Series, responses=_ERR)
def series(
    start: Optional[str] = Query(None, description="ISO 8601 o YYYY-MM-DD (default: inicio de los datos)"),
    end: Optional[str] = Query(None, description="ISO 8601 o YYYY-MM-DD (fecha sola = fin de ese día)"),
    resolution: Optional[str] = Query(None, description="10s|1m|5m|15m|1h; default automático (<= ~5000 puntos)"),
    baseline: bool = Query(False, description="incluir la baseline alineada a la misma rejilla"),
):
    return A.series(ds(), start, end, resolution, baseline)


@router.get("/daily", response_model=list[S.DailyRow])
def daily():
    return A.daily(ds())


@router.get("/heatmap", response_model=S.Heatmap, responses=_ERR)
def heatmap(metric: str = Query("mean", description="mean|max (también min|median)")):
    return A.heatmap(ds(), metric)


@router.get("/hourly-profile", response_model=list[S.HourlyRow], responses=_ERR)
def hourly_profile(weekday: Optional[str] = Query(None, description="lunes..domingo o 0-6 (0 = lunes)")):
    return A.hourly_profile(ds(), weekday)


@router.get("/incidents", response_model=list[S.Event], responses=_ERR)
def incidents(
    type: str = Query("incident", description="incident|scheduled|anomaly|all"),
    min_drop: Optional[float] = Query(None, description="drop_pct mínimo (0-100)"),
    start: Optional[str] = Query(None),
    end: Optional[str] = Query(None),
):
    return A.list_incidents(ds(), type, min_drop, start, end)


@router.get("/gaps", response_model=list[S.Gap], responses=_ERR)
def gaps(kind: Optional[str] = Query(None, description="nightly|missing|all")):
    return A.list_gaps(ds(), kind)


@router.get("/value-at", response_model=S.ValueAt, responses=_ERR)
def value_at(ts: str = Query(..., description="ISO 8601")):
    return A.value_at(ds(), ts)


@router.get("/stats", response_model=S.Stats, responses=_ERR)
def stats(start: Optional[str] = Query(None), end: Optional[str] = Query(None)):
    return A.stats_range(ds(), start, end)


@router.get("/compare", response_model=S.Compare, responses=_ERR)
def compare(
    a_start: str = Query(...), a_end: str = Query(...),
    b_start: str = Query(...), b_end: str = Query(...),
):
    return A.compare_periods(ds(), a_start, a_end, b_start, b_end)


class ChatMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[ChatMessage] = Field(..., min_length=1, max_length=40)


@router.post("/chat")
def chat(body: ChatRequest, request: Request):
    """Chatbot: LLM gratuito (Gemini → Groq → offline) con tools sobre la misma analítica."""
    ip = request.headers.get("x-forwarded-for", "").split(",")[0].strip() or (
        request.client.host if request.client else "?")
    if llm_chat.rate_limited(ip):
        return JSONResponse(status_code=429, content={
            "detail": "Demasiadas preguntas seguidas. Espera unos minutos (protegemos la cuota gratuita del LLM)."})
    return llm_chat.answer([m.model_dump() for m in body.messages])
