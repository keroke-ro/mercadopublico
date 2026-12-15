import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { MercadoPublico, Transporte, type Evento, type OpcionesTransporte } from "../src/index.js";

const ok = () => Response.json({ Listado: [{ CodigoExterno: "1-2-LE26", Nombre: "A", CodigoEstado: 5 }] });
const v2 = () => Response.json({ success: "OK", payload: { items: [{ codigo: "A" }] } });
const config = { ticket: "PRIVADO", intervaloMs: 0, reintentos: 0 };
const abortada = { tipo: "cancelada" };

function puerta() {
  let abrir!: () => void;
  const espera = new Promise<void>((resolver) => { abrir = resolver; });
  return { abrir, espera };
}

describe("GET idénticos en el mismo cliente", () => {
  it("comparte incluso en cola, sin exponer el ticket ni compartir objetos mutables", async () => {
    const eventos: Evento[] = [];
    const fetch = vi.fn(async () => ok());
    const mp = new MercadoPublico({ ...config, fetch, conversor: false, alEvento: (e) => eventos.push(e) });
    const [a, b, c] = await Promise.all([
      mp.licitaciones.delDia("2026-10-10", { estado: "publicada" }),
      mp.licitaciones.porEstado("publicada", { dia: "2026-10-10" }),
      mp.http.v1<{ Listado: { Nombre: string }[] }>("licitaciones.json?ticket=PRIVADO", { estado: "publicada", fecha: "10102026", Ticket: "PRIVADO" }),
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(a).toEqual(b);
    c.Listado[0]!.Nombre = "C";
    (a[0]!.raw as { Nombre: string }).Nombre = "B";
    expect(b[0]!.raw).toMatchObject({ Nombre: "A" });
    expect(c.Listado[0]!.Nombre).toBe("C");
    expect(eventos.filter((e) => e.tipo === "compartida")).toHaveLength(2);
    expect(eventos.filter((e) => e.tipo === "consulta")).toHaveLength(1);
    expect(JSON.stringify(eventos)).not.toMatch(/PRIVADO|ticket/i);
    await mp.licitaciones.porEstado("publicada", { dia: "2026-10-10" });
    expect(mp.cuota.usadas).toBe(2); // una vez terminada se pide de nuevo
  });

  it("distingue fuente, cliente y parámetros, incluida la página", async () => {
    const opciones = { ...config, baseV1: "https://x", baseV2: "https://x", fetch: async () => v2() };
    const t = new Transporte(opciones);
    const otro = new Transporte(opciones);
    const [a, b] = await Promise.all([
      t.v2("ca", { region: [13, 5], numero_pagina: 1 }),
      t.v2("ca", { numero_pagina: 1, region: [13, 5], q: "" }),
      t.v2("ca", { numero_pagina: 2, region: [13, 5] }),
      t.v1("ca", { numero_pagina: 1, region: [13, 5] }),
      otro.v2("ca", { numero_pagina: 1, region: [13, 5] }),
    ]);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect([t.cuota.usadas, otro.cuota.usadas]).toEqual([3, 1]);
  });

  it("comparte reintentos y fallos, y no memoriza el error", async () => {
    let n = 0;
    const t = new Transporte({ ...config, reintentos: 1, esperaBaseMs: 0, fetch: async () => ++n <= 2 ? Response.json({}, { status: 503 }) : ok() });
    const r = await Promise.allSettled([t.v1("x"), t.v1("x"), t.v1("x")]);
    for (const item of r) expect(item).toMatchObject({ status: "rejected", reason: { tipo: "servidor" } });
    expect(t.salud().v1.fallas).toBe(2);
    await t.v1("x");
    expect(t.cuota.usadas).toBe(3);
  });

  it.each([0, 1])("cancelar al consumidor %i no afecta al otro, aunque ya haya salido la consulta", async (i) => {
    const entrada = puerta(), salida = puerta();
    const ac = [new AbortController(), new AbortController()];
    let interna!: AbortSignal;
    const t = new Transporte({ ...config, fetch: async (_, init) => {
      interna = init!.signal!;
      entrada.abrir();
      await salida.espera;
      return ok();
    } });
    const a = t.v1("x", {}, ac[0]);
    await entrada.espera;
    const b = t.v1("x", {}, ac[1]);
    const ps = [a, b];
    ac[i]!.abort("solo yo");
    await expect(ps[i]).rejects.toMatchObject({ ...abortada, cause: "solo yo" });
    expect(interna.aborted).toBe(false);
    salida.abrir();
    await expect(ps[1 - i]).resolves.toHaveProperty("Listado");
    expect(t.cuota.usadas).toBe(1);
    for (const c of ac) expect(getEventListeners(c.signal, "abort")).toHaveLength(0);
  });

  it("el último en cancelar corta el fetch y permite repetir la consulta inmediatamente", async () => {
    const entrada = puerta();
    let interna: AbortSignal | undefined;
    const t = new Transporte({ ...config, fetch: async (_, init) => {
      if (interna) return v2();
      interna = init!.signal!;
      entrada.abrir();
      return new Promise(() => {});
    } });
    const c = new AbortController();
    const anteriores = Promise.allSettled([t.v2("x", {}, c), t.v2("x", {}, c)]);
    await entrada.espera;
    c.abort();
    const siguiente = t.v2("x");
    expect(interna!.aborted).toBe(true);
    for (const r of await anteriores) expect(r).toMatchObject({ status: "rejected", reason: abortada });
    await expect(siguiente).resolves.toHaveProperty("items");
    expect(t.cuota.usadas).toBe(2);
    expect(t.salud().v2.fallas).toBe(0);
  });

  it("cancelar a todos antes del turno no consume cuota ni cancela un duplicado posterior", async () => {
    const c = new AbortController();
    const t = new Transporte({ ...config, fetch: async () => ok() });
    const bloqueante = t.v1("otro");
    const pendientes = Promise.allSettled([t.v1("x", {}, c), t.v1("x", {}, c)]);
    c.abort();
    const nuevo = t.v1("x");
    await bloqueante;
    for (const r of await pendientes) expect(r).toMatchObject({ status: "rejected", reason: abortada });
    await expect(nuevo).resolves.toHaveProperty("Listado");
    expect(t.cuota.usadas).toBe(2);
  });

  it("la limpieza del pedido cancelado no borra su reemplazo cuando se suman más lectores", async () => {
    const inicio = puerta(), seguir = puerta();
    const t = new Transporte({ ...config, fetch: async () => { inicio.abrir(); await seguir.espera; return ok(); } });
    const c = new AbortController();
    const viejo = t.v1("x", {}, c);
    c.abort();
    const nuevo = t.v1("x");
    await expect(viejo).rejects.toMatchObject(abortada);
    await inicio.espera;
    const lector = t.v1("x");
    seguir.abrir();
    await Promise.all([nuevo, lector]);
    expect(t.cuota.usadas).toBe(1);
  });
});

describe("un solo turno de red con esperas independientes", () => {
  it("cancelar el detalle deja de esperar a un conversor lento", async () => {
    const ac = new AbortController();
    const inicio = puerta(), fin = puerta();
    const mp = new MercadoPublico({
      ...config,
      fetch: async () => Response.json({ Listado: [{ CodigoExterno: "1-1-LE26", Fechas: { FechaPublicacion: "2026-10-01" }, MontoEstimado: 1, Moneda: "USD" }] }),
      conversor: async () => { inicio.abrir(); await fin.espera; return null; },
    });
    const p = mp.licitaciones.porCodigo("1-1-LE26", ac);
    await inicio.espera;
    ac.abort();
    await expect(p).rejects.toMatchObject(abortada);
    fin.abrir();
    expect(mp.cuota.usadas).toBe(1);
  });

  it.each(["ritmo", "backoff"])("v2 aprovecha la pausa de v1 por %s, sin solapar peticiones", async (modo) => {
    const durmiendo = puerta(), seguir = puerta(), cuerpo = puerta();
    const orden: string[] = [];
    const t = new Transporte({
      ...config, intervaloMs: modo === "ritmo" ? 1000 : 0, reintentos: 1,
      ahora: () => new Date(0),
      dormir: () => (durmiendo.abrir(), seguir.espera),
      fetch: async (u) => {
        orden.push(new URL(String(u)).pathname.split("/").at(-1)!);
        if (modo === "backoff" && orden.length === 1) return Response.json({}, { status: 503 });
        if (orden.at(-1) === "v2") {
          const r = v2();
          const texto = r.text.bind(r);
          r.text = async () => { await cuerpo.espera; return texto(); };
          return r;
        }
        return ok();
      },
    });
    if (modo === "ritmo") await t.v1("primera");
    const a = t.v1("v1");
    await durmiendo.espera;
    const b = t.v2("v2");
    await vi.waitFor(() => expect(orden.at(-1)).toBe("v2"));
    seguir.abrir();
    await new Promise((r) => setImmediate(r));
    expect(orden).toHaveLength(2); // v2 todavía lee el cuerpo
    cuerpo.abrir();
    await Promise.all([a, b]);
    expect(orden.slice(1)).toEqual(["v2", "v1"]);
  });

  it("reserva el último intento una sola vez entre v1 y v2", async () => {
    const t = new Transporte({ ...config, limiteDiario: 1, fetch: async () => ok() });
    t.circuitos.v2.falla();
    const [a, b] = await Promise.allSettled([t.v1("x"), t.v2("y")]);
    expect(a.status).toBe("fulfilled");
    expect(b).toMatchObject({ status: "rejected", reason: { tipo: "cuota_insuficiente" } });
    expect(t.cuota.usadas).toBe(1);
    expect(t.salud().v2.fallas).toBe(1); // sin turno, no hay éxito ni caída
  });

  it("cancelar mientras la otra API ocupa la red impide un envío tardío", async () => {
    const inicio = puerta(), seguir = puerta();
    const t = new Transporte({ ...config, fetch: async () => { inicio.abrir(); await seguir.espera; return ok(); } });
    const primera = t.v1("primera");
    await inicio.espera;
    const c = new AbortController();
    const enCola = t.v2("cancelada", {}, c);
    await new Promise((r) => setImmediate(r));
    c.abort();
    await expect(enCola).rejects.toMatchObject(abortada);
    seguir.abrir();
    await primera;
    await t.v2("siguiente");
    expect(t.cuota.usadas).toBe(2);
  });

  it("ambas API comparten también el presupuesto de reintentos durante el backoff", async () => {
    const eventos: Evento[] = [];
    const t = new Transporte({
      ...config, reintentos: 1, presupuestoReintentos: 0, esperaBaseMs: 10,
      fetch: async () => Response.json({}, { status: 503 }),
      alEvento: (e) => eventos.push(e),
    });
    const r = await Promise.allSettled([t.v1("x"), t.v2("y")]);
    for (const x of r) expect(x).toMatchObject({ reason: { tipo: "servidor" } });
    expect(eventos.filter((e) => e.tipo === "reintento")).toHaveLength(1);
    expect(t.cuota.usadas).toBe(3);
  });

  it("cancelar el backoff deja presupuesto disponible para la otra API", async () => {
    const ac = new AbortController();
    const t = new Transporte({
      ...config, reintentos: 1, presupuestoReintentos: 0, esperaBaseMs: 0,
      fetch: async () => Response.json({}, { status: 503 }),
      alEvento: (e) => { if (e.tipo === "reintento" && e.fuente === "v1") ac.abort(); },
    });
    await expect(t.v1("x", {}, ac)).rejects.toMatchObject(abortada);
    await expect(t.v2("y")).rejects.toMatchObject({ tipo: "servidor" });
    expect(t.cuota.usadas).toBe(3);
  });

  it("una cuota agotada por v2 detiene también a v1 antes de enviar", async () => {
    const fetch = vi.fn(async () => Response.json({}, { status: 429, headers: { "Retry-After": "3600" } }));
    const t = new Transporte({ ...config, fetch });
    const [a, b] = await Promise.allSettled([t.v2("x"), t.v1("y")]);
    expect(a).toMatchObject({ reason: { tipo: "cuota_agotada", reintentarEnMs: 3_600_000 } });
    expect(b).toMatchObject({ reason: { tipo: "cuota_insuficiente" } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["headers", "cuerpo"])("el timeout libera la cola aunque el fetch ignore la señal durante %s", async (fase) => {
    let primero = true;
    const t = new Transporte({ ...config, timeoutMs: 20, fetch: async () => {
      if (!primero) return ok();
      primero = false;
      if (fase === "headers") return new Promise(() => {});
      const r = ok();
      r.text = () => new Promise(() => {});
      return r;
    } });
    const [a, b] = await Promise.allSettled([t.v1("x"), t.v1("y")]);
    expect(a).toMatchObject({ reason: { tipo: "red", cause: { name: "TimeoutError" } } });
    expect(b.status).toBe("fulfilled");
    expect(t.cuota.usadas).toBe(2);
  });
});

describe("errores del servicio oficial", () => {
  it("mide los intentos del cliente sin el estado anterior, los ajustes del ticket ni los cortes de día", async () => {
    let ahora = new Date("2026-12-15T23:59:59-03:00");
    const t = new Transporte({
      ...config, cuota: { dia: "2026-12-15", usadas: 4321 }, ahora: () => ahora,
      fetch: async () => ok(),
    });
    expect([t.cuota.usadas, t.cuota.intentos, t.cuota.intentosHoy]).toEqual([4321, 0, 0]);
    await t.v1("x");
    t.cuota.agotar();
    expect([t.cuota.usadas, t.cuota.intentos, t.cuota.intentosHoy]).toEqual([10000, 1, 1]);
    ahora = new Date("2026-12-16T00:00:00-03:00");
    expect(t.cuota.intentosHoy).toBe(0);
    await t.v1("x");
    expect([t.cuota.usadas, t.cuota.intentos, t.cuota.intentosHoy]).toEqual([1, 2, 1]);
  });

  it.each(["504", "timeout"])("no repite una búsqueda de texto v2 después de %s", async (modo) => {
    const t = new Transporte({
      ...config, reintentos: 4, esperaBaseMs: 0, timeoutMs: 20,
      fetch: async () => modo === "504" ? new Response("", { status: 504 }) : new Promise(() => {}),
    });
    await expect(t.v2("compra-agil", { q: "papel" })).rejects.toMatchObject(
      modo === "504" ? { tipo: "servidor", status: 504 } : { tipo: "red", cause: { name: "TimeoutError" } },
    );
    expect(t.cuota.usadas).toBe(1);
  });

  it("los cortes transitorios de la búsqueda sí se recuperan", async () => {
    let n = 0;
    const t = new Transporte({
      ...config, reintentos: 2, esperaBaseMs: 0,
      fetch: async () => {
        if (!n++) throw new Error("corte");
        return n === 2 ? Response.json({}, { status: 503 }) : v2();
      },
    });
    await expect(t.v2("compra-agil", { q: "papel" })).resolves.toHaveProperty("items");
    expect(t.cuota.usadas).toBe(3);
  });

  it("entiende un 429 de cuota v1 incluso sin Codigo", async () => {
    const t = new Transporte({ ...config, fetch: async () => Response.json({ Mensaje: "Cuota agotada" }, { status: 429 }) });
    await expect(t.v1("x")).rejects.toMatchObject({ tipo: "cuota_agotada" });
    expect(t.cuota.restante).toBe(0);
  });

  it("un HTTP 429 de Compra Ágil agota la cuota salvo si indica peticiones simultáneas", async () => {
    const fetchCuota = vi.fn(async () => Response.json({ success: "NOK", errors: [{ codigo: "429", mensaje: "Too many requests" }] }, { status: 429 }));
    const t1 = new Transporte({ ...config, reintentos: 1, esperaBaseMs: 0, fetch: fetchCuota });
    await expect(t1.v2("compra-agil")).rejects.toMatchObject({ tipo: "cuota_agotada" });
    expect(fetchCuota).toHaveBeenCalledOnce();
    expect(t1.cuota.restante).toBe(0);

    let intentos = 0;
    const t2 = new Transporte({
      ...config, reintentos: 1, esperaBaseMs: 0,
      fetch: async () => ++intentos === 1
        ? Response.json({ success: "NOK", errors: [{ codigo: "10500", mensaje: "Solicitudes simultáneas" }] }, { status: 429 })
        : v2(),
    });
    await expect(t2.v2("compra-agil")).resolves.toHaveProperty("items");
    expect(intentos).toBe(2);
    expect(t2.cuota.restante).toBeGreaterThan(0);
  });

  it.each([
    [{ success: "NOK", errors: null }, "parametros"],
    [{ success: "ERROR", errors: [] }, "servidor"],
    [{ success: "NOK", errors: [{ codigo: "401" }] }, "ticket_invalido"],
    [{ success: "NOK", errors: [{ codigo: "404" }] }, "no_encontrado"],
  ] as const)("no trata como éxito un error v2 dentro de HTTP 200 (%j)", async (cuerpo, tipo) => {
    const t = new Transporte({ ...config, fetch: async () => Response.json(cuerpo) });
    await expect(t.v2("x")).rejects.toMatchObject({ tipo });
  });
});

describe("Retry-After y tiempos observados", () => {
  function simular(retry: string, status = 503, opciones: Partial<OpcionesTransporte> = {}) {
    const eventos: Evento[] = [];
    let ahora = Date.parse("2026-12-15T12:00:00Z");
    let n = 0;
    const t = new Transporte({
      ...config, reintentos: 1, esperaBaseMs: 0, ...opciones,
      alEvento: (e) => eventos.push(e),
      ahora: () => new Date(ahora),
      dormir: async (ms) => { ahora += ms; },
      fetch: async () => {
        ahora += 100;
        return ++n === 1 ? Response.json({}, { status, headers: { "Retry-After": retry } }) : ok();
      },
    });
    return { t, eventos, avanzar: (ms: number) => { ahora += ms; } };
  }

  it.each([
    ["2", 2000], ["Tue, 15 Dec 2026 12:00:03 GMT", 2900], ["ayer", 0], ["-1", 0],
    ["Tue, 15 Dec 2026 11:59:00 GMT", 0], ["inválida GMT", 0], ["15 Dec 2026 12:00:03", 0],
  ] as const)(
    "interpreta %s y distingue la espera del tiempo en red", async (retry, esperaMs) => {
      const { t, eventos } = simular(retry);
      await t.v1("x");
      expect(eventos.find((e) => e.tipo === "reintento")).toMatchObject({ esperaMs });
      expect(eventos.filter((e) => e.tipo === "consulta")).toMatchObject([{ ms: 100, esperaMs: 0 }, { ms: 100, esperaMs }]);
    },
  );

  it("no suma el intervalo completo al Retry-After de un 429 transitorio", async () => {
    const { t, eventos } = simular("1", 429, { intervaloMs: 1000 });
    await t.v1("x");
    expect(eventos.at(-1)).toMatchObject({ tipo: "consulta", intento: 2, esperaMs: 1900, ms: 100 });
  });

  it("sin cuota o con una espera superior al timeout entrega el error sin esperar", async () => {
    for (const { t, eventos } of [simular("3600"), simular("1", 503, { limiteDiario: 1 })]) {
      await expect(t.v1("x")).rejects.toMatchObject({ tipo: "servidor", status: 503 });
      expect(eventos.some((e) => e.tipo === "reintento")).toBe(false);
      expect(t.cuota.usadas).toBe(1);
    }
  });

  it("respeta un Retry-After igual al límite, con y sin reintento automático", async () => {
    for (const reintentos of [0, 1]) {
      const { t, eventos } = simular("30", 503, { reintentos });
      if (reintentos) await t.v1("x");
      else {
        await expect(t.v1("x")).rejects.toMatchObject({ reintentarEnMs: 30_000 });
        await t.v1("y");
      }
      expect(eventos.at(-1)).toMatchObject({ tipo: "consulta", esperaMs: 30_000 });
      expect(t.cuota.usadas).toBe(2);
    }
  });

  it("respeta una pausa explícita aunque no haya reintentos y deja libre la otra API", async () => {
    const { t, eventos, avanzar } = simular("60", 503, { reintentos: 0 });
    await expect(t.v1("x")).rejects.toMatchObject({ status: 503, reintentarEnMs: 60_000 });
    avanzar(5000);
    await expect(t.v1("y")).rejects.toMatchObject({ tipo: "servidor", reintentarEnMs: 55_000 });
    await t.v2("y");
    expect(t.cuota.usadas).toBe(2);
    avanzar(30_000);
    await t.v1("z");
    expect(eventos.at(-1)).toMatchObject({ tipo: "consulta", fuente: "v1", esperaMs: 24_900 });
  });
});
