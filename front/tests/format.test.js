// Formatos es-CO y manejo de hora Colombia (UTC−5): funciones puras.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as F from "../js/format.js";

// Entre número y unidad va un espacio no separable (U+00A0) para que "5,2 M" no se parta.
const nb = (s) => s.replace(/(\d) (?=M\b|mil\b|%|s\b|min\b|h\b)/g, "$1 ");

const T = F.toWall("2026-02-10T15:24:05-05:00"); // martes 10 feb, 15:24:05 hora Colombia

test("toWall / toIso: ida y vuelta, otros offsets, fechas, Date y números", () => {
  assert.equal(F.toIso(T), "2026-02-10T15:24:05-05:00");
  assert.equal(F.toWall("2026-02-10T20:24:05Z"), T); // UTC → misma hora de pared
  assert.equal(F.toIso(F.toWall("2026-02-10")), "2026-02-10T00:00:00-05:00");
  assert.equal(F.toWall(T), T); // número: sin cambios
  assert.equal(F.toWall(new Date("2026-02-10T20:24:05Z")), T);
  assert.equal(F.toDateKey(T), "2026-02-10");
});

test("día de la semana (0 = lunes) y hora", () => {
  assert.equal(F.weekdayMon0(T), 1); // martes
  assert.equal(F.weekdayMon0(F.toWall("2026-02-08")), 6); // domingo
  assert.equal(F.hourOf(T), 15);
});

test("fechas legibles", () => {
  assert.equal(F.fmtTime(T), "15:24");
  assert.equal(F.fmtTime(T, true), "15:24:05");
  assert.equal(F.fmtDayShort(T), "mar 10");
  assert.equal(F.fmtDay(T), "mar 10 feb");
  assert.equal(F.fmtDayLong(T), "martes 10 de feb");
  assert.equal(F.fmtDateTime(T), "mar 10 feb, 15:24");
  assert.equal(F.weekdayName(T), "mar");
  assert.equal(F.weekdayName(T, true), "martes");
  assert.equal(F.fmtRange(F.toWall("2026-02-01"), F.toWall("2026-02-11")), "1–11 feb 2026");
  assert.equal(F.fmtRange(F.toWall("2026-01-30"), F.toWall("2026-02-02")), "30 ene – 2 feb 2026");
});

test("números es-CO", () => {
  assert.equal(F.fmtInt(6198472), "6.198.472");
  assert.equal(F.fmtInt(6198472.4), "6.198.472"); // la API a veces manda floats
  assert.equal(F.fmtCompact(5197901), nb("5,2 M"));
  assert.equal(F.fmtCompact(2_500_000_000), nb("2,5 mil M"));
  assert.equal(F.fmtCompact(13241), nb("13 mil"));
  assert.equal(F.fmtCompact(950), nb("950"));
  assert.equal(F.fmtMillions(5197901), nb("5,20 M"));
  assert.equal(F.fmtAxis(0), nb("0"));
  assert.equal(F.fmtAxis(2_000_000), nb("2 M"));
  assert.equal(F.fmtAxis(500_000), nb("500 mil"));
  assert.equal(F.fmtAxis(250), nb("250"));
  for (const fn of [F.fmtInt, F.fmtCompact, F.fmtMillions, F.fmtPct, F.fmtSignedPct]) {
    assert.equal(fn(null), "—");
    assert.equal(fn(NaN), "—");
  }
});

test("porcentajes con signo tipográfico", () => {
  assert.equal(F.fmtPct(96.25), nb("96,3 %"));
  assert.equal(F.fmtSignedPct(-72), nb("−72 %"));
  assert.equal(F.fmtSignedPct(3.24, 1), nb("+3,2 %"));
  assert.equal(F.fmtSignedPct(0), nb("0 %"));
  assert.equal(F.dropOf({ drop_pct: 72.3 }), -72.3); // la API da magnitud positiva
  assert.equal(F.dropOf({ drop_pct: -10 }), -10);
  assert.equal(F.dropOf(null), -0);
});

test("duraciones", () => {
  assert.equal(F.fmtDuration(null), nb("—"));
  assert.equal(F.fmtDuration(0.67), nb("40 s"));
  assert.equal(F.fmtDuration(7), nb("7 min"));
  assert.equal(F.fmtDuration(77), nb("1 h 17 min"));
  assert.equal(F.fmtDuration(120), nb("2 h"));
});

test("esc() neutraliza HTML de datos no confiables", () => {
  assert.equal(F.esc(`<img src=x onerror="a('b')">&`), "&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;");
  assert.equal(F.esc(null), "");
});

test("tablas de resolución coherentes", () => {
  assert.deepEqual(Object.keys(F.RES_MS), Object.keys(F.RES_LABEL));
  assert.equal(F.RES_MS["1h"], F.HOUR);
  assert.equal(F.DAY, 24 * F.HOUR);
});
