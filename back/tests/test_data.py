"""Validación del ETL y de la analítica contra hechos conocidos de los datos."""
import pandas as pd
import pytest

from app import analytics as A
from app import etl


@pytest.fixture(scope="session")
def ds():
    return A.get_dataset()


def T(s):
    return pd.Timestamp(s)


# ---------------------------------------------------------------- ETL
def test_etl_from_scratch_counts():
    df, meta = etl.build(use_cache=False)
    assert meta["files"] == 201
    assert len(df) == 67141
    assert df["ts"].is_unique and df["ts"].is_monotonic_increasing
    assert meta["conflicting_timestamps"] == 0


def test_range(ds):
    assert ds.start == T("2026-02-01 06:11:20")
    assert ds.end == T("2026-02-11 15:00:00")


def test_peak(ds):
    s = A.summary(ds)
    assert s["kpis"]["peak"] == {"value": 6198472, "ts": "2026-02-06T16:01:10-05:00"}


def test_edge_zeros_invalid(ds):
    zeros = ds.df[ds.df["value"] == 0]
    assert len(zeros) == 6
    assert not zeros["valid"].any()
    assert (ds.s10 > 0).all()


def test_timestamp_parsing():
    ts = etl.parse_header_ts("Tue Feb 10 2026 15:24:00 GMT-0500 (hora estándar de Colombia)")
    assert ts == T("2026-02-10 15:24:00")


# ---------------------------------------------------------------- huecos
def test_gaps(ds):
    gaps = ds.gaps
    missing = [g for g in gaps if g["kind"] == "missing"]
    nightly = [g for g in gaps if g["kind"] == "nightly"]
    assert len(nightly) == 10
    # falta la hora 2026-02-08 19:00-19:59
    big = [g for g in missing if g["start"] == T("2026-02-08 19:00:00")]
    assert big and big[0]["end"] == T("2026-02-08 19:59:40")
    starts = {g["start"].strftime("%m-%d %H:%M") for g in missing}
    for s in ["02-02 23:00", "02-03 07:00", "02-06 08:00", "02-09 08:00", "02-09 19:00", "02-10 08:00"]:
        assert s in starts


# ---------------------------------------------------------------- incidentes
KNOWN = [
    # (inicio aprox, fin aprox, drop mínimo, drop máximo)
    ("2026-02-10 15:24", "2026-02-10 16:40", 65, 78),
    ("2026-02-08 18:31", "2026-02-08 18:41", 40, 52),
    ("2026-02-05 21:09", "2026-02-05 21:13", 28, 40),
]


@pytest.mark.parametrize("start,end,dmin,dmax", KNOWN)
def test_known_incidents_detected(ds, start, end, dmin, dmax):
    tol = pd.Timedelta(minutes=4)
    match = [e for e in ds.incidents
             if abs(e["start"] - T(start)) <= tol and abs(e["end"] - T(end)) <= tol]
    assert len(match) == 1, f"no se detectó el incidente {start}"
    assert dmin <= match[0]["drop_pct"] <= dmax


def test_exactly_known_incidents(ds):
    assert len(ds.incidents) == 3
    main = max(ds.incidents, key=lambda e: e["lost_store_minutes"])
    assert main["id"].startswith("inc-2026-02-10")
    assert main["severity"] == "critical"
    assert 70 <= main["duration_min"] <= 85


def test_monday_low_day_not_incident(ds):
    assert not any(e["start"].date() == T("2026-02-02").date() for e in ds.incidents)


def test_scheduled_closures(ds):
    sched = ds.scheduled
    for hhmm in ("23:05", "23:35"):
        h, m = map(int, hhmm.split(":"))
        covering = {e["start"].date() for e in sched
                    if e["start"].hour == h and e["start"].minute <= m <= e["end"].minute + 1}
        assert len(covering) >= 8, hhmm  # >= 8 de 10 noches (algunas caen en huecos de datos)
    # apagado de medianoche
    midnight = [e for e in sched if e["drop_pct"] > 90]
    assert len(midnight) >= 8
    # ningún incidente cae en las ventanas de cierre nocturno
    for e in ds.incidents:
        assert not (e["start"].hour == 23 or e["start"].hour == 0)


def test_feb9_oscillation_is_anomaly_not_incident(ds):
    t = T("2026-02-09 20:40:30")
    assert not any(e["start"] <= t <= e["end"] for e in ds.incidents)
    assert any(e["start"] <= t <= e["end"] for e in ds.anomalies)


def test_baseline_leave_one_out(ds):
    # la baseline del 10-feb 15:40 no debe incluir el propio incidente -> ~5,6M
    b = ds.baseline[T("2026-02-10 15:40")]
    assert 5.0e6 < b < 6.0e6


# ---------------------------------------------------------------- consultas
def test_series_nulls_in_gaps(ds):
    r = A.series(ds, "2026-02-08T18:50", "2026-02-08T20:10", "1m", baseline=True)
    pts = dict(r["points"])
    assert pts["2026-02-08T19:30:00-05:00"] is None
    assert pts["2026-02-08T18:55:00-05:00"] is not None
    assert len(r["baseline"]) == len(r["points"])


def test_series_auto_resolution(ds):
    r = A.series(ds)
    assert r["resolution"] == "5m"
    assert len(r["points"]) <= 5000


def test_value_at(ds):
    r = A.value_at(ds, "2026-02-06T16:01:12-05:00")
    assert r["ts"] == "2026-02-06T16:01:10-05:00" and r["value"] == 6198472 and not r["in_gap"]
    g = A.value_at(ds, "2026-02-08T19:30:00")
    assert g["in_gap"] and g["value"] is None


def test_parse_ts_offsets():
    assert A.parse_ts("2026-02-10T20:24:00Z") == T("2026-02-10 15:24:00")
    assert A.parse_ts("2026-02-10", end_of_day=True) == T("2026-02-10 23:59:59")
    with pytest.raises(ValueError):
        A.parse_ts("no-es-fecha")


def test_compare(ds):
    r = A.compare_periods(ds, "2026-02-02", "2026-02-02", "2026-02-03", "2026-02-03")
    assert r["diff"]["mean"] == r["b"]["mean"] - r["a"]["mean"]
