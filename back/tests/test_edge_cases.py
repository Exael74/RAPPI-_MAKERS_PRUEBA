"""Casos borde: validaciones de la analítica, ETL (caché, CSV raros), config, Lambda y export estático."""
import json
import math
import os
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from app import analytics as A
from app import config, etl


@pytest.fixture(scope="module")
def ds():
    return A.get_dataset()


# ------------------------------------------------------------------ helpers de analítica
def test_fmt_ts_and_num():
    assert A.fmt_ts(None) is None and A.fmt_ts(float("nan")) is None and A.fmt_ts(pd.NaT) is None
    assert A.fmt_ts(pd.Timestamp("2026-02-10T20:24:00Z")) == "2026-02-10T15:24:00-05:00"
    assert A.num(None) is None and A.num("x") is None and A.num(math.inf) is None
    assert A.num(np.float64(3.0)) == 3 and isinstance(A.num(3.0), int)
    assert A.num(2.567, 1) == 2.6 and A.num(2.5, 0) == 2


def test_parse_ts_variants():
    assert A.parse_ts("") is None
    assert A.parse_ts("2026-02-10T20:00:00Z") == pd.Timestamp("2026-02-10T15:00:00")
    assert A.parse_ts("2026-02-10", end_of_day=True) == pd.Timestamp("2026-02-10T23:59:59")
    assert A.parse_ts("2026-02-10 15:00") == pd.Timestamp("2026-02-10T15:00")
    with pytest.raises(ValueError):
        A.parse_ts("ayer por la tarde")


@pytest.mark.parametrize("v,exp", [("Domingo", 6), ("miercoles", 2), ("friday", 4), ("0", 0), (None, None)])
def test_parse_weekday_ok(v, exp):
    assert A.parse_weekday(v) == exp


@pytest.mark.parametrize("v", ["9", "feriado"])
def test_parse_weekday_invalid(v):
    with pytest.raises(ValueError):
        A.parse_weekday(v)


def test_severity_levels():
    assert A._severity(70, 77) == "critical"
    assert A._severity(30, 40) == "high"
    assert A._severity(26, 5) == "medium"
    assert A._severity(10, 1) == "low"


# ------------------------------------------------------------------ validaciones
@pytest.mark.parametrize("call", [
    lambda d: A.list_gaps(d, "raro"),
    lambda d: A.list_incidents(d, "tsunami"),
    lambda d: A.list_incidents(d, "incident", min_drop=150),
    lambda d: A.series(d, resolution="2s"),
    lambda d: A.series(d, resolution="10s", start="2026-01-01", end="2026-12-31"),  # demasiados puntos
    lambda d: A.heatmap(d, "p99"),
    lambda d: A.value_at(d, ""),
    lambda d: A.compare_periods(d, "2026-02-01", "", "2026-02-02", "2026-02-02"),
])
def test_invalid_inputs_raise(ds, call):
    with pytest.raises(ValueError):
        call(ds)


def test_filters_and_gap_kinds(ds):
    assert all(g["kind"] == "nightly" for g in A.list_gaps(ds, "nightly"))
    big = A.list_incidents(ds, "incident", min_drop=60)
    assert [e["id"] for e in big] == ["inc-2026-02-10-1524"]
    assert A.list_incidents(ds, "all", start="2026-02-08", end="2026-02-08")
    assert A.list_incidents(ds, "incident", start="2026-02-11") == []


@pytest.mark.parametrize("res", ["10s", "1m", "5m", "1h"])
def test_series_with_baseline_each_resolution(ds, res):
    out = A.series(ds, "2026-02-10T15:00", "2026-02-10T16:00", res, baseline=True)
    assert out["resolution"] == res and len(out["baseline"]) == len(out["points"])


def test_series_auto_resolution(ds):
    assert A.series(ds, "2026-02-10T15:00", "2026-02-10T15:30")["resolution"] == "10s"
    assert A.series(ds)["resolution"] in {"5m", "15m"}


def test_value_at_gap_and_out_of_range(ds):
    night = A.value_at(ds, "2026-02-05T03:00")
    assert night["in_gap"] is True and night["value"] is None and "nearest" in night
    out = A.value_at(ds, "2026-03-01T12:00")
    assert out["in_gap"] is True


def test_stats_empty_range(ds):
    s = A.stats_range(ds, "2026-02-05T02:00", "2026-02-05T04:00")
    assert s["points"] == 0 and s["max"] is None


def test_compare_with_empty_period(ds):
    c = A.compare_periods(ds, "2026-02-05T02:00", "2026-02-05T04:00", "2026-02-06", "2026-02-06")
    assert c["diff"]["max"] is None and c["diff_pct"]["max"] is None


# ------------------------------------------------------------------ ETL
HDR = "Plot name,metric (sf_metric),Value Prefix,Value Suffix"


def _ts(minute):
    return f"Tue Feb 10 2026 15:{minute:02d}:00 GMT-0500 (hora estándar de Colombia)"


def _write(path: Path, cols, vals, metric="synthetic_monitoring_visible_stores"):
    path.write_text(f"{HDR},{','.join(cols)}\nNOW,{metric},,,{','.join(vals)}\n", encoding="utf-8")


def test_parse_header_ts_offsets():
    assert etl.parse_header_ts(_ts(5)) == pd.Timestamp("2026-02-10T15:05")
    utc = etl.parse_header_ts("Tue Feb 10 2026 20:05:00 GMT+0000 (UTC)")
    assert utc == pd.Timestamp("2026-02-10T15:05")  # se normaliza a UTC-5
    with pytest.raises(ValueError):
        etl.parse_header_ts("10/02/2026 15:05")


def test_read_file_short_and_other_metric(tmp_path, caplog):
    short = tmp_path / "AVAILABILITY-data (x).csv"
    short.write_text(HDR + "\n", encoding="utf-8")
    assert etl.read_file(short).empty
    other = tmp_path / "AVAILABILITY-data (y).csv"
    _write(other, [_ts(0), _ts(1)], ["5", ""], metric="otra_metrica")
    df = etl.read_file(other)
    assert len(df) == 2 and np.isnan(df["value"].iloc[1]) and "inesperada" in caplog.text


def test_load_raw_without_files(tmp_path):
    with pytest.raises(FileNotFoundError):
        etl.load_raw(tmp_path)


def test_build_cache_roundtrip_corrupt_and_unwritable(tmp_path, monkeypatch, caplog):
    data = tmp_path / "raw"
    data.mkdir()
    _write(data / "AVAILABILITY-data.csv", [_ts(m) for m in range(5)], ["100", "110", "120", "130", "140"])
    monkeypatch.setattr(config, "PROCESSED_DIR", tmp_path / "processed")
    df1, _ = etl.build(data, use_cache=True)
    cache = tmp_path / "processed" / "clean_series.pkl"
    assert cache.exists()
    df2, _ = etl.build(data, use_cache=True)  # desde caché
    pd.testing.assert_frame_equal(df1, df2)

    cache.write_bytes(b"basura")              # caché corrupta → recalcula
    df3, _ = etl.build(data, use_cache=True)
    assert "caché inválida" in caplog.text and len(df3) == len(df1)

    def boom(*a, **k):
        raise OSError("solo lectura")
    monkeypatch.setattr(etl.pd, "to_pickle", boom)  # p. ej. Lambda: filesystem de solo lectura
    cache.unlink()
    df4, _ = etl.build(data, use_cache=True)
    assert "no se pudo escribir" in caplog.text and len(df4) == len(df1)


# ------------------------------------------------------------------ config, Lambda, export
def test_load_dotenv(tmp_path, monkeypatch):
    env = tmp_path / ".env"
    env.write_text("# comentario\n\nX_A=1\nX_B=\"dos\"\nSIN_IGUAL\nX_PRE=nuevo\n", encoding="utf-8")
    monkeypatch.delenv("X_A", raising=False)
    monkeypatch.delenv("X_B", raising=False)
    monkeypatch.setenv("X_PRE", "previo")
    config._load_dotenv(env)
    assert os.environ["X_A"] == "1" and os.environ["X_B"] == "dos"
    assert os.environ["X_PRE"] == "previo"  # no pisa variables ya definidas
    config._load_dotenv(tmp_path / "no-existe.env")
    for k in ("X_A", "X_B"):
        monkeypatch.delenv(k)


def test_lambda_handler_function_url_event():
    from app.lambda_handler import handler

    event = {"version": "2.0", "routeKey": "$default", "rawPath": "/api/health", "rawQueryString": "",
             "headers": {"host": "x.lambda-url.us-east-1.on.aws"},
             "requestContext": {"http": {"method": "GET", "path": "/api/health", "sourceIp": "1.2.3.4",
                                         "protocol": "HTTP/1.1"}, "domainName": "x.lambda-url.us-east-1.on.aws",
                                "stage": "$default"},
             "isBase64Encoded": False}

    class Ctx:
        aws_request_id = "test"

    resp = handler(event, Ctx())
    assert resp["statusCode"] == 200 and json.loads(resp["body"])["points"] == 67141


def test_export_static(tmp_path, monkeypatch, capsys):
    import importlib.util
    spec = importlib.util.spec_from_file_location("export_static", Path(__file__).parent.parent / "scripts" / "export_static.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    out = tmp_path / "data" / "processed"
    monkeypatch.setattr(config, "PROCESSED_DIR", out)
    mod.main()
    files = {p.name for p in out.glob("*.json")}
    assert {"summary.json", "incidents.json", "series_5m.json", "hourly_profile_6.json"} <= files
    assert json.loads((out / "health.json").read_text(encoding="utf-8"))["points"] == 67141
