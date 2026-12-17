"""Entrada para AWS Lambda: adapta la app ASGI de FastAPI a eventos de Lambda (Function URL)."""
from mangum import Mangum

from .main import app

handler = Mangum(app, lifespan="auto")
