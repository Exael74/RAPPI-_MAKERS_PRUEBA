# Backend: disponibilidad de tiendas (Rappi AI Interns)

ETL y API de analítica (FastAPI) sobre la métrica `synthetic_monitoring_visible_stores`.
Alimenta el dashboard (`front/`). Las funciones de `app/analytics.py` quedan listas para usarse
como *tools* del chatbot (`POST /api/chat`, ver sección *Chatbot*).

## Cómo correrlo

```bash
cd back
python -m venv .venv
# Windows (Git Bash): source .venv/Scripts/activate   | PowerShell: .venv\Scripts\Activate.ps1
# Linux/macOS:        source .venv/bin/activate
pip install -r requirements.txt

uvicorn app.main:app --port 8000          # API en http://localhost:8000, OpenAPI en /docs
python -m pytest -q                       # tests
python scripts/export_static.py           # JSON estáticos en data/processed/
```

Variables de entorno:

| Variable | Default | Uso |
|---|---|---|
| `DATA_DIR` | `<repo>/data/raw` | carpeta con los `AVAILABILITY-data*.csv` |
| `PROCESSED_DIR` | `back/data/processed` | caché del ETL + JSON exportados |
| `ETL_CACHE` | `1` | `0` desactiva la caché `clean_series.pkl` |
| `CORS_ORIGINS` | *(vacío)* | lista separada por comas. Si está vacía, se acepta cualquier `http(s)://localhost:*` / `127.0.0.1:*` |
| `CORS_ORIGIN_REGEX` | localhost/127.0.0.1 | regex de orígenes cuando `CORS_ORIGINS` está vacío |

## Estructura

```
app/config.py      configuración (env vars, constantes de la métrica)
app/etl.py         CSV ancho -> DataFrame largo (ts, value, valid) + caché pickle
app/analytics.py   cálculos puros (baseline, huecos, detectores) + consultas (summary, series, ...)
app/schemas.py     modelos Pydantic de respuesta (contrato visible en /docs)
app/routes.py      endpoints /api/*
app/main.py        FastAPI, CORS, errores 400, carga del dataset al arrancar
scripts/export_static.py   exporta todas las respuestas a data/processed/*.json
tests/             pytest (datos + contrato HTTP)
API.md             contrato con ejemplos reales
```

## ETL y limpieza

1. Se leen solo los `AVAILABILITY-data*.csv` del nivel superior de `DATA_DIR`. Se ignoran `__MACOSX/` y cualquier otro archivo. Son 201 archivos.
2. Formato ancho: 1 fila de valores y 1 columna por timestamp. Los encabezados (`Sun Feb 01 2026 07:00:10 GMT-0500 (hora estándar de Colombia)`) se parsean con una regex propia que no depende del locale. Si algún archivo viniera con otro offset, se normalizaría a UTC-5.
3. Se deduplica por timestamp. Hay 69.128 puntos crudos y 1.987 duplicados (solapes de 20 s entre archivos más 4 archivos idénticos); no hay timestamps con valores en conflicto. Quedan **67.141 puntos**, entre **2026-02-01 06:11:20** y **2026-02-11 15:00:00**.
4. Se marcan como `valid=False` las celdas vacías (no hay ninguna) y los **ceros en el borde de un hueco**. Son 6: 06:11:20 y 00:06:30 de algunos días. Son artefactos del arranque o la parada del monitor, no caídas, así que se excluyen de todos los cálculos. Quedan 67.135 puntos válidos.
5. Internamente los timestamps son *naive* en hora local (America/Bogota, UTC-5, sin DST). La API los devuelve siempre en ISO 8601 con offset `-05:00`.
6. El DataFrame limpio se cachea en `data/processed/clean_series.pkl`. La caché se invalida sola si cambian los CSV (firma basada en número, tamaño y mtime de los archivos).

## Definiciones

**Hueco (`/api/gaps`).** Separación de más de 15 s entre dos puntos válidos consecutivos. `start` es el último punto con dato y `end` el primero tras el hueco. `kind = "nightly"` si dura 3 h o más, empieza entre las 23:00 y la 01:00 y termina entre las 05:00 y las 07:59 (el monitor se apaga cada noche entre ~00:06 y 06:11). Cualquier otro hueco es `"missing"`: hay 7, entre ellos el de 2026-02-08 19:00 a 19:59:40.

**Cobertura.** `coverage.pct` = puntos válidos / puntos esperados cada 10 s en todo el rango, apagados nocturnos incluidos (~75%). También se expone `pct_excluding_nightly` (~99,3%). En `/api/daily`, `coverage_pct` solo descuenta los huecos `missing` del día (el apagado nocturno se considera esperado).

**Baseline (leave-one-out).** Se resamplea la serie a 1 min (media). Para cada minuto del día *m* del día *d*, la baseline es la **mediana del valor en el minuto *m* de todos los OTROS días** con dato, ignorando huecos. Así el propio incidente no contamina su referencia, y los cierres programados (23:00, 23:30, 00:00) quedan absorbidos porque ocurren a la misma hora todos los días.

**Nivel local y valor esperado (para detectar incidentes).** Cada día tiene su propio nivel: el lunes 2-feb está ~25% por debajo de la baseline todo el día, y el jueves 5-feb ~10% por encima. Comparar contra la baseline pura marcaría el lunes entero como incidente y dejaría pasar caídas reales en días altos. Por eso:
- `k(t)` = mediana del ratio valor/baseline de los últimos 60 min **no degradados** del mismo día. Se inicializa con los primeros 30 min elegibles del día. Los minutos con déficit ≥ 25% no actualizan `k`, de modo que el nivel queda congelado durante un incidente.
- `esperado(t) = baseline(t) × k(t)` y `déficit = 1 − valor/esperado`.

**Incidente (`type: "incident"`).** Se evalúa sobre la serie de 1 min:
1. Solo minutos con baseline ≥ 500.000, para evitar el ruido de madrugada y de arranque.
2. Núcleo: déficit ≥ **25%** sostenido **≥ 2 min**. Los núcleos separados por **< 5 min** se fusionan.
3. Bordes: el evento se extiende hacia atrás y hacia adelante mientras el déficit sea ≥ 10%.
4. Caída brusca: el mínimo del evento debe estar ≥ 20% por debajo de la mediana de los 10 min previos. Esto descarta días enteros bajos.
5. Se descarta si empieza a ±5 min de un cierre programado de ese día. Con los datos actuales este filtro no se activa; es una salvaguarda.
- `baseline_value` = valor esperado en `min_ts` (baseline × nivel del día). También se exponen `baseline_raw` (baseline LOO pura) y `pre_event_value` (mediana de los 10 min previos).
- `min_value` / `min_ts`: mínimo de la serie de 10 s dentro del evento. `drop_pct = (1 − min_value / baseline_value) × 100`.
- `lost_store_minutes` = Σ (esperado − valor) × 1 min sobre los minutos del evento, es decir, ∫(referencia − valor) dt en tienda·minuto.
- Severidad: `critical` si drop ≥ 50% y duración ≥ 30 min; `high` si drop ≥ 40%, o drop ≥ 30% con duración ≥ 30 min; `medium` si drop ≥ 25%; `low` en otro caso.

**Cierre programado (`type: "scheduled"`).** Una caída brusca es un tramo de minutos consecutivos cayendo más de 1%/min, con caída total ≥ **15%** en ≤ **10 min**. La métrica parece suavizada: los cierres bajan en rampa de ~5 min (23:00 → 23:06), no en ≤ 2 min, y por eso la ventana es de 10 min. Una caída es programada si se repite a la misma hora del día (**±3 min**) en **≥ 5 días distintos**. Se detectan 28: ~23:00–23:06 (−20 a −25%), ~23:30–23:36 (−17 a −27%) y ~23:59–00:06 (≈ −100%, apagado nocturno). Llevan `lost_store_minutes = 0` y `severity = "low"`. No aparecen en las noches donde un hueco de datos tapa la caída (2-feb 23:00, 4-feb medianoche).

**Anomalía / inestabilidad menor (`type: "anomaly"`, campo añadido).** Sobre la serie de 10 s: déficit ≥ 10% vs. el esperado durante ≥ 30 s (los tramos a < 2 min se fusionan), con una caída real ≥ 8% vs. el máximo de los 3 min previos, y fuera de incidentes y cierres. El último requisito descarta aperturas de la mañana que simplemente arrancan más lento que otros días. Hay 2:
- 2026-02-09 20:40:10–20:40:50, −14%: la oscilación conocida de ±200k entre 20:39 y 20:46.
- 2026-02-05 10:01:40–10:06:40, −23%: bache durante la rampa de apertura de las 10:00. Queda bajo el umbral de incidente porque en la media de 1 min el déficit es de ~21%.

No cuentan en `incidents_count` ni aparecen con el `type=incident` por defecto.

**KPIs de `/api/summary`.**
- `avg_peak_hours`: media de los puntos válidos entre 15:00 y 18:00 de todos los días.
- `median_daily_peak`: mediana del máximo diario, sin contar días parciales (11-feb termina a las 15:00).
- `degraded_minutes` / `lost_store_minutes`: suma sobre los incidentes.
- `availability_vs_baseline_pct`: Σ valor / Σ baseline sobre la serie de 1 min entre 08:00 y 23:00, contando solo los minutos con ambos datos. Da ~96,3%.

## Resultados sobre los datos

| id | inicio → fin | duración | drop | severidad |
|---|---|---|---|---|
| inc-2026-02-05-2108 | 2026-02-05 21:08 → 21:15 | 7 min | −34% (4,53M → 2,98M) | medium |
| inc-2026-02-08-1831 | 2026-02-08 18:31 → 18:40 | 9 min | −44% (4,09M → 2,28M; −46% vs. nivel previo 4,22M) | high |
| inc-2026-02-10-1524 | 2026-02-10 15:24 → 16:41 | 77 min | −72% (5,74M → 1,60M) | critical |

Ninguna caída de 23:00, 23:30 o 00:00 aparece como incidente, y el lunes 2-feb (día bajo) tampoco.

## Supuestos

- La métrica es un agregado de monitoreo sintético, no eventos online/offline por tienda. No hay IDs y los valores de hasta 6,2M probablemente cuentan tienda × zona/dirección.
- Zona horaria fija UTC-5 (Colombia no tiene DST).
- Los parámetros de fecha aceptan ISO 8601 con o sin offset (`Z`, `-05:00`, etc.; si se omite se asume hora Colombia) o `YYYY-MM-DD`. Una fecha sola en `end` significa el final de ese día (23:59:59). Los rangos son inclusivos.
- `weekday` numérico: 0 = lunes … 6 = domingo (convención ISO/Python, no la de JS `getDay()`).
- Las horas sin datos (01–05 h) devuelven `null` en `/api/heatmap` y `/api/hourly-profile`.


## Chatbot (`POST /api/chat`)

**Restricción:** presupuesto $0 → solo APIs LLM con free tier.

```
pregunta ─► ¿en caché? ──sí──► respuesta (no gasta cuota)
              │no
              ▼
   Gemini flash-lite ─falla─► Gemini flash ─falla─► Groq Qwen ─falla─► Groq gpt-oss ─falla─► router offline
        │ok                                                                                   (reglas, sin LLM)
        ▼
   bucle de tool calling (máx. 4 rondas): el LLM pide tools → se ejecutan sobre app/analytics.py → el LLM redacta
```

- **Una sola interfaz para todos los proveedores:** Gemini (AI Studio), Groq y OpenRouter exponen el formato
  `/chat/completions` compatible con OpenAI, así que `app/llm/providers.py` es un único cliente `httpx`.
  Cambiar de modelo u orden = variable `LLM_CHAIN`, no código.
- **Tools en vez de RAG:** las preguntas son numéricas; el LLM entiende la pregunta y delega el cálculo a
  funciones deterministas (`app/llm/tools.py`), que son las mismas que sirven al dashboard → el bot no inventa
  cifras ni contradice la pantalla.
- **Falla un proveedor → siguiente:** 429 (cuota), 413 (petición grande), 5xx/503 (saturado, con 1 reintento),
  timeout, tool inexistente o respuesta vacía. La respuesta informa `provider`, `fallbacks` y `tools_used`.
- **Ahorro de cuota:** caché de preguntas sin historial, salidas de tools compactas (p. ej. los 28 cierres
  programados se agrupan en 3 filas), historial recortado a 8 mensajes, `max_tokens` acotado,
  rate limit por IP.
- **Modo offline** (`app/llm/offline.py`): intenciones por palabras clave + fechas/horas parseadas → misma analítica.
- Gemini 3 devuelve `thought_signature` en `extra_content` de cada tool call; se reenvía intacto en la siguiente ronda.

### Configuración
Copia `.env.example` a `.env` (está en `.gitignore`) y pon `GEMINI_API_KEY` y `GROQ_API_KEY`
(`OPENROUTER_API_KEY` opcional). En producción se definen como variables de entorno del hosting.

Límites observados (dic-2026, free tier): Groq 100 req/día y 8.000 tokens/min por modelo; Gemini flash-lite
funciona con tool calling y a veces responde 503 por alta demanda.
