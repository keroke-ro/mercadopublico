// Montos a pesos con el valor del día del documento, nunca el de hoy. Ver docs/api-notes.md §6.
import { MercadoPublicoError } from "./errores.js";
import { emitir, type AlEvento, type Fuente } from "./eventos.js";
import { diaSantiago, sumarDias } from "./fecha.js";
import { cancelable, Circuito } from "./http.js";
import type { Moneda, Monto, Proceso } from "./modelo.js";
import { moneda as aMoneda, num } from "./util.js";

export interface Paridad {
  /** Pesos por 1 unidad de la moneda. */
  valor: number;
  /** Día ("AAAA-MM-DD") cuyo valor se usó; puede ser anterior al pedido. */
  fechaValor: string;
  fuente: string;
}

/** Pesos por 1 unidad de `moneda` el día `dia` ("AAAA-MM-DD"); null si no se sabe. No debe lanzar. */
export type Conversor = (moneda: Exclude<Moneda, "CLP">, dia: string) => Promise<Paridad | null>;

export interface OpcionesConversor {
  fetch?: typeof fetch;
  /** Por defecto 10000. */
  timeoutMs?: number;
  url?: string;
  /** Recibe un evento `conversion` por cada intento y `circuito` cuando la fuente cae o vuelve. */
  alEvento?: AlEvento;
  /** Circuit breaker de la fuente; por defecto uno propio. `MercadoPublico` pasa el suyo para exponerlo en `salud()`. */
  circuito?: Circuito;
}

/**
 * Lanza "circuito_abierto" con la fuente caída; cualquier otra falla es null. Si `leer` lanza, la fuente respondió
 * 200 con algo que no es lo suyo (p. ej. una página antibots) y cuenta como caída.
 */
async function descargar<T = string>(
  o: OpcionesConversor & { circuito: Circuito },
  url: string,
  init: RequestInit = {},
  leer: (texto: string) => T = (t) => t as T,
): Promise<{ texto: T; cookie: string } | null> {
  o.circuito.exigir();
  try {
    const signal = AbortSignal.timeout(o.timeoutMs ?? 10_000);
    const res = await cancelable((o.fetch ?? fetch)(url, { ...init, signal }), signal);
    if (res.status >= 500) return (o.circuito.falla(), null);
    if (!res.ok) return (o.circuito.exito(), null);
    const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    const texto = leer(await cancelable(res.text(), signal));
    o.circuito.exito();
    return { texto, cookie };
  } catch {
    o.circuito.falla();
    return null;
  }
}

const abierto = (e: unknown) => e instanceof MercadoPublicoError && e.tipo === "circuito_abierto";

/** Prepara las opciones de una fuente y envuelve el conversor: nunca lanza y avisa cada intento. */
function vigilar(fuente: Fuente, opciones: OpcionesConversor, crear: (o: OpcionesConversor & { circuito: Circuito }) => Conversor): Conversor {
  const o = { ...opciones, circuito: opciones.circuito ?? new Circuito(fuente, { alEvento: opciones.alEvento }) };
  const c = crear(o);
  return async (moneda, dia) => {
    let r: Paridad | null = null;
    try {
      r = await c(moneda, dia);
    } catch {
      // circuito abierto: queda sin convertir
    }
    emitir(o.alEvento, { tipo: "conversion", fuente, ok: r !== null, moneda, dia });
    return r;
  };
}

/** Tras una descarga fallida se espera esto antes de reintentar, para no pagar un timeout por monto con el servicio caído. */
const REINTENTO_MS = 5 * 60_000;
/** Lo que aún puede cambiar (el año en curso, el CSV) se vuelve a bajar pasado esto. */
const VIGENCIA_MS = 12 * 3_600_000;

/** Memoriza `cargar`: un null (falla) vale REINTENTO_MS y un resultado vale `vigencia` ms. Un circuito abierto no se memoriza. */
function cacheado<T>(cargar: () => Promise<T | null>, vigencia: number): () => Promise<T | null> {
  let p: Promise<T | null> | undefined;
  let vence = 0;
  return () => {
    if (p && Date.now() < vence) return p;
    vence = Infinity; // mientras carga, todos esperan la misma promesa
    return (p = cargar()
      .catch((e: unknown) => {
        if (!abierto(e)) return null;
        vence = 0;
        throw e;
      })
      .then((v) => ((vence = Date.now() + (v === null ? REINTENTO_MS : vigencia)), v)));
  };
}

type Serie = (anio: string) => Promise<Map<string, number> | null>;

/**
 * Busca en una serie diaria ("AAAA-MM-DD" → pesos). La UTM es mensual: vale cualquier valor de ese mes.
 * Si el día no tiene valor (dólar y euro en fin de semana) usa el último de los 7 días anteriores.
 */
async function enSerie(serie: Serie, moneda: Exclude<Moneda, "CLP">, dia: string, fuente: string): Promise<Paridad | null> {
  if (moneda === "UTM") {
    const mes = dia.slice(0, 7);
    for (const [d, valor] of (await serie(dia.slice(0, 4))) ?? []) if (d.startsWith(mes)) return { valor, fechaValor: d, fuente };
    return null;
  }
  for (let i = 0; i <= 7; i++) {
    const d = sumarDias(dia, -i);
    const valor = (await serie(d.slice(0, 4)))?.get(d);
    if (valor !== undefined) return { valor, fechaValor: d, fuente };
  }
  return null;
}

/** Los años pasados no cambian: se bajan una vez. El en curso se renueva cada VIGENCIA_MS. */
const vigenciaDe = (anio: string) => (anio < diaSantiago(new Date()).slice(0, 4) ? Infinity : VIGENCIA_MS);

const INDICADOR = { CLF: "uf", UTM: "utm", USD: "dolar", EUR: "euro" } as const;

/**
 * Valores diarios de mindicador.cl, un request por moneda y año (`/api/{indicador}/{AAAA}`).
 * Si el día no tiene valor (dólar y euro en fin de semana) usa el último de los 7 días anteriores.
 * La UTM es mensual: vale el valor del mes. Los años pasados se bajan una vez; el en curso, cada VIGENCIA_MS.
 */
export function conversorMindicador(opciones: OpcionesConversor = {}): Conversor {
  return vigilar("mindicador", opciones, crearMindicador);
}

function crearMindicador(opciones: OpcionesConversor & { circuito: Circuito }): Conversor {
  const base = opciones.url ?? "https://mindicador.cl/api";
  const cache = new Map<string, () => Promise<Map<string, number> | null>>();
  // Lo que no es la serie lanza dentro de descargar: cuenta como caída sin que antes se anote un éxito.
  const leer = (t: string) => {
    const dias = new Map<string, number>();
    // `fecha` es la medianoche de Santiago expresada en UTC ("2026-01-02T03:00:00.000Z").
    for (const { fecha, valor } of JSON.parse(t).serie as { fecha: string; valor: number }[]) {
      if (Number.isFinite(valor)) dias.set(diaSantiago(new Date(fecha)), valor);
    }
    return dias;
  };
  const cargar = async (ruta: string) => (await descargar(opciones, `${base}/${ruta}`, {}, leer))?.texto ?? null;
  const serie = (ind: string): Serie => (anio) => {
    const k = `${ind}/${anio}`;
    let c = cache.get(k);
    if (!c) cache.set(k, (c = cacheado(() => cargar(k), vigenciaDe(anio))));
    return c();
  };
  return (moneda, dia) => enSerie(serie(INDICADOR[moneda]), moneda, dia, "mindicador.cl");
}

export const URL_BANCO_CENTRAL = "https://si3.bcentral.cl/Indicadoressiete/secure/";
const SERIE_BC = { CLF: "UF", USD: "PRE_TCO", EUR: "PRE_EUR", UTM: "PRE_UTM" } as const;
const MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

/**
 * Tabla "Ver serie" del Banco Central → "AAAA-MM-DD" → pesos. Diaria: una fila por día y una celda por mes.
 * UTM: una fila por año (todos los años en la misma página), se guarda como el día 1 de cada mes.
 */
export function leerSerieBancoCentral(html: string, anio: string): Map<string, number> {
  const dias = new Map<string, number>();
  for (const fila of html.split(/<tr[\s>]/).slice(1)) {
    const clave = /^[^<]*<td[^>]*>\s*(\d{1,4})\s*<\/td>/.exec(fila)?.[1];
    if (!clave) continue;
    for (const [, mes, texto] of fila.matchAll(/id="gr_ctl\d+_(\w+)"[^>]*>([^<]*)</g)) {
      const m = MESES.indexOf(mes!) + 1;
      const v = num(texto);
      if (!m || v === null) continue;
      const mm = String(m).padStart(2, "0");
      dias.set(clave.length === 4 ? `${clave}-${mm}-01` : `${anio}-${mm}-${clave.padStart(2, "0")}`, v);
    }
  }
  return dias;
}

/**
 * Valores diarios oficiales del Banco Central de Chile, leídos de las páginas "Ver serie" de Indicadores diarios
 * (si3.bcentral.cl): un request por moneda y año, más uno para obtener los enlaces. Los años pasados se piden con
 * el selector de año (postback de ASP.NET); la UTM trae todos los años de una vez.
 * ponytail: es HTML, no una API. Si cambian la página o el antibots la bloquea, devuelve null y la cadena sigue.
 * La API SIETE del Banco Central es la alternativa estable, pero pide usuario y clave.
 */
export function conversorBancoCentral(opciones: OpcionesConversor = {}): Conversor {
  return vigilar("bcentral", opciones, crearBancoCentral);
}

function crearBancoCentral(opciones: OpcionesConversor & { circuito: Circuito }): Conversor {
  const base = opciones.url ?? URL_BANCO_CENTRAL;
  const enlaces = cacheado(async () => {
    const r = await descargar(opciones, `${base}Indicadoresdiarios.aspx`);
    const m = new Map<string, string>();
    for (const [, g, p] of r?.texto.matchAll(/Serie\.aspx\?gcode=(\w+)&amp;param=([^"&]+)/g) ?? []) m.set(g!, p!);
    return m.size ? m : null;
  }, VIGENCIA_MS);
  const anioElegido = (html: string) => /<option selected="selected" value="(\d{4})"/.exec(html)?.[1];
  const cargar = async (gcode: string, anio: string) => {
    const param = (await enlaces())?.get(gcode);
    if (!param) return null;
    const url = `${base}Serie.aspx?gcode=${gcode}&param=${param}`;
    let r = await descargar(opciones, url);
    if (r && gcode !== SERIE_BC.UTM && anioElegido(r.texto) !== anio) {
      const t = r.texto;
      const campo = (n: string) => new RegExp(`name="${n}"[^>]*value="([^"]*)"`).exec(t)?.[1] ?? "";
      const body = new URLSearchParams({
        __EVENTTARGET: "DrDwnFechas",
        __EVENTARGUMENT: "",
        __LASTFOCUS: "",
        __VIEWSTATE: campo("__VIEWSTATE"),
        __VIEWSTATEGENERATOR: campo("__VIEWSTATEGENERATOR"),
        __EVENTVALIDATION: campo("__EVENTVALIDATION"),
        DrDwnFechas: anio,
        hdnFrecuencia: campo("hdnFrecuencia"),
      });
      r = await descargar(opciones, url, { method: "POST", body, headers: r.cookie ? { cookie: r.cookie } : {} });
      // Si la página no cambió de año, sus valores serían de otro año: mejor nada.
      if (r && anioElegido(r.texto) !== anio) return null;
    }
    const dias = r ? leerSerieBancoCentral(r.texto, anio) : null;
    return dias?.size ? dias : null;
  };
  const cache = new Map<string, () => Promise<Map<string, number> | null>>();
  const serie = (gcode: string): Serie => (anio) => {
    const k = gcode === SERIE_BC.UTM ? gcode : `${gcode}/${anio}`;
    let c = cache.get(k);
    if (!c) cache.set(k, (c = cacheado(() => cargar(gcode, anio), gcode === SERIE_BC.UTM ? VIGENCIA_MS : vigenciaDe(anio))));
    return c();
  };
  return (moneda, dia) => enSerie(serie(SERIE_BC[moneda]), moneda, dia, "bcentral.cl");
}

export const URL_PARIDAD = "https://transparenciachc.blob.core.windows.net/oc-da/ParidadMoneda.csv";

/**
 * ParidadMoneda.csv oficial de ChileCompra: un promedio por moneda y mes, así que `fechaValor` es el
 * primer día del mes. Se vuelve a bajar cada VIGENCIA_MS. El mes en curso no está hasta que termina.
 */
export function conversorParidadChileCompra(opciones: OpcionesConversor = {}): Conversor {
  return vigilar("paridad", opciones, crearParidad);
}

function crearParidad(opciones: OpcionesConversor & { circuito: Circuito }): Conversor {
  const tabla = cacheado(async () => {
    const t = (await descargar(opciones, opciones.url ?? URL_PARIDAD))?.texto;
    if (!t) return null;
    const filas = t.split(/\r?\n/).map((l) => l.split(";").map((c) => c.trim().replace(/^"|"$/g, "")));
    const iClp = filas[0]?.indexOf("VMCLP") ?? -1;
    if (iClp < 0) return null;
    // Las filas vienen repetidas; la clave las deduplica. Decimal con coma, a veces con exponente ("1,39e-05").
    const meses = new Map<string, number>();
    for (const [anio, mes, mon, ...resto] of filas.slice(1)) {
      const m = aMoneda(mon);
      const v = Number(resto[iClp - 3]?.replace(",", "."));
      if (m && anio && mes && resto[iClp - 3] && Number.isFinite(v)) meses.set(`${m}/${anio}-${mes.padStart(2, "0")}`, v);
    }
    return meses;
  }, VIGENCIA_MS);
  return async (moneda, dia) => {
    const mes = dia.slice(0, 7);
    const v = (await tabla())?.get(`${moneda}/${mes}`);
    return v === undefined ? null : { valor: v, fechaValor: `${mes}-01`, fuente: "chilecompra:ParidadMoneda (mensual)" };
  };
}

/** El primero que responda gana; los errores cuentan como null. */
export function conversorEncadenado(...conversores: Conversor[]): Conversor {
  return async (moneda, dia) => {
    for (const c of conversores) {
      try {
        const r = await c(moneda, dia);
        if (r) return r;
      } catch {
        // siguiente
      }
    }
    return null;
  };
}

/**
 * mindicador.cl (diario, hasta 2,5 s por descarga), el Banco Central (diario) y el promedio mensual de ChileCompra.
 * `circuitos` son los de `Transporte.circuitos` si se quieren ver en `salud()`.
 */
export function cadenaPorDefecto(o: { alEvento?: AlEvento; circuitos?: Partial<Record<Fuente, Circuito>> } = {}): Conversor {
  const c = o.circuitos ?? {};
  return conversorEncadenado(
    conversorMindicador({ timeoutMs: 2500, alEvento: o.alEvento, circuito: c.mindicador }),
    conversorBancoCentral({ alEvento: o.alEvento, circuito: c.bcentral }),
    conversorParidadChileCompra({ alEvento: o.alEvento, circuito: c.paridad }),
  );
}

export const conversorPorDefecto: Conversor = cadenaPorDefecto();

/**
 * Copia del proceso con `clp`, `fechaValor` y `fuente` completos en cada monto no CLP, usando el día del
 * documento en Santiago (publicación o, si no hay, creación). Lo que no se pueda convertir queda con `clp` null.
 */
export async function convertirMontos<T extends Proceso>(p: T, conversor: Conversor): Promise<T> {
  // Un solo día por documento. Agrupar las copias evita crear promesas por cada ítem.
  const pendientes = new Map<Exclude<Moneda, "CLP">, Monto[]>();
  const preparar = (m: Monto | null) => {
    if (!m || m.moneda === "CLP" || m.clp !== null) return m;
    const copia = { ...m };
    const grupo = pendientes.get(m.moneda);
    if (grupo) grupo.push(copia);
    else pendientes.set(m.moneda, [copia]);
    return copia;
  };
  const monto = preparar(p.monto);
  const items = p.items.map((it) => ({ ...it, precioUnitario: preparar(it.precioUnitario), total: preparar(it.total) }));
  const cotizaciones = p.tipo === "compra_agil" ? p.cotizaciones.map((c) => ({
    ...c,
    monto: preparar(c.monto),
    productos: c.productos.map((x) => ({ ...x, precioUnitario: preparar(x.precioUnitario) })),
  })) : undefined;
  const copia = { ...p, monto, items, ...(cotizaciones && { cotizaciones }) };
  if (!pendientes.size) return copia;
  const t = Date.parse(p.fechas.publicacion ?? p.fechas.creacion ?? "");
  if (Number.isNaN(t)) return copia;
  const dia = diaSantiago(new Date(t));
  await Promise.all(Array.from(pendientes, async ([moneda, montos]) => {
    let r: Paridad | null;
    try {
      r = await conversor(moneda, dia);
    } catch {
      return; // una moneda sin paridad no afecta a las demás
    }
    if (!r) return;
    for (const m of montos) {
      m.clp = Math.round(m.valor * r.valor);
      m.fechaValor = r.fechaValor;
      m.fuente = r.fuente;
    }
  }));
  return copia;
}
