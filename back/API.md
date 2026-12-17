# Contrato de la API

Base: `http://localhost:8000`. OpenAPI interactivo en `/docs` (esquema en `/openapi.json`).

- Todos los timestamps salen en ISO 8601 con offset `-05:00` (America/Bogota), p. ej. `2026-02-10T15:24:00-05:00`.
- Los números van crudos: el front formatea. `null` indica que no hay dato (hueco), nunca un valor interpolado.
- Parámetros de fecha: ISO 8601 con o sin offset, o `YYYY-MM-DD`. Una fecha sola en `end` equivale a 23:59:59 de ese día. Recuerda URL-encodear el `+` de offsets positivos como `%2B`.
- Un parámetro inválido devuelve **400** `{"detail": "mensaje"}`. Los parámetros obligatorios ausentes también dan 400, no 422.
- Campos marcados *(añadido)*: van más allá del contrato original. Ningún campo pactado se renombró ni se quitó.
- Los ejemplos son respuestas reales del servidor, recortadas (`...`).

---

## GET /api/health
```json
{"status":"ok","points":67141}
```

## GET /api/summary
```json
{
  "metric": {"name":"synthetic_monitoring_visible_stores","label":"Tiendas visibles",
             "description":"Número de tiendas visibles en la app según monitoreo sintético (métrica agregada, muestreada cada 10 s; no hay identificadores de tienda).",
             "interval_seconds":10,"timezone":"America/Bogota"},
  "range": {"start":"2026-02-01T06:11:20-05:00","end":"2026-02-11T15:00:00-05:00"},
  "coverage": {"points":67135,"expected_points":89573,"pct":74.95,"gaps_count":17,"missing_minutes":3739.67,
               "raw_points":67141,"invalid_points":6,"unplanned_gaps_count":7,
               "unplanned_missing_minutes":84.5,"pct_excluding_nightly":99.25},
  "kpis": {"peak":{"value":6198472.0,"ts":"2026-02-06T16:01:10-05:00"},
           "avg_peak_hours":5197901.0,"peak_hours":"15:00-18:00","median_daily_peak":5723233.0,
           "incidents_count":3,"degraded_minutes":93.0,"lost_store_minutes":280297160.0,
           "availability_vs_baseline_pct":96.25,
           "scheduled_events_count":28,"anomalies_count":2,"operating_hours":"08:00-23:00"}
}
```
- `coverage.points` cuenta los puntos **válidos**, sin los 6 ceros-artefacto. `raw_points` = 67.141.
- `coverage.pct` incluye el apagado nocturno como faltante. `pct_excluding_nightly` *(añadido)* lo excluye.
- `missing_minutes` suma todos los huecos. `unplanned_missing_minutes` *(añadido)* cuenta solo los `missing`.
- *(añadidos)*: `raw_points`, `invalid_points`, `unplanned_gaps_count`, `unplanned_missing_minutes`, `pct_excluding_nightly`, `scheduled_events_count`, `anomalies_count`, `operating_hours`.

## GET /api/series
Parámetros: `start`, `end`, `resolution` = `10s|1m|5m|15m|1h` y `baseline` = `true|false` (default `false`).
- Sin `resolution` se usa la más fina que dé ≤ 5.000 puntos. Para el rango completo es `5m`, con 2.992 puntos.
- Cada bucket es la media de los puntos válidos que contiene. Un bucket sin datos devuelve `null`.
- La rejilla va de `floor(start)` a `floor(end)` y el rango es inclusivo, así que el último bucket puede quedar parcial (en el ejemplo, el de 15:35 solo contiene el punto 15:35:00).
- `baseline` devuelve la baseline LOO en **la misma rejilla y con la misma longitud** que `points` (en 10 s repite el valor del minuto). Es `null` donde ningún otro día tiene dato.
- *(añadidos)*: `start` y `end` efectivos.
- Si la petición generaría más de 200.000 puntos se devuelve 400.

`GET /api/series?start=2026-02-10T15:20:00-05:00&end=2026-02-10T15:35:00-05:00&resolution=5m&baseline=true`
```json
{"resolution":"5m",
 "points":[["2026-02-10T15:20:00-05:00",5504751.5],["2026-02-10T15:25:00-05:00",3605381.1],["2026-02-10T15:30:00-05:00",1830805.4],["2026-02-10T15:35:00-05:00",1810460]],
 "baseline":[["2026-02-10T15:20:00-05:00",5535153.3],["2026-02-10T15:25:00-05:00",5544700.1],["2026-02-10T15:30:00-05:00",5553566.8],["2026-02-10T15:35:00-05:00",5553811.2]],
 "start":"2026-02-10T15:20:00-05:00","end":"2026-02-10T15:35:00-05:00"}
```
Hueco (`GET /api/series?start=2026-02-08T18:58&end=2026-02-08T20:01&resolution=1m`):
```json
{"resolution":"1m","points":[["2026-02-08T18:58:00-05:00",3703025],["2026-02-08T18:59:00-05:00",3753633.7],["2026-02-08T19:00:00-05:00",3749183],["2026-02-08T19:01:00-05:00",null], "...", ["2026-02-08T19:59:00-05:00",3839732],["2026-02-08T20:00:00-05:00",3860863],["2026-02-08T20:01:00-05:00",3896646]],"baseline":null,"start":"2026-02-08T18:58:00-05:00","end":"2026-02-08T20:01:00-05:00"}
```

## GET /api/daily
Una fila por día calendario (11 días).
```json
[{"date":"2026-02-01","weekday":"domingo","min":37.0,"max":5280107.0,"mean":3022546.0,"median_afternoon":5134649.0,
  "peak_ts":"2026-02-01T17:01:00-05:00","coverage_pct":100.0,"is_partial":false,"incidents":0,
  "weekday_num":6,"points":6412,"missing_minutes":0,"first_ts":"2026-02-01T06:11:20-05:00",
  "last_ts":"2026-02-01T23:59:50-05:00","scheduled_events":3,"min_operating_hours":39745},
 {"date":"2026-02-02","weekday":"lunes","min":28.0,"max":4554582.0,"mean":2620567.0,"median_afternoon":4187408.0,
  "peak_ts":"2026-02-02T15:21:00-05:00","coverage_pct":99.19,"is_partial":false,"incidents":0, "...": "..."},
 "..."]
```
- `median_afternoon` es la mediana entre 15:00 y 18:00.
- `coverage_pct` solo descuenta los huecos `missing` del día.
- `is_partial` vale true si el día empieza después de las 06:30 o termina antes de las 23:59. Solo ocurre el 11-feb.
- `min` es casi 0 todos los días porque incluye el arranque de las 06:11 y el cierre de las 00:0x. Para un mínimo con sentido operativo usa `min_operating_hours` *(añadido)*, que mira solo 08:00–23:00.
- *(añadidos)*: `weekday_num` (0 = lunes), `points`, `missing_minutes`, `first_ts`, `last_ts`, `scheduled_events`, `min_operating_hours`.

## GET /api/heatmap?metric=mean|max
`min` y `median` también se aceptan. Las celdas van como `[day_idx, hour, value|null]` y hay exactamente 11 × 24.
```json
{"metric":"max","days":["2026-02-01","2026-02-02","...","2026-02-11"],
 "weekdays":["domingo","lunes","..."],"hours":[0,1,2,"...",23],
 "cells":[[0,0,null],[0,1,null],"...",[0,14,5059827],[0,15,5224516],[0,16,5275443],"...",[9,15,5767000],"..."]}
```
*(añadidos)*: `metric`, `weekdays`.

## GET /api/hourly-profile?weekday=
`weekday` es opcional y admite `lunes`..`domingo` (con o sin tilde), nombres en inglés o `0`–`6` con **0 = lunes**. Las horas sin datos (01–05) devuelven `null`.
```json
[{"hour":0,"mean":518166.0,"median":536501.0,"p10":82485.0,"p90":931356.0,"points":79},
 {"hour":1,"mean":null,"median":null,"p10":null,"p90":null,"points":0},
 "...",
 {"hour":16,"mean":5146310,"median":5573400,"p10":4107641,"p90":6061713,"points":3600},
 "..."]
```
*(añadido)*: `points`.

## GET /api/incidents?type=incident|scheduled|anomaly|all&min_drop=&start=&end=
- Default `type=incident`. `anomaly` *(añadido)* agrupa las inestabilidades menores. `all` devuelve los tres tipos ordenados por `start`.
- `min_drop` filtra por `drop_pct` (0–100).
- `start` y `end` *(añadidos)* filtran por solape.

`GET /api/incidents`
```json
[{"id":"inc-2026-02-05-2108","type":"incident","start":"2026-02-05T21:08:00-05:00","end":"2026-02-05T21:15:00-05:00",
  "duration_min":7.0,"baseline_value":4527944.0,"min_value":2980349.0,"min_ts":"2026-02-05T21:12:30-05:00",
  "drop_pct":34.18,"severity":"medium","lost_store_minutes":7697305.0,
  "description":"Caída de tiendas visibles de ~4,53M a 2,98M (-34%) durante 7 min.",
  "pre_event_value":4742794,"baseline_raw":4057896},
 {"id":"inc-2026-02-08-1831","type":"incident","start":"2026-02-08T18:31:00-05:00","end":"2026-02-08T18:40:00-05:00",
  "duration_min":9.0,"baseline_value":4087799.0,"min_value":2277694.0,"min_ts":"2026-02-08T18:36:20-05:00",
  "drop_pct":44.28,"severity":"high","lost_store_minutes":10567019.0,
  "description":"Caída de tiendas visibles de ~4,09M a 2,28M (-44%) durante 9 min.",
  "pre_event_value":4220467,"baseline_raw":5211492},
 {"id":"inc-2026-02-10-1524","type":"incident","start":"2026-02-10T15:24:00-05:00","end":"2026-02-10T16:41:00-05:00",
  "duration_min":77.0,"baseline_value":5742074.0,"min_value":1600223.0,"min_ts":"2026-02-10T16:17:50-05:00",
  "drop_pct":72.13,"severity":"critical","lost_store_minutes":262032836.0,
  "description":"Caída de tiendas visibles de ~5,74M a 1,60M (-72%) durante 77 min.",
  "pre_event_value":5741854,"baseline_raw":5607043}]
```
`GET /api/incidents?type=scheduled` (28 eventos)
```json
[{"id":"sch-2026-02-01-2300","type":"scheduled","start":"2026-02-01T23:00:00-05:00","end":"2026-02-01T23:06:00-05:00",
  "duration_min":6.0,"baseline_value":2045545.0,"min_value":1625501.0,"min_ts":"2026-02-01T23:06:30-05:00",
  "drop_pct":20.53,"severity":"low","lost_store_minutes":0.0,
  "description":"Cierre programado (cierre escalonado) 23:00-23:06: caída de 21% que se repite a ~23:00 en 9 días.",
  "recurring_days":9,"typical_time":"23:00"},
 {"id":"sch-2026-02-01-2359","type":"scheduled","start":"2026-02-01T23:59:00-05:00","end":"2026-02-02T00:06:00-05:00",
  "duration_min":7.0,"baseline_value":979859.0,"min_value":1382.0,"min_ts":"2026-02-02T00:06:20-05:00",
  "drop_pct":99.86,"severity":"low","lost_store_minutes":0.0, "...": "..."},
 "..."]
```
`GET /api/incidents?type=anomaly`
```json
[{"id":"anom-2026-02-05-1001","type":"anomaly","start":"2026-02-05T10:01:40-05:00","end":"2026-02-05T10:06:40-05:00",
  "duration_min":5.0,"baseline_value":1869493.0,"min_value":1433779.0,"min_ts":"2026-02-05T10:02:20-05:00",
  "drop_pct":23.31,"severity":"low","lost_store_minutes":1969572.0,
  "description":"Inestabilidad menor: 23% bajo lo esperado durante 5,0 min (no alcanza el umbral de incidente).",
  "pre_event_value":1783098},
 {"id":"anom-2026-02-09-2040","type":"anomaly","start":"2026-02-09T20:40:10-05:00","end":"2026-02-09T20:40:50-05:00",
  "duration_min":0.67,"baseline_value":4064728.0,"min_value":3504370.0,"min_ts":"2026-02-09T20:40:30-05:00",
  "drop_pct":13.79,"severity":"low","lost_store_minutes":352099.0, "...": "..."}]
```
- `baseline_value` es el valor esperado en `min_ts`: la baseline LOO multiplicada por el nivel del día (ver README).
- *(añadidos)*: `pre_event_value`, `baseline_raw` (solo incidentes), `recurring_days` y `typical_time` (solo scheduled).

## GET /api/gaps?kind=nightly|missing|all
```json
[{"start":"2026-02-02T00:06:20-05:00","end":"2026-02-02T06:11:20-05:00","duration_min":365.0,"kind":"nightly","missing_points":2189},
 {"start":"2026-02-02T23:00:00-05:00","end":"2026-02-02T23:08:50-05:00","duration_min":8.83,"kind":"missing","missing_points":52},
 "...",
 {"start":"2026-02-08T19:00:00-05:00","end":"2026-02-08T19:59:40-05:00","duration_min":59.67,"kind":"missing","missing_points":357},
 "..."]
```
`start` y `end` son el último y el primer punto con dato alrededor del hueco. Hay 17 huecos: 10 `nightly` y 7 `missing`.
*(añadidos)*: el filtro `kind` y el campo `missing_points`.

## GET /api/value-at?ts=
```json
{"ts":"2026-02-10T15:40:00-05:00","value":1713777.0,"in_gap":false,"baseline":5609727.0,
 "vs_baseline_pct":-69.45,"expected":5744823,"active_events":["inc-2026-02-10-1524"]}
```
Si `ts` cae en un hueco o fuera del rango, `value` es `null`, `ts` es el instante pedido redondeado a 10 s y `nearest` trae el punto con dato más cercano:
```json
{"ts":"2026-02-08T19:30:00-05:00","value":null,"in_gap":true,"baseline":5082694.0,
 "nearest":{"ts":"2026-02-08T19:59:40-05:00","value":3840303},"expected":null,"active_events":[]}
```
*(añadidos)*: `vs_baseline_pct`, `expected`, `active_events`, `nearest`.

## GET /api/stats?start=&end=
```json
{"start":"2026-02-10T15:00:00-05:00","end":"2026-02-10T17:00:00-05:00","min":1600223.0,"min_ts":"2026-02-10T16:17:50-05:00",
 "max":5767000.0,"max_ts":"2026-02-10T15:18:40-05:00","mean":3515314.0,"median":2467103.0,"points":721,"coverage_pct":100.0,
 "p10":1772370,"p90":5691917,"availability_vs_baseline_pct":63.38,"incidents":["inc-2026-02-10-1524"]}
```
- `coverage_pct` = puntos / puntos esperados cada 10 s en el rango, incluido el apagado nocturno. Para un día completo da ~74%.
- Si el rango no tiene datos, los estadísticos son `null` y `points` vale 0.
- *(añadidos)*: `p10`, `p90`, `availability_vs_baseline_pct`, `incidents`.

## GET /api/compare?a_start=&a_end=&b_start=&b_end=
`diff = b − a` y `diff_pct = (b − a) / a × 100`.
```json
{"a":{"start":"2026-02-02T00:00:00-05:00","end":"2026-02-02T23:59:59-05:00","min":28.0,"max":4554582.0,"mean":2620567.0,"median":3051516.0,"points":6399,"coverage_pct":74.06,"availability_vs_baseline_pct":76.3, "...":"..."},
 "b":{"start":"2026-02-09T00:00:00-05:00","end":"2026-02-09T23:59:59-05:00","min":22.0,"max":5122526.0,"mean":3067439.0,"median":3547482.0,"points":6432,"coverage_pct":74.44,"availability_vs_baseline_pct":89.47, "...":"..."},
 "diff":{"mean":446872.0,"median":495966.0,"min":-6.0,"max":567944.0,"p10":8951.0,"p90":699025.0},
 "diff_pct":{"mean":17.05,"median":16.25,"min":-21.43,"max":12.47,"p10":21.07,"p90":16.41},
 "note":"diff = b - a; diff_pct = (b - a) / a * 100"}
```

## POST /api/chat
Chatbot sobre los datos. LLM gratuito con *tool calling* + respaldo entre proveedores + modo offline.

Request:
```json
{"messages": [{"role": "user", "content": "¿Qué pasó el 10 de febrero a las 3 pm?"}]}
```
Response `200` (JSON, sin streaming):
```json
{
  "content": "A las 3:00 pm del 10 feb todo estaba normal: 5.599.958 tiendas visibles, un 2,6% por encima de lo esperado.

Pero a las 15:24 empezó un incidente crítico: las tiendas visibles cayeron de ~5,74 M a 1,60 M (−72%)...",
  "actions": [{"type": "focus_chart", "start": "2026-02-10T14:00:00-05:00", "end": "2026-02-10T17:00:00-05:00"}],
  "provider": "groq",
  "model": "qwen/qwen3.8-27b",
  "provider_label": "Groq · qwen3.8-27b",
  "tools_used": ["get_value_at", "list_incidents", "focus_chart"],
  "latency_ms": 2144,
  "fallbacks": ["gemini:gemini-flash-lite-latest (HTTP 503 saturado)", "gemini:gemini-flash-latest (HTTP 503 saturado)"],
  "cached": false
}
```
- `provider` ∈ `gemini | groq | openrouter | offline`. Con `offline` el texto lo genera un router de reglas (sin LLM).
- `actions[].type = "focus_chart"`: el front hace zoom del gráfico principal a esa ventana.
- `429` `{"detail": "Demasiadas preguntas seguidas..."}`: rate limit por IP (`CHAT_RATE_LIMIT` por `CHAT_RATE_WINDOW_S`, default 12 cada 10 min).
- `400`: body inválido.

Tools disponibles para el LLM (`app/llm/tools.py`, envuelven `app/analytics.py`): `get_stats`, `get_value_at`, `get_daily_stats`, `get_hourly_profile`, `list_incidents`, `compare_periods`, `get_data_gaps`, `focus_chart`.

## Errores (400)
```
GET /api/series?resolution=3m          -> {"detail":"resolution debe ser 10s|1m|5m|15m|1h"}
GET /api/value-at                      -> {"detail":"ts: Field required"}
GET /api/stats?start=xx                -> {"detail":"fecha/hora inválida: 'xx'"}
GET /api/hourly-profile?weekday=foo    -> {"detail":"weekday inválido: 'foo' (use lunes..domingo o 0-6, 0 = lunes)"}
GET /api/incidents?type=zzz            -> {"detail":"type debe ser incident|scheduled|anomaly|all"}
```

## JSON estáticos (fallback de despliegue)
`python scripts/export_static.py` escribe en `data/processed/`:
- `summary.json`, `daily.json` y `gaps.json`
- `heatmap_mean.json` y `heatmap_max.json`
- `hourly_profile.json` y `hourly_profile_{0..6}.json`
- `incidents.json`, `incidents_scheduled.json`, `incidents_anomaly.json` e `incidents_all.json`
- `series_{10s,1m,5m,1h}.json`, todos con baseline salvo el de 10 s
- `health.json` y `etl_meta.json`

Su forma es idéntica a la de las respuestas de la API.
