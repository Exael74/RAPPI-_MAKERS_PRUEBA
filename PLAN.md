# Plan de desarrollo — Rappi AI Interns: Store Availability Dashboard + Chatbot

> **Objetivo:** app web desplegada con (1) un dashboard de disponibilidad de tiendas y (2) un chatbot que responde preguntas sobre esos datos.
> **Entregables:** link desplegado · repo GitHub · presentación (qué herramientas de AI, cómo y por qué).
> **Envío:** daniel.agudelo@rappi.com y a.ibanez@rappi.com — subject: `AI Interns Prueba`.

---

## 0. Lo que sabemos de los datos (punto de partida)

| Hecho | Implicación de diseño |
|---|---|
| 201 CSV en formato **ancho** (1 fila, 1 columna por timestamp) | Necesitamos un ETL que los "derrita" a formato largo `(timestamp, value)` |
| Una sola métrica: `synthetic_monitoring_visible_stores`, cada **10 s** | No hay datos por tienda → el dashboard es de **disponibilidad agregada**, no por tienda |
| Rango: 2026-02-01 06:11 → 2026-02-11 15:00 (GMT-5) · 67.141 puntos únicos | Volumen pequeño: cabe entero en JSON estático (~1–2 MB), no hace falta base de datos |
| Ventanas horarias con 20 s de solape · 4 archivos duplicados · `__MACOSX/` | Deduplicar por timestamp, ignorar `__MACOSX` |
| Hueco nocturno ~00:06–06:11 diario · falta 2026-02-08 19:00–19:59 · 6 ceros en bordes | Marcar huecos explícitamente (no interpolar), excluir ceros-artefacto |
| Curva diaria: ~0 a las 6h → meseta ~5,2M (15–17h) → caída a ~0 a medianoche | Comparar contra **línea base por hora del día**, no contra un promedio global |
| Caídas reales: **10-feb 15:24–16:40 (−70%, ~75 min)**, 8-feb 18:31 (−47%), 5-feb 21:09 (−32%) | Detector de incidentes = desviación vs. línea base |
| Caídas diarias a las 23:05, 23:35 y 00:00 | Son **cierres programados** → clasificarlos aparte, no como incidentes |

**Supuesto a declarar en la presentación:** la data no son eventos online/offline por tienda (como dice el enunciado) sino una serie agregada de monitoreo sintético; los valores (hasta 6,2M) probablemente cuentan tienda × zona/dirección, no tiendas únicas.

---

## 1. Stack propuesto (y por qué)

| Capa | Elección | Por qué |
|---|---|---|
| Framework | **Front:** HTML/CSS/JS vanilla (sin build) en `front/` · **Back:** Python + **FastAPI** en `back/` | *(Actualizado 2026-12-17: se separaron front y back.)* El ETL y la analítica ya son Python, así que la API sale de la misma base; el front es estático y se despliega en cualquier lado. Las funciones de `back/app/analytics.py` serán las tools del chatbot |
| Estilos | **Tailwind CSS v4** + estética **Liquid Glass** | Look premium y distintivo; skills instaladas: `liquid-glass-frontend`, `liquid-glass-design`, `liquid-glass-ui`, `liquid-glass-claude-skill` |
| Gráficos | **Apache ECharts** (`echarts-for-react`) | Maneja decenas de miles de puntos con `dataZoom`, heatmap nativo, áreas marcadas (incidentes/huecos) |
| Animación | **Motion** (motion.dev) | Transiciones de KPIs y paneles; respetar `prefers-reduced-motion` |
| ETL | **Python** (`pandas`) → JSON estático | Reproducible, explicable; se corre una vez y se versiona el output |
| LLM | **Solo APIs con free tier** (ver §1.1): Google Gemini (AI Studio) → Groq → OpenRouter `:free`, con **tool use** | Presupuesto $0. Las preguntas son cuantitativas: el modelo debe *calcular* sobre los datos vía tools, no "recordar" texto |
| Integración LLM | *(actualizado)* cliente `httpx` único contra la API compatible con OpenAI de Gemini/Groq/OpenRouter (`back/app/llm/`) | Una sola interfaz para varios proveedores; cambiar o encadenar = configuración (`LLM_CHAIN`) |
| Deploy | **AWS** *(actualizado 2026-12-17)*: back en Lambda (contenedor) + Function URL; front en S3 + CloudFront | Free tier permanente (Lambda 1M invocaciones/mes, CloudFront 1 TB/mes); todo en una sola nube; script reproducible `infra/deploy_aws.sh` |

### 1.1 Estrategia LLM con costo cero

**Restricción:** no hay presupuesto, así que solo se usan free tiers. Son limitados y cambian seguido: a dic-2026 hay reportes de ~20 req/día en Gemini Flash (más en Flash-Lite) y de Groq bajando a ~100 req/día. **Verificar los límites reales en AI Studio y en la Groq Console antes de elegir.**

Diseño para que la demo **nunca se caiga** por cuota:

1. **Proveedor primario:** Gemini Flash-Lite o Flash (free tier de AI Studio, sin tarjeta, soporta function calling).
2. **Fallback automático:** si responde 429 o error → Groq (modelo open-weight con tool use, p. ej. `gpt-oss` o Llama) → OpenRouter (modelos `:free`). Se implementa con un `try/catch` en cadena sobre el mismo `streamText` del AI SDK.
3. **Modo sin LLM (último recurso):** un *router de intenciones* determinista (palabras clave + fechas parseadas) que llama directo a las mismas tools y responde con plantillas. Cubre las preguntas típicas (pico, mínimo, incidentes, día X, comparar días). El chat muestra un badge "modo offline".
4. **Ahorro de cuota:**
   - Respuestas **pre-calculadas/cacheadas** para las preguntas sugeridas (los clics en sugerencias no gastan requests).
   - Caché en memoria por pregunta normalizada.
   - Máximo ~2 llamadas al LLM por pregunta (tool call → respuesta final), `maxSteps` acotado, prompts cortos.
   - Contexto compacto: el system prompt lleva un resumen de ~1–2 KB (KPIs + incidentes), nunca la serie cruda.
5. **Protección:** rate limit por IP en `/api/chat` (p. ej. 10 preguntas/10 min) para que nadie agote la cuota diaria; keys solo en el servidor.
6. **Desarrollo local:** opcionalmente **Ollama** (modelo local con tool calling) para iterar sin gastar cuota del free tier.

Tener varios proveedores detrás de una interfaz común es también un buen punto para la presentación: se ve como una decisión de ingeniería, no como un parche.

---

## 2. Arquitectura

```
CSV (201) ──► scripts/etl.py ──► public/data/
                                   ├─ series_10s.json     (67k puntos, limpia)
                                   ├─ series_1m.json      (agregado 1 min para el gráfico)
                                   ├─ daily_stats.json    (min/max/mean/mediana por día)
                                   ├─ hourly_profile.json (perfil por día × hora → heatmap/baseline)
                                   ├─ incidents.json      (incidentes + cierres programados)
                                   └─ gaps.json           (huecos de datos)

Next.js
 ├─ app/page.tsx              → Dashboard (lee JSON estáticos)
 ├─ app/api/chat/route.ts     → Chatbot: LLM gratuito + tools (cadena de fallback)
 ├─ lib/llm/providers.ts      → Gemini → Groq → OpenRouter (free tiers)
 ├─ lib/llm/offline-router.ts → Respuestas deterministas si no hay cuota
 └─ lib/analytics.ts          → Funciones puras sobre la serie (las usan el dashboard Y las tools)
```

**Decisión clave:** las mismas funciones de `lib/analytics.ts` alimentan el dashboard y las tools del chatbot → **el bot nunca contradice lo que muestra la pantalla**.

---

## 3. Fases

### Fase 1 — ETL y análisis (Python)
- [ ] `scripts/etl.py`: leer `*.csv` (ignorar `__MACOSX`), parsear headers `"Sun Feb 01 2026 07:00:10 GMT-0500 ..."` → datetime (America/Bogota)
- [ ] Melt a formato largo, deduplicar por timestamp, ordenar
- [ ] Detectar huecos (> 10 s entre puntos) → `gaps.json`; tratar ceros de borde como artefactos
- [ ] Agregados: diario, día × hora, serie a 1 min
- [ ] **Línea base**: mediana del mismo minuto del día en los otros días
- [ ] **Detector de incidentes**: caída ≥ 25 % vs. línea base (o vs. 5 min antes) sostenida ≥ 2 min; severidad, duración, mínimo, "tienda-minutos perdidos"
- [ ] **Clasificador de cierres programados**: caídas que se repiten a la misma hora en ≥ 5 días → `type: "scheduled"`
- [ ] Validar contra lo ya observado (incidente 10-feb 15:24, pico 6,198M el 6-feb 16:01, etc.)
- [ ] Notebook/README corto que documente cada decisión de limpieza

### Fase 2 — Scaffold y diseño
- [ ] `create-next-app` (TS, Tailwind, App Router), repo en GitHub, deploy inicial en Vercel (deploy temprano = menos sorpresas)
- [ ] Sistema visual Liquid Glass: tokens de color (acento naranja cálido, tema claro/oscuro), fondo con gradiente/blur que justifique el vidrio, tipografía
- [ ] Reglas: vidrio solo en la capa de navegación/controles (header, filtros, chat flotante); **los gráficos van sobre superficies legibles**, no sobre vidrio transparente; fallback para `prefers-reduced-transparency`

### Fase 3 — Dashboard
- [ ] **Header**: título, rango de fechas, estado de la data (última actualización, % cobertura)
- [ ] **KPIs**: pico máximo (valor + fecha), promedio en horas pico, # incidentes, minutos degradados, disponibilidad vs. baseline (%)
- [ ] **Serie de tiempo** principal con `dataZoom`, bandas grises para huecos, bandas rojas para incidentes, línea de baseline punteada
- [ ] **Heatmap día × hora** (ver el ritmo diario y anomalías de un vistazo)
- [ ] **Comparativa por día** (barras: mediana tarde / pico) — muestra lun/dom bajos vs. mar–vie altos
- [ ] **Tabla de incidentes** (inicio, fin, duración, caída %, tipo) — click → hace zoom en el gráfico
- [ ] **Filtros**: rango de fechas, día de la semana, franja horaria, toggle "ocultar cierres programados"
- [ ] Responsive (móvil usable), estados de carga, accesibilidad (contraste, teclado)

### Fase 4 — Chatbot semántico
- [ ] UI: panel/burbuja flotante (vidrio), streaming de respuesta, preguntas sugeridas ("¿Cuál fue la peor caída?", "Compara el lunes con el viernes", "¿Qué pasó el 10 de febrero a las 3pm?")
- [ ] Crear API keys gratuitas: Google AI Studio (Gemini), Groq y OpenRouter. Revisar los límites vigentes de cada una
- [ ] `lib/llm/providers.ts`: cadena Gemini → Groq → OpenRouter con detección de 429/timeout
- [ ] `app/api/chat/route.ts` con el LLM + tools:
  - `get_summary()` → rango, cobertura, KPIs globales
  - `get_stats(start, end)` → min/max/mean/mediana en un rango
  - `get_value_at(timestamp)` → valor más cercano (+ aviso si cae en hueco)
  - `get_daily_stats(date?)` · `get_hourly_profile(day_of_week?, hour?)`
  - `list_incidents(min_drop?, type?)` · `compare_periods(a, b)`
  - `get_data_gaps()`
- [ ] System prompt: contexto del negocio (Rappi, disponibilidad), definición de la métrica + supuestos, zona horaria, "responde solo con datos de las tools; si no hay datos, dilo"
- [ ] **Bonus**: el bot puede devolver una acción `focus_chart(start, end)` para que el dashboard haga zoom a lo que está explicando
- [ ] `lib/llm/offline-router.ts`: modo sin LLM con intenciones básicas (pico, mínimo, día X, incidentes, comparar, huecos)
- [ ] Respuestas cacheadas para las preguntas sugeridas
- [ ] Guardrails: rate limit por IP, `maxOutputTokens` acotado, keys solo en el servidor (`GOOGLE_GENERATIVE_AI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` en Vercel)
- [ ] Indicador en la UI del proveedor que respondió (Gemini / Groq / OpenRouter / offline): transparencia y buen material para la demo
- [ ] Set de 10–15 preguntas de prueba con respuesta esperada (verificadas con el ETL) → mini-eval. Correrla **una vez por proveedor** para mostrar que todos usan bien las tools (no gastarla repetidamente)
- [ ] Nota: los modelos gratuitos pequeños fallan más con tool calling → tools con pocos parámetros, nombres claros, fechas en ISO y validación con `zod`

**Por qué tools y no RAG:** RAG (embeddings + búsqueda) sirve para texto; aquí las preguntas son numéricas ("¿máximo?", "¿cuánto duró?"). Con tools el LLM entiende la pregunta en lenguaje natural (lo "semántico") y delega el cálculo a código determinista → respuestas exactas y verificables, sin alucinar números.

### Fase 5 — Calidad y deploy
- [ ] Tests unitarios de `lib/analytics.ts` (vitest) con casos conocidos
- [ ] Correr la mini-eval del chatbot
- [ ] Lighthouse (performance/accesibilidad), prueba en móvil
- [ ] README: cómo correr, arquitectura, decisiones, supuestos sobre la data, capturas
- [ ] Deploy final en Vercel + verificar variables de entorno

### Fase 6 — Presentación
- [ ] Problema y hallazgos de la data (incluye el supuesto sobre la métrica)
- [ ] Demo: dashboard + 3 preguntas al chatbot (una de ellas el incidente del 10-feb)
- [ ] **Herramientas de AI usadas, cómo y por qué:**
  - **Claude Code** (herramienta de desarrollo) — exploración de datos, ETL, scaffold, componentes; skills de diseño Liquid Glass para la UI
  - **LLMs gratuitos (Gemini / Groq / OpenRouter) con tool use** — motor del chatbot: por qué tools > RAG, por qué varios proveedores con fallback y modo offline (restricción de $0 y cuotas pequeñas)
  - Qué validé a mano (cifras del ETL vs. dashboard vs. bot) y qué decisiones tomé yo
- [ ] Limitaciones y siguientes pasos (datos por tienda/ciudad, alertas en tiempo real, forecasting de la curva diaria)

---

## 4. Estructura del repo

```
rappi-availability/
├─ data/raw/                 # CSV originales (o instrucciones para descargarlos)
├─ scripts/etl.py
├─ public/data/*.json        # output del ETL
├─ app/
│  ├─ page.tsx
│  ├─ api/chat/route.ts
│  └─ components/ (KpiCards, TimeSeriesChart, Heatmap, DailyBars, IncidentsTable, Filters, ChatPanel)
├─ lib/ (analytics.ts, tools.ts, types.ts)
├─ tests/
├─ README.md
└─ PLAN.md
```

---

## 5. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Malinterpretar la métrica | Declarar el supuesto explícitamente en UI y presentación |
| El bot inventa números | Tools deterministas + instrucción de no responder sin tool + mini-eval |
| Gráfico lento con 67k puntos | Serie a 1 min por defecto; 10 s solo al hacer zoom |
| Vidrio que arruina la legibilidad | Vidrio solo en navegación/controles; fallback opaco |
| Se agota la cuota gratuita durante la revisión | Cadena de fallback entre 3 proveedores + modo offline determinista + caché + rate limit por IP |
| El free tier cambia o desaparece | Proveedores intercambiables vía AI SDK (cambiar = variable de entorno); el modo offline no depende de terceros |
| Modelo gratuito pequeño usa mal las tools | Tools simples con schemas `zod`, validación, reintento con el siguiente proveedor, mini-eval |
| Exponer las API keys | Solo en el servidor (variables de entorno de Vercel), nunca en el cliente |
| Zona horaria | Todo en America/Bogota (GMT-5), indicado en la UI |

---

## 6. Orden de trabajo sugerido

1. ETL + validar cifras → 2. Scaffold + deploy vacío → 3. Dashboard (serie → KPIs → incidentes → heatmap → filtros) → 4. Chatbot con tools → 5. Pulido visual Liquid Glass → 6. Tests + README → 7. Presentación → 8. Enviar correo.
