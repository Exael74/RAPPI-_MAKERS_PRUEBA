# Disponibilidad de tiendas · Dashboard + Chatbot

Prueba técnica **Rappi · AI Interns**. Una aplicación web que convierte el histórico de disponibilidad de tiendas en:

1. **Dashboard**: KPIs, serie de tiempo con línea esperada, incidentes y huecos, mapa de calor día × hora, comparativa por día y filtros.
2. **Chatbot semántico**: responde preguntas en lenguaje natural sobre los mismos datos, usando un LLM gratuito con *tool calling*, y puede hacer zoom en el gráfico.

## Arquitectura

```
data/raw/*.csv (201 exports, formato ancho)
        │  ETL (pandas): melt, deduplicación, huecos, baseline, incidentes
        ▼
back/  FastAPI ──► /api/summary, /series, /daily, /heatmap, /incidents, /gaps, /stats, /compare ...
        │          /api/chat ──► Gemini → Groq → modo offline (tools = la misma analítica)
        │          Despliegue: AWS Lambda (imagen de contenedor) + Function URL
        ▼
front/ HTML/CSS/JS + ECharts (sin build) ──► S3 privado + CloudFront (HTTPS)
```

| Carpeta | Contenido |
|---|---|
| `data/raw/` | CSV originales (`synthetic_monitoring_visible_stores`, cada 10 s, 1–11 feb 2026, hora Colombia) |
| `back/` | API y analítica: ver [back/README.md](back/README.md) y el contrato en [back/API.md](back/API.md) |
| `front/` | Dashboard y chat: `index.html`, `styles.css`, `js/`, `mock/` (respaldo estático) |
| `infra/deploy_aws.sh` | Despliegue completo en AWS (ECR → Lambda + Function URL; S3 + CloudFront), idempotente |
| `PLAN.md` | Plan de desarrollo y decisiones |

## Correr en local

```bash
# Backend
cd back
python -m venv .venv && .venv/Scripts/python -m pip install -r requirements.txt   # (Linux/macOS: .venv/bin/python)
cp .env.example .env    # GEMINI_API_KEY y GROQ_API_KEY (free tier)
.venv/Scripts/python -m uvicorn app.main:app --port 8000
.venv/Scripts/python -m pytest -q

# Frontend (otra terminal)
cd front && python -m http.server 5500    # http://localhost:5500
```

## Tests y cobertura

| Parte | Tests | Cobertura | Comando |
|---|---|---|---|
| Back (FastAPI, ETL, analítica, chat/LLM) | 140 (pytest) | **98 %** líneas + ramas | `cd back && .venv/Scripts/python -m pytest --cov=app --cov=scripts --cov-branch` |
| Front (`format.js`, `api.js`) | 21 (`node:test`) | **99,7 %** | `cd front && npm run coverage` |

- La lógica del LLM se prueba **sin red ni cuota** con un proveedor simulado (`httpx.MockTransport`):
  respaldo 503/429 → siguiente proveedor → modo offline, bucle de tool calling (incluida la
  `thought_signature` de Gemini), caché, límite de rondas y saneamiento del historial.
- El front se prueba en Node con `window`, `location` y `fetch` simulados: modo live, caída a mocks
  (con los JSON reales de `front/mock/`), errores del chat (429/400/501/red/abort) y streaming SSE.
- Los módulos de UI (`charts.js`, `chat.js`, `glass.js`, `main.js`) dependen de DOM y ECharts. Se verificaron
  con Chrome headless (capturas y flujos), no con tests unitarios.

## Despliegue (AWS, us-east-1)

```bash
bash infra/deploy_aws.sh     # requiere aws CLI con sesión, docker y back/.env
```

- **API:** AWS Lambda con imagen de contenedor (Python 3.13 + Mangum). 1 GB de memoria, 60 s de timeout y Function URL pública. Free tier permanente de 1M de invocaciones al mes; arranque en frío de ~3 s.
- **Front:** bucket S3 privado servido por CloudFront con Origin Access Control y HTTPS. `config.js` recibe la URL de la API en el build.
- **Secretos:** las claves del LLM viven solo como variables de entorno de la Lambda. CORS restringido al dominio de CloudFront.

## Decisiones clave

- **Los datos son una serie agregada, no eventos por tienda.** Una sola métrica de monitoreo sintético cada 10 s. El dashboard mide disponibilidad agregada frente a lo esperado.
- **Incidente = caída frente a lo esperado**, donde lo esperado es la mediana del mismo minuto en los otros días, ajustada al nivel del día. Los cierres nocturnos programados (23:05, 23:35 y 00:00) se separan de las caídas reales.
- **El chatbot usa tools en lugar de RAG.** Las preguntas son numéricas: el LLM interpreta la pregunta y llama funciones deterministas, que son las mismas que alimentan el dashboard.
- **Presupuesto $0.** Solo LLMs con free tier, con respaldo entre proveedores, caché, rate limit y un modo offline basado en reglas.
