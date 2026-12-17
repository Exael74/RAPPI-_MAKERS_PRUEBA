"""Configuración del backend (vía variables de entorno)."""
from __future__ import annotations

import os
from pathlib import Path

BACK_DIR = Path(__file__).resolve().parent.parent


def _load_dotenv(path: Path) -> None:
    """Carga KEY=VALUE de back/.env sin dependencias extra (no pisa variables ya definidas)."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


_load_dotenv(BACK_DIR / ".env")

# Carpeta con los CSV AVAILABILITY-data*.csv. Default: <repo>/data/raw (o la carpeta padre de back/).
_DEFAULT_DATA = BACK_DIR.parent / "data" / "raw"
DATA_DIR = Path(os.environ.get("DATA_DIR", str(_DEFAULT_DATA if _DEFAULT_DATA.is_dir() else BACK_DIR.parent))).resolve()

# Carpeta de salida (caché del ETL + JSON estáticos exportados).
PROCESSED_DIR = Path(os.environ.get("PROCESSED_DIR", str(BACK_DIR / "data" / "processed"))).resolve()

# Usar/escribir caché del DataFrame limpio (pickle) para arranque rápido.
USE_CACHE = os.environ.get("ETL_CACHE", "1") not in ("0", "false", "False")

# CORS: lista separada por comas. Si no se define, se permite cualquier localhost / 127.0.0.1 (dev).
CORS_ORIGINS = [o.strip() for o in os.environ.get("CORS_ORIGINS", "").split(",") if o.strip()]
CORS_ORIGIN_REGEX = os.environ.get(
    "CORS_ORIGIN_REGEX", r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$"
)

TIMEZONE = "America/Bogota"
UTC_OFFSET = "-05:00"
INTERVAL_SECONDS = 10
METRIC_NAME = "synthetic_monitoring_visible_stores"
METRIC_LABEL = "Tiendas visibles"
METRIC_DESCRIPTION = (
    "Número de tiendas visibles en la app según monitoreo sintético (métrica agregada, "
    "muestreada cada 10 s; no hay identificadores de tienda)."
)

# ------------------------------------------------------------------ LLM (solo free tiers)
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "")
GROQ_API_KEY = os.environ.get("GROQ_API_KEY", "")
OPENROUTER_API_KEY = os.environ.get("OPENROUTER_API_KEY", "")

# Cadena de proveedores en orden de preferencia: "proveedor:modelo,proveedor:modelo,...".
# Si uno falla (429 por cuota, 5xx, timeout, tool-call inválido) se pasa al siguiente;
# si fallan todos, responde el router offline determinista.
LLM_CHAIN = os.environ.get(
    "LLM_CHAIN",
    "gemini:gemini-flash-lite-latest,"
    "gemini:gemini-flash-latest,"
    "groq:qwen/qwen3.8-27b,"
    "groq:openai/gpt-oss-120b",
)
LLM_TIMEOUT_S = float(os.environ.get("LLM_TIMEOUT_S", "25"))
LLM_MAX_TOOL_ROUNDS = int(os.environ.get("LLM_MAX_TOOL_ROUNDS", "4"))
LLM_MAX_OUTPUT_TOKENS = int(os.environ.get("LLM_MAX_OUTPUT_TOKENS", "700"))

# Rate limit del endpoint /api/chat por IP (protege la cuota gratuita diaria).
CHAT_RATE_LIMIT = int(os.environ.get("CHAT_RATE_LIMIT", "12"))
CHAT_RATE_WINDOW_S = int(os.environ.get("CHAT_RATE_WINDOW_S", "600"))
