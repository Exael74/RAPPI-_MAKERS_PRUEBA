"""FastAPI app: dashboard de disponibilidad de tiendas (Rappi AI Interns)."""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from . import analytics, config
from .routes import router

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("app")


@asynccontextmanager
async def lifespan(_: FastAPI):
    ds = analytics.get_dataset()  # carga + análisis una sola vez al arrancar
    log.info("dataset listo: %d puntos, %d incidentes, %d cierres programados",
             len(ds.df), len(ds.incidents), len(ds.scheduled))
    yield


app = FastAPI(
    title="Rappi · Disponibilidad de tiendas API",
    version="1.0.0",
    description="Analítica sobre `synthetic_monitoring_visible_stores` (Feb 2026). "
                "Timestamps en ISO 8601 con offset -05:00 (America/Bogota).",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=config.CORS_ORIGINS,
    allow_origin_regex=None if config.CORS_ORIGINS else config.CORS_ORIGIN_REGEX,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


@app.exception_handler(ValueError)
async def value_error_handler(_: Request, exc: ValueError):
    return JSONResponse(status_code=400, content={"detail": str(exc)})


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_: Request, exc: RequestValidationError):
    msgs = []
    for e in exc.errors():
        loc = ".".join(str(x) for x in e.get("loc", []) if x not in ("query", "body"))
        msgs.append(f"{loc}: {e.get('msg')}" if loc else str(e.get("msg")))
    return JSONResponse(status_code=400, content={"detail": "; ".join(msgs) or "parámetros inválidos"})


@app.get("/", include_in_schema=False)
def root():
    return {"name": app.title, "docs": "/docs", "health": "/api/health"}


app.include_router(router)
