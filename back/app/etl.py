"""ETL: CSV ancho (1 columna por timestamp) -> DataFrame largo limpio.

Salida: DataFrame con columnas
    ts     datetime64 (naive, hora local America/Bogota, UTC-5 sin DST)
    value  float (NaN si vacío)
    valid  bool  (False para vacíos y ceros-artefacto en bordes de hueco)
ordenado por ts y con ts único.
"""
from __future__ import annotations

import csv
import logging
import re
from pathlib import Path

import numpy as np
import pandas as pd

from . import config

log = logging.getLogger(__name__)

FILE_GLOB = "AVAILABILITY-data*.csv"
_MONTHS = {m: i for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], 1)}
# "Sun Feb 01 2026 07:00:10 GMT-0500 (hora estándar de Colombia)"
_TS_RE = re.compile(
    r"^\w{3} (\w{3}) (\d{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT([+-])(\d{2})(\d{2})")
_LOCAL_OFFSET_MIN = -5 * 60
GAP_THRESHOLD_S = 60  # separación > 60 s entre puntos consecutivos = hueco


def parse_header_ts(s: str) -> pd.Timestamp:
    """Convierte el encabezado de columna a Timestamp naive en hora local (UTC-5)."""
    m = _TS_RE.match(s.strip())
    if not m:
        raise ValueError(f"timestamp no reconocido: {s!r}")
    mon, day, year, hh, mm, ss, sign, oh, om = m.groups()
    ts = pd.Timestamp(int(year), _MONTHS[mon], int(day), int(hh), int(mm), int(ss))
    off = (int(oh) * 60 + int(om)) * (1 if sign == "+" else -1)
    if off != _LOCAL_OFFSET_MIN:  # normaliza a UTC-5 si algún archivo viniera con otro offset
        ts = ts - pd.Timedelta(minutes=off) + pd.Timedelta(minutes=_LOCAL_OFFSET_MIN)
    return ts


def list_files(data_dir: Path) -> list[Path]:
    # Solo nivel superior: ignora __MACOSX/ y subcarpetas.
    return sorted(p for p in Path(data_dir).glob(FILE_GLOB) if p.is_file())


def read_file(path: Path) -> pd.DataFrame:
    with open(path, encoding="utf-8-sig", newline="") as fh:
        rows = list(csv.reader(fh))
    if len(rows) < 2:
        return pd.DataFrame(columns=["ts", "value"])
    header, values = rows[0], rows[1]
    out_ts, out_val = [], []
    metric = values[1].strip() if len(values) > 1 else ""
    if metric and metric != config.METRIC_NAME:
        log.warning("%s: métrica inesperada %s", path.name, metric)
    for col, raw in zip(header[4:], values[4:]):
        out_ts.append(parse_header_ts(col))
        raw = raw.strip()
        out_val.append(float(raw) if raw else np.nan)
    return pd.DataFrame({"ts": out_ts, "value": out_val})


def load_raw(data_dir: Path) -> tuple[pd.DataFrame, dict]:
    files = list_files(data_dir)
    if not files:
        raise FileNotFoundError(f"No hay archivos {FILE_GLOB} en {data_dir}")
    frames = [read_file(p) for p in files]
    raw = pd.concat(frames, ignore_index=True)
    n_raw = len(raw)
    # Conflictos: mismo ts con valores distintos (no debería ocurrir).
    nunique = raw.dropna().groupby("ts")["value"].nunique()
    conflicts = int((nunique > 1).sum())
    # Dedup: preferir valor no nulo.
    raw = raw.sort_values(["ts", "value"], na_position="last")
    df = raw.drop_duplicates("ts", keep="first").sort_values("ts").reset_index(drop=True)
    meta = {"files": len(files), "raw_points": n_raw, "duplicates_removed": n_raw - len(df),
            "conflicting_timestamps": conflicts}
    return df, meta


def clean(df: pd.DataFrame) -> tuple[pd.DataFrame, dict]:
    """Marca puntos inválidos: vacíos y ceros en borde de hueco (artefactos de arranque/parada)."""
    df = df.copy()
    dt_prev = df["ts"].diff().dt.total_seconds()
    dt_next = (-df["ts"].diff(-1)).dt.total_seconds()
    at_gap_edge = (dt_prev.isna() | (dt_prev > GAP_THRESHOLD_S) |
                   dt_next.isna() | (dt_next > GAP_THRESHOLD_S))
    # Un cero dentro de un tramo de ceros pegado a un borde también es artefacto.
    is_zero = df["value"].fillna(-1) <= 0
    zero_run = (is_zero != is_zero.shift()).cumsum()
    run_touches_edge = at_gap_edge.groupby(zero_run).transform("any")
    edge_zero = is_zero & run_touches_edge
    empty = df["value"].isna()
    df["valid"] = ~(empty | edge_zero)
    meta = {"empty_values": int(empty.sum()), "edge_zeros_excluded": int(edge_zero.sum()),
            "zeros_total": int(is_zero.sum()),
            "edge_zero_ts": [t.isoformat() for t in df.loc[edge_zero, "ts"]]}
    return df, meta


def build(data_dir: Path | None = None, use_cache: bool | None = None) -> tuple[pd.DataFrame, dict]:
    data_dir = Path(data_dir or config.DATA_DIR)
    use_cache = config.USE_CACHE if use_cache is None else use_cache
    files = list_files(data_dir)
    signature = f"{len(files)}:{sum(p.stat().st_size for p in files)}:{max((p.stat().st_mtime for p in files), default=0):.0f}"
    cache = config.PROCESSED_DIR / "clean_series.pkl"
    if use_cache and cache.exists():
        try:
            cached = pd.read_pickle(cache)
            if cached.get("signature") == signature:
                return cached["df"], cached["meta"]
        except Exception:  # caché corrupta / versión distinta -> recalcular
            log.warning("caché inválida, se recalcula")
    df, meta1 = load_raw(data_dir)
    df, meta2 = clean(df)
    meta = {**meta1, **meta2, "data_dir": str(data_dir)}
    if use_cache:
        try:
            cache.parent.mkdir(parents=True, exist_ok=True)
            pd.to_pickle({"signature": signature, "df": df, "meta": meta}, cache)
        except OSError:
            log.warning("no se pudo escribir la caché en %s", cache)
    return df, meta
