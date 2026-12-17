"""Todas las tools del chatbot y todas las intenciones del router offline."""
import json

import pytest

from app import analytics as A
from app.llm import offline, tools


@pytest.fixture(scope="module")
def ds():
    return A.get_dataset()


def run(ds, name, **args):
    actions = []
    return json.loads(tools.run_tool(ds, name, args, actions)), actions


# ------------------------------------------------------------------ tools
def test_schemas_cover_all_tools():
    assert tools.TOOL_NAMES == {"get_stats", "get_value_at", "get_daily_stats", "get_hourly_profile",
                                "list_incidents", "compare_periods", "get_data_gaps", "focus_chart"}


def test_get_stats(ds):
    out, _ = run(ds, "get_stats", start="2026-02-06", end="2026-02-06")
    assert out["max"] == 6198472 and out["max_ts"].startswith("2026-02-06T16:01:10")


def test_get_daily_stats_all_one_and_missing(ds):
    rows, _ = run(ds, "get_daily_stats")
    assert len(rows) == 11 and set(rows[0]) >= {"date", "max", "median_afternoon", "incidents"}
    one, _ = run(ds, "get_daily_stats", date="2026-02-10")
    assert one["incidents"] == 1
    miss, _ = run(ds, "get_daily_stats", date="2026-03-01")
    assert "error" in miss and len(miss["dias_disponibles"]) == 11


def test_get_hourly_profile(ds):
    out, _ = run(ds, "get_hourly_profile", weekday="domingo")
    assert out["weekday"] == "domingo" and "3" not in out["por_hora"]  # 01–05 sin datos
    assert max(out["por_hora"], key=out["por_hora"].get) in {"15", "16", "17"}


def test_list_incidents_variants(ds):
    inc, _ = run(ds, "list_incidents")
    assert [e["id"] for e in inc["eventos"]] == ["inc-2026-02-05-2108", "inc-2026-02-08-1831", "inc-2026-02-10-1524"]
    assert "cierres_programados" not in inc
    sch, _ = run(ds, "list_incidents", type="scheduled")
    assert sch["total_cierres_programados"] == 28 and sch["eventos"] == []
    assert [g["hora_tipica"] for g in sch["cierres_programados"]] == ["23:00", "23:30", "23:59"]
    allv, _ = run(ds, "list_incidents", type="all", start="2026-02-10", end="2026-02-10")
    assert {e["type"] for e in allv["eventos"]} <= {"incident", "anomaly"} and allv["total_cierres_programados"] >= 1


def test_compare_periods(ds):
    out, _ = run(ds, "compare_periods", a_start="2026-02-09", a_end="2026-02-09",
                 b_start="2026-02-06", b_end="2026-02-06")
    assert out["diff_pct"]["max"] > 0 and set(out["a"]) >= {"mean", "max", "max_ts"}


def test_get_data_gaps(ds):
    out, _ = run(ds, "get_data_gaps")
    assert any(g["start"].startswith("2026-02-08T19:00") for g in out)
    assert {g["kind"] for g in out} == {"nightly", "missing"}


@pytest.mark.parametrize("args", [{}, {"start": "2026-02-10T15:00", "end": "2026-02-10T14:00"}])
def test_focus_chart_invalid(ds, args):
    out, actions = run(ds, "focus_chart", **args)
    assert "error" in out and actions == []


def test_unknown_tool_and_bad_args(ds):
    out, _ = run(ds, "nope")
    assert "desconocida" in out["error"]
    out, _ = run(ds, "get_daily_stats", date=None)  # None se filtra en parse_args, aquí llega directo
    assert isinstance(out, list)


def test_parse_args_and_rounding():
    assert tools.parse_args("get_stats", {"start": "a", "otro": 1}) == {"start": "a"}
    assert tools.parse_args("get_stats", "[1,2]") == {}
    assert tools.parse_args("get_stats", None) == {}
    assert tools._r({"a": 1234.56, "b": [0.123, 5]}) == {"a": 1235, "b": [0.1, 5]}


# ------------------------------------------------------------------ router offline
@pytest.mark.parametrize("q,expect,has_focus", [
    ("compara el 6 de febrero con el 9 de febrero", "Comparativa", False),
    ("¿qué pasó el 10 de febrero?", "Incidentes", True),
    ("¿cómo estuvo el 7 de febrero?", "Sin incidentes", True),
    ("el 10 de febrero a las 16:00", "incidente activo", True),
    ("el 3 de febrero a las 3 am", "No hay datos", True),
    ("10/02 a las 15", "15:00", True),
    ("el 10 feb 15h", "15:00", True),
    ("¿a qué hora hay más tiendas los domingos?", "La hora con más", False),
    ("¿cuántos cierres programados hay por la noche?", "28 cierres", False),
    ("¿qué día fue el más bajo?", "más bajo", False),
    ("¿qué día tuvo más tiendas?", "más alto", False),
    ("¿cuál es el promedio de disponibilidad?", "disponibilidad", False),
    ("¿cuál es la capital de Francia?", "Puedo responder", False),
])
def test_offline_intents(ds, q, expect, has_focus):
    txt, actions = offline.answer(ds, q)
    assert expect in txt
    assert bool(actions) == has_focus
    for a in actions:
        assert a["type"] == "focus_chart" and a["start"] < a["end"]


def test_offline_helpers():
    assert offline._n(6198472) == "6.198.472" and offline._n(None) == "—"
    assert offline._m(5_200_000) == "5,20 M" and offline._m(None) == "—"
    assert offline._pct(96.25) == "96,2 %"
    assert offline._when("2026-02-10T15:24:00-05:00") == "mar 10 feb, 15:24"
    assert offline._hour("a las 3 p.m.") == (15, 0) and offline._hour("nada") is None
    assert offline._dates(offline._norm("el día 4")) == [4] and offline._dates("el 25 de febrero") == []
