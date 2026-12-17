"""Modelos Pydantic de respuesta (documentan el contrato en /docs).

Todos permiten campos extra (``extra="allow"``): el contrato garantiza los campos listados y
puede añadir otros sin romper a los clientes.
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict

Ts = str  # ISO 8601 con offset -05:00
Num = Optional[float]


class _Open(BaseModel):
    model_config = ConfigDict(extra="allow")


class Health(_Open):
    status: str
    points: int


class Metric(_Open):
    name: str
    label: str
    description: str
    interval_seconds: int
    timezone: str


class Range(_Open):
    start: Ts
    end: Ts


class Coverage(_Open):
    points: int
    expected_points: int
    pct: float
    gaps_count: int
    missing_minutes: float


class Peak(_Open):
    value: float
    ts: Ts


class Kpis(_Open):
    peak: Peak
    avg_peak_hours: float
    peak_hours: str
    median_daily_peak: Num
    incidents_count: int
    degraded_minutes: float
    lost_store_minutes: float
    availability_vs_baseline_pct: float


class Summary(_Open):
    metric: Metric
    range: Range
    coverage: Coverage
    kpis: Kpis


class Series(_Open):
    resolution: Literal["10s", "1m", "5m", "15m", "1h"]
    points: list[tuple[Ts, Num]]
    baseline: Optional[list[tuple[Ts, Num]]] = None


class DailyRow(_Open):
    date: str
    weekday: str
    min: float
    max: float
    mean: float
    median_afternoon: Num
    peak_ts: Ts
    coverage_pct: float
    is_partial: bool
    incidents: int


class Heatmap(_Open):
    days: list[str]
    hours: list[int]
    cells: list[tuple[int, int, Num]]


class HourlyRow(_Open):
    hour: int
    mean: Num
    median: Num
    p10: Num
    p90: Num


class Event(_Open):
    id: str
    type: Literal["incident", "scheduled", "anomaly"]
    start: Ts
    end: Ts
    duration_min: float
    baseline_value: float
    min_value: float
    min_ts: Ts
    drop_pct: float
    severity: Literal["critical", "high", "medium", "low"]
    lost_store_minutes: float
    description: str


class Gap(_Open):
    start: Ts
    end: Ts
    duration_min: float
    kind: Literal["nightly", "missing"]


class ValueAt(_Open):
    ts: Ts
    value: Num
    in_gap: bool
    baseline: Num


class Stats(_Open):
    start: Ts
    end: Ts
    min: Num
    min_ts: Optional[Ts]
    max: Num
    max_ts: Optional[Ts]
    mean: Num
    median: Num
    points: int
    coverage_pct: float


class Compare(_Open):
    a: Stats
    b: Stats
    diff: dict[str, Num]
    diff_pct: dict[str, Num]


class ErrorDetail(_Open):
    detail: str
