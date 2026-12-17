// Entorno de navegador mínimo para js/api.js: window, location y fetch simulados.
// Cada archivo *.test.js corre en su propio proceso, así que cada escenario carga api.js limpio.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const calls = [];
export const net = { routes: () => { throw new Error("sin ruta"); } };

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Prepara el entorno y carga api.js con la query dada (p. ej. "?api=http://api.test"). */
export async function loadApi(search = "", { apiBase } = {}) {
  globalThis.window = globalThis;
  if (apiBase) globalThis.__API_BASE__ = apiBase;
  globalThis.location = new URL("http://localhost:5500/" + search);
  globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, init });
    if (url.startsWith("file:")) {  // los mocks del front se sirven desde el disco
      return new Response(await readFile(fileURLToPath(url)), { headers: { "content-type": "application/json" } });
    }
    return net.routes(url, init);
  };
  return import("../js/api.js");
}
