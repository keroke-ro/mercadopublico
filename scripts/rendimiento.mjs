// Después de npm run build. Solo fixtures y red simulada, sin ticket ni llamadas a la API.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as esperar } from "node:timers/promises";
import { MercadoPublico, parseLicitacion, storeArchivo, storeMemoria } from "../dist/index.js";
import { crearServidorMcp } from "../dist/mcp.js";

const fixture = (nombre) => readFileSync(new URL(`../test/fixtures/${nombre}.json`, import.meta.url), "utf8");
const lic = fixture("v1/licitaciones-listado.real");
const oc = fixture("v1/ordenes-listado.real");
const ca = fixture("v2/listado-p1.real");
const mediana = (xs) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// Varias fechas repetidas como en un listado de activas, con 800 horas de cierre distintas.
function listado(plantilla, n, campo) {
  const filas = JSON.parse(plantilla).Listado;
  const Listado = Array.from({ length: n }, (_, i) => {
    const fila = { ...filas[i % filas.length], [campo]: `1000-${i + 1}-${campo === "Codigo" ? "SE" : "LE"}26` };
    if (campo === "CodigoExterno") fila.FechaCierre = new Date(Date.UTC(2026, 9, 1, 0, (i % 800) * 15)).toISOString().slice(0, 19);
    return fila;
  });
  return JSON.stringify({ Cantidad: n, Listado });
}

const LENTO = "1509-5-L114";
const grandes = { lic: listado(lic, 4000, "CodigoExterno"), oc: listado(oc, 24000, "Codigo") };

async function medir(caso, tarea, red = true) {
  const tiempos = [];
  const consultas = [];
  for (let i = 0; i < (red ? 6 : 12); i++) {
    let llamadas = 0;
    const mp = new MercadoPublico({
      ticket: "simulado",
      conversor: false,
      intervaloMs: red ? 100 : 0,
      fetch: async (url) => {
        llamadas++;
        if (red) await esperar(30);
        const { pathname: ruta, searchParams } = new URL(url);
        if (ruta.endsWith("/compra-agil")) return new Response(ca);
        if (ruta.endsWith("/ordenesdecompra.json")) return new Response(red ? oc : grandes.oc);
        assert.ok(ruta.endsWith("/licitaciones.json"));
        const codigo = searchParams.get("codigo");
        if (codigo === LENTO) await esperar(270); // un detalle lento: 300 ms en total
        if (codigo) return Response.json({ Cantidad: 1, Listado: [{ CodigoExterno: codigo, Nombre: "Prueba", CodigoEstado: 5 }] });
        return new Response(red ? lic : grandes.lic);
      },
    });
    const inicio = performance.now();
    const propio = await tarea(mp); // la tarea puede devolver los ms de la parte que le interesa
    const ms = typeof propio === "number" ? propio : performance.now() - inicio;
    assert.equal(mp.cuota.usadas, llamadas);
    if (i === 0) continue; // calentamiento
    tiempos.push(ms);
    consultas.push(llamadas);
  }
  return { caso, consultas: mediana(consultas), "mediana (ms)": +mediana(tiempos).toFixed(1) };
}

const resultados = [];
resultados.push(await medir("6 lecturas simultáneas de activas", async (mp) => {
  const lotes = await Promise.all(Array.from({ length: 6 }, () => mp.licitaciones.activas()));
  assert.ok(lotes.every((l) => l.length === 3));
}));
resultados.push(await medir("3 consultas v1 y 3 v2 distintas", async (mp) => {
  await Promise.all([
    ...[1, 2, 3].map((d) => mp.ordenes.delDia(`2026-10-0${d}`)),
    ...[1, 2, 3].map((r) => mp.compraAgil.pagina({ region: [r] }, 1)),
  ]);
}));
resultados.push(await medir("3 búsquedas MCP iguales en serie", async (mp) => {
  const s = crearServidorMcp({ mp });
  for (let id = 1; id <= 3; id++) {
    const { result } = await s.manejar({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "search", arguments: { query: "servicio" } } });
    assert.ok(result.structuredContent.results.length);
  }
  await s.cerrar();
}));
resultados.push(await medir("Sync de 3 días con los mismos 3 códigos", async (mp) => {
  const store = storeMemoria();
  const plan = await mp.sync.planificar({ desde: "2026-10-01", hasta: "2026-10-03", fuentes: ["licitaciones"], store });
  const r = await mp.sync.ejecutar(plan);
  assert.equal(r.nuevos, 3);
  assert.equal(r.errores.length, 0);
  assert.equal(await store.cursor("licitaciones"), "2026-10-03");
}));
resultados.push(await medir("4.000 licitaciones sin red", async (mp) => {
  assert.equal((await mp.licitaciones.activas()).length, 4000);
}, false));
resultados.push(await medir("24.000 órdenes sin red", async (mp) => {
  assert.equal((await mp.ordenes.delDia("2026-10-01")).length, 24000);
}, false));
// Solo se mide la segunda búsqueda, que sale de la caché mientras el detalle lento ocupa la API.
resultados.push(await medir("Búsqueda MCP en caché con la API ocupada 300 ms", async (mp) => {
  const s = crearServidorMcp({ mp });
  const llamar = (name, args) => s.manejar({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  await llamar("search", { query: "servicio" });
  const lento = llamar("fetch", { id: LENTO });
  const inicio = performance.now();
  const { result } = await llamar("search", { query: "servicio" });
  const ms = performance.now() - inicio;
  assert.equal(result.structuredContent.costo.consultas, 0);
  await lento;
  await s.cerrar();
  return ms;
}));

// Store en archivo con 10.000 procesos (~1,5 KB cada uno).
const dir = mkdtempSync(join(tmpdir(), "mp-rendimiento-"));
const ruta = join(dir, "mp.json");
const muchos = Array.from({ length: 10_000 }, (_, i) => parseLicitacion({ CodigoExterno: `${i}-1-LE26`, Nombre: `Servicio de aseo número ${i}`, Descripcion: "x".repeat(1500), CodigoEstado: 5 }));
const inicial = await storeArchivo(ruta);
await inicial.guardar(muchos);
await inicial.cerrar();
resultados.push(await medir("3 búsquedas MCP locales, store de 10.000", async (mp) => {
  const s = crearServidorMcp({ mp, abrirStore: () => storeArchivo(ruta, { reusoMs: 60_000 }) });
  for (let id = 1; id <= 3; id++) {
    const { result } = await s.manejar({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "search", arguments: { query: `número 77${id}`, soloLocal: true } } });
    assert.ok(result.structuredContent.results.length);
  }
  await s.cerrar();
}, false));
const abierto = await storeArchivo(ruta);
resultados.push(await medir("Guardar 1 proceso en store de 10.000", () => abierto.guardar([{ ...muchos[0], nombre: `cambio ${Math.random()}` }]), false));
resultados.push(await medir("Fijar un cursor sin cambios, store de 10.000", () => abierto.guardarConCursor([], "licitaciones", "2026-10-01"), false));
await abierto.cerrar();
rmSync(dir, { recursive: true });

console.log("Red simulada de 30 ms, intervalo de 100 ms por API. Las filas 4, 5 y 7 a 9 solo miden el procesamiento local.");
console.table(resultados);
