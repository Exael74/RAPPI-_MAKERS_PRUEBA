// Chat: request, normalización de la respuesta, errores y streaming. API base desde config.js (window.__API_BASE__).
import { test } from "node:test";
import assert from "node:assert/strict";
import { json, loadApi, net } from "./_env.js";

const api = await loadApi("", { apiBase: "https://x.lambda-url.us-east-1.on.aws/" });

test("API_BASE desde window.__API_BASE__ (config.js de producción)", () => {
  assert.equal(api.API_BASE, "https://x.lambda-url.us-east-1.on.aws");
});

test("respuesta JSON normalizada", async () => {
  net.routes = (url, init) => {
    assert.equal(url, "https://x.lambda-url.us-east-1.on.aws/api/chat");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { messages: [{ role: "user", content: "pico?" }] });
    return json({ message: { content: "6.198.472" }, provider: "gemini" });
  };
  const r = await api.sendChat([{ role: "user", content: "pico?" }]);
  assert.equal(r.content, "6.198.472");
  assert.deepEqual([r.actions, r.tools_used, r.fallbacks], [[], [], []]);
  assert.equal(r.provider, "gemini");

  net.routes = () => json({ content: "ok", actions: [{ type: "focus_chart" }], tools_used: ["get_stats"], fallbacks: ["x"] });
  const full = await api.sendChat([]);
  assert.deepEqual([full.actions.length, full.tools_used, full.fallbacks], [1, ["get_stats"], ["x"]]);
  net.routes = () => json({ reply: "alt" });
  assert.equal((await api.sendChat([])).content, "alt");
  net.routes = () => json({});
  assert.equal((await api.sendChat([])).content, "");
});

test("errores → mensajes para el usuario", async () => {
  const cases = [
    [() => json({ detail: "Demasiadas preguntas seguidas." }, 429), api.ChatRateLimitError, "Demasiadas preguntas seguidas."],
    [() => new Response("x", { status: 429 }), api.ChatRateLimitError, "Demasiadas preguntas seguidas. Espera un momento."],
    [() => json({ detail: "messages: vacío" }, 400), api.ChatInputError, "messages: vacío"],
    [() => json({ detail: ["raro"] }, 422), api.ChatInputError, "La pregunta no es válida."],
    [() => json({}, 501), api.ChatUnavailableError, "El asistente no está disponible"],
    [() => json({}, 500), Error, "HTTP 500"],
  ];
  for (const [resp, Err, msg] of cases) {
    net.routes = resp;
    await assert.rejects(api.sendChat([]), (e) => e instanceof Err && e.message === msg);
  }
  net.routes = () => { throw new TypeError("Failed to fetch"); };
  await assert.rejects(api.sendChat([]), (e) => e instanceof api.ChatUnavailableError && e.reason === "network");
  net.routes = () => { const e = new Error("abort"); e.name = "AbortError"; throw e; };
  await assert.rejects(api.sendChat([]), { name: "AbortError" });
});

test("streaming SSE y texto plano", async () => {
  const sse = [
    'data: {"delta":"Hola "}\n\n',
    'event: x\ndata: {"action":{"type":"focus_chart","start":"a","end":"b"}}\n\ndata: texto-plano\n\n',
    "data: [DONE]\n\n",
  ];
  net.routes = () => new Response(new ReadableStream({
    start(c) { sse.forEach((s) => c.enqueue(new TextEncoder().encode(s))); c.close(); },
  }), { headers: { "content-type": "text/event-stream" } });
  const tokens = [];
  const r = await api.sendChat([], { onToken: (t) => tokens.push(t) });
  assert.equal(r.content, "Hola texto-plano");
  assert.deepEqual(tokens, ["Hola ", "texto-plano"]);
  assert.deepEqual(r.actions, [{ type: "focus_chart", start: "a", end: "b" }]);
  assert.equal(r.streamed, true);

  net.routes = () => new Response("solo texto", { headers: { "content-type": "text/plain" } });
  assert.equal((await api.sendChat([])).content, "solo texto");
});
