// Sync incremental (PRD §3.3) con planificación de cuota (§3.2). Firmas estables: se pueden agregar campos, no quitar.
import { exigirDia, MercadoPublicoError } from "./errores.js";
import { desdeHoraSantiago, sumarDias } from "./fecha.js";
import type { MercadoPublico } from "./index.js";
import type { Proceso } from "./modelo.js";
import type { Store } from "./store.js";

export type FuenteSync = "licitaciones" | "ordenes" | "compra_agil";

export interface OpcionesSync {
  /** Primer día a recorrer, "AAAA-MM-DD". Si el store ya tiene cursor para una fuente, se parte desde el cursor. */
  desde: string;
  /** Último día (incluido). Por defecto hoy en Santiago. */
  hasta?: string;
  /** Por defecto las tres. */
  fuentes?: FuenteSync[];
  /** Pedir el detalle de cada proceso nuevo o cambiado (1 consulta c/u). Por defecto true. */
  detalle?: boolean;
  /**
   * Volver a pedir el detalle de licitaciones y OC guardadas que siguen abiertas (1 consulta c/u). Por defecto false:
   * el listado v1 por `fecha` trae lo que tuvo movimiento ese día (verificado: una OC creada el 8 y aceptada el 12
   * aparece el 12), así que recorrer los días ya trae los cambios de estado. Requiere `detalle`. Ver REFRESCO_DIAS.
   */
  refrescar?: boolean;
  /**
   * Fracción de consultas que se espera que la API rechace (10500) y haya que reintentar; cada reintento gasta cuota.
   * Por defecto 0.25 (medido: entre 15% y 30%). Da `PlanSync.margenReintentos`. 0 = sin margen.
   */
  tasaRechazo?: number;
  store: Store;
}

/** Un listado que ya bajó `planificar` y que `ejecutar` reutiliza sin volver a pedirlo. */
export interface ListadoSync {
  fuente: FuenteSync;
  /** v1: el día listado. v2: el `cambio_desde` usado. */
  desde: string;
  /** v1: el día completo. v2: solo la página 1. */
  items: Proceso[];
  /** Páginas del listado (v2); 1 en la v1. */
  paginas: number;
  /** v1: procesos guardados que se vuelven a pedir; no es un listado ni mueve el cursor. */
  refresco?: true;
  /** Códigos cuyo detalle falló por algo pasajero en vueltas anteriores; se reintentan primero (1 consulta c/u). */
  pendientes?: string[];
}

export interface PlanSync {
  opciones: OpcionesSync;
  /** Consultas estimadas en total (incluye las que ya gastó planificar). */
  consultas: number;
  /** Consultas que ya gastó la planificación (listados que se reutilizan al ejecutar). */
  gastadas: number;
  desglose: { fuente: FuenteSync; consultas: number; nota: string }[];
  cabeHoy: boolean;
  restante: number;
  listados: ListadoSync[];
  /** Día (Santiago) en que se planificó: lo que se listó de ese día o después no estaba completo. */
  dia: string;
  /** `opciones.hasta` resuelto al planificar, para que ejecutar pida lo mismo aunque pase la medianoche. */
  hasta: string;
  /** Consultas de listado previstas (1 por día v1 y la página 1 de la v2), sin contar reintentos. */
  listadas: number;
  /**
   * Consultas extra estimadas por reintentos de lo que falta: (consultas − listadas)·t/(1 − t), con t = `tasaRechazo`.
   * `cabeHoy` y `ejecutar` lo suman a lo que falta.
   */
  margenReintentos?: number;
}

export interface ResultadoSync {
  consultas: number;
  nuevos: number;
  actualizados: number;
  /** Procesos ya guardados que no se volvieron a consultar: en estado final o (v2) sin cambios desde la última vez. */
  omitidos: number;
  errores: { codigo: string; error: string }[];
  /** Pendientes que fallaron PENDIENTES_MAX veces seguidas y se dejan de reintentar (también van en `errores`). */
  abandonados?: string[];
  /**
   * Si se detuvo antes de terminar: `"cancelado"` si se disparó el `signal`, o por qué (se acabó la cuota local).
   * Lo hecho quedó guardado y los cursores nunca quedan adelante de lo guardado: la próxima vuelta sigue desde ahí.
   */
  detenido?: string;
}

/**
 * Estados que ya no cambian, con los slugs de v1/codigos.ts y v2/parse.ts. Quedan fuera a propósito:
 * licitación cerrada/suspendida (aún se adjudica o revoca), OC recepcion_parcial/recepcion_conforme_incompleta
 * (puede faltar recepcionar), Compra Ágil proveedor_seleccionado (la v2 casi nunca pasa a oc_emitida, pero la OC
 * aparece después en el detalle) y cerrada.
 */
const FINALES: ReadonlySet<string> = new Set(["adjudicada", "desierta", "revocada", "cancelada", "recepcion_conforme", "oc_emitida"]);
const ABORTAN: ReadonlySet<string> = new Set(["cuota_agotada", "cuota_insuficiente", "ticket_invalido", "circuito_abierto", "cancelada"]);
/** Vueltas en que un detalle puede fallar por algo pasajero antes de abandonarlo. */
const PENDIENTES_MAX = 5;
/** Medido el 2026-10-13: la API rechaza con 10500 entre 15% y 30% de las consultas seriales. */
const TASA_RECHAZO = 0.25;

/** ¿Hay que pedir (o, sin detalle, volver a guardar) este proceso? */
function necesita(s: Proceso | undefined, item: Proceso, detalle: boolean): boolean {
  if (!s) return true;
  if (FINALES.has(s.estado)) return false;
  if (item.tipo === "compra_agil") return s.fechas.ultimoCambio !== item.fechas.ultimoCambio;
  return detalle || s.estado !== item.estado; // sin detalle, no se pisa lo guardado si nada cambió
}

/**
 * ponytail: el refresco v1 mira licitaciones con cierre y OC con creación en los últimos REFRESCO_DIAS días;
 * lo que siga abierto después de eso (OC que nunca se recepcionan, licitaciones olvidadas) ya no se re-pide.
 * Si hace falta, re-listar esos días con un `desde` viejo y sin cursor.
 */
const REFRESCO_DIAS = 90;

/** Detalles que fallaron por algo pasajero: `{ codigo: intentos }`, en el cursor `<fuente>:pendientes`. */
const clavePendientes = (f: FuenteSync) => `${f}:pendientes`;
async function leerPendientes(store: Store, f: FuenteSync): Promise<Record<string, number>> {
  const v = await store.cursor(clavePendientes(f));
  return v ? (JSON.parse(v) as Record<string, number>) : {};
}

const filtrosCA = (cambioDesde: string, hasta: string) => ({ cambioDesde, cambioHasta: sumarDias(hasta, 1) });

/** Costo de los listados antes de pedirlos. MCP y el plan usan los mismos límites y cursores. */
export function rangoListado(f: FuenteSync, cursor: string | undefined, desde: string, hasta: string) {
  if (f === "compra_agil") {
    const cubierto = cursor && desdeHoraSantiago(cursor) >= desdeHoraSantiago(sumarDias(hasta, 1));
    return { inicio: cursor ?? desde, consultas: cubierto ? 0 : 1 };
  }
  const inicio = cursor && cursor >= desde ? sumarDias(cursor, 1) : desde;
  // Ambos extremos son días de calendario sin hora. Calcular el tamaño antes de materializar el rango.
  const consultas = Math.max(0, (Date.parse(hasta) - Date.parse(inicio)) / 86_400_000 + 1);
  return { inicio, consultas };
}

export class Sync {
  constructor(private readonly mp: MercadoPublico) {}

  private hoy(): string {
    return this.mp.cuota.toJSON().dia; // respeta el reloj inyectado al cliente
  }

  /** Con `signal`, cancelar rechaza con tipo "cancelada" (planificar no guarda nada; los listados pedidos ya se gastaron). */
  async planificar(opciones: OpcionesSync & { signal?: AbortSignal }): Promise<PlanSync> {
    const dia = this.hoy();
    const { signal, ...op } = opciones;
    const { store, desde, hasta = dia, detalle = true, refrescar = false, tasaRechazo = TASA_RECHAZO } = op;
    const fuentes = new Set<FuenteSync>(op.fuentes ?? ["licitaciones", "ordenes", "compra_agil"]);
    exigirDia(desde, "desde");
    exigirDia(hasta, "hasta");
    if (desde > hasta) throw new MercadoPublicoError("parametros", "`desde` no puede ser posterior a `hasta`");
    if (!(tasaRechazo >= 0 && tasaRechazo < 1)) throw new MercadoPublicoError("parametros", `tasaRechazo debe estar en [0, 1): ${tasaRechazo}`);
    const cuota = this.mp.cuota;
    const antes = cuota.intentos;
    const rangos = new Map<FuenteSync, ReturnType<typeof rangoListado>>();
    let listadas = 0;
    for (const f of fuentes) {
      const rango = rangoListado(f, await store.cursor(f), desde, hasta);
      listadas += rango.consultas;
      rangos.set(f, rango);
    }
    // Los listados se gastan aquí mismo: si ni eso cabe, falla antes de pedir nada.
    cuota.exigir(listadas, "planificar el sync");

    const listados: ListadoSync[] = [];
    const desglose: PlanSync["desglose"] = [];
    for (const [f, { inicio, consultas: n }] of rangos) {
      const pend = detalle ? Object.keys(await leerPendientes(store, f)) : [];
      if (pend.length) listados.push({ fuente: f, desde: dia, items: [], paginas: 0, pendientes: pend });
      const notaPend = pend.length ? ` + ${pend.length} pendientes de vueltas anteriores` : "";
      if (f === "compra_agil") {
        if (!n) {
          desglose.push({ fuente: f, consultas: pend.length, nota: `El cursor ya cubre hasta ${hasta}${notaPend}` });
          continue;
        }
        const cambioDesde = inicio;
        const p = await this.mp.compraAgil.pagina(filtrosCA(cambioDesde, hasta), 1, { signal });
        listados.push({ fuente: f, desde: cambioDesde, items: p.items, paginas: p.totalPaginas });
        const det = detalle ? ` + hasta ${p.totalResultados} detalles (se saltan los sin cambios y los cerrados)` : "";
        desglose.push({ fuente: f, consultas: Math.max(1, p.totalPaginas) + (detalle ? p.totalResultados : 0) + pend.length, nota: `cota superior: ${p.totalPaginas} páginas${det}${notaPend}, cambios desde ${cambioDesde}` });
        continue;
      }
      let pedir = 0;
      let omitidos = 0;
      const listados0 = new Set<string>(pend);
      for (let i = 0; i < n; i++) {
        const d = sumarDias(inicio, i);
        const items: Proceso[] = await (f === "licitaciones" ? this.mp.licitaciones : this.mp.ordenes).delDia(d, { signal });
        listados.push({ fuente: f, desde: d, items, paginas: 1 });
        for (const it of items) {
          // La v1 entrega el detalle actual por código, aunque aparezca en varios días de movimiento.
          if (detalle && listados0.has(it.codigo)) continue;
          listados0.add(it.codigo);
          if (necesita(await store.obtener(it.codigo), it, detalle)) pedir++;
          else omitidos++;
        }
      }
      const abiertos: Proceso[] = [];
      if (detalle && refrescar) {
        const tipo = f === "licitaciones" ? "licitacion" : "orden_compra";
        for await (const s of store.todos()) {
          const ref = (s.tipo === "licitacion" ? s.fechas.cierre : (s.fechas.creacion ?? s.fechas.publicacion))?.slice(0, 10);
          if (s.tipo === tipo && !FINALES.has(s.estado) && !listados0.has(s.codigo) && ref && ref < dia && ref >= sumarDias(dia, -REFRESCO_DIAS)) abiertos.push(s);
        }
        if (abiertos.length) listados.push({ fuente: f, desde: dia, items: abiertos, paginas: 0, refresco: true });
      }
      const rango = n ? `${inicio} a ${hasta}` : "sin días nuevos";
      const que = f === "licitaciones" ? "cerradas" : "creadas";
      desglose.push({
        fuente: f,
        consultas: n + (detalle ? pedir : 0) + abiertos.length + pend.length,
        nota: `exacto: ${n} días (${rango}) + ${detalle ? pedir : 0} detalles${notaPend} + ${abiertos.length} abiertas ${que} en los últimos ${REFRESCO_DIAS} días a refrescar; ${omitidos} ya guardados se omiten`,
      });
    }
    const consultas = desglose.reduce((a, d) => a + d.consultas, 0);
    const gastadas = cuota.intentos - antes;
    const margenReintentos = Math.ceil(((consultas - listadas) * tasaRechazo) / (1 - tasaRechazo));
    const cabeHoy = consultas - listadas + margenReintentos <= cuota.restante;
    return { opciones: op, consultas, gastadas, desglose, cabeHoy, restante: cuota.restante, listados, dia, hasta, listadas, margenReintentos };
  }

  /**
   * Con `signal`, cancelar guarda lo ya pedido y devuelve con `detenido: "cancelado"` (no rechaza). Cada lote (un día
   * o una página) se guarda antes de mover su cursor, en una sola escritura si el store tiene `guardarConCursor`.
   * Un detalle que falla por algo pasajero queda en los pendientes de su fuente, que se escriben antes que el cursor.
   */
  async ejecutar(
    plan: PlanSync,
    o: { store?: Store; alAvanzar?: (p: { fuente: FuenteSync; hechas: number; total: number }) => void; signal?: AbortSignal } = {},
  ): Promise<ResultadoSync> {
    const store = o.store ?? plan.opciones.store;
    const { signal } = o;
    const { detalle = true } = plan.opciones;
    const cuota = this.mp.cuota;
    cuota.exigir(plan.consultas - plan.listadas + (plan.margenReintentos ?? 0), "el sync");
    const antes = cuota.intentos;
    const r: ResultadoSync = { consultas: 0, nuevos: 0, actualizados: 0, omitidos: 0, errores: [] };
    /** ¿Hay que parar ya? Anota por qué. */
    const parar = (requiereRed = true) => {
      if (signal?.aborted) r.detenido = "cancelado";
      else if (requiereRed && cuota.restante < 1) r.detenido = `se acabó la cuota del día (se reinicia ${cuota.reinicia}); lo hecho quedó guardado`;
      return !!r.detenido;
    };

    let actual: FuenteSync | undefined;
    const vistos = new Set<string>();
    let base = 0;
    let inicio = 0;
    const avanzar = () =>
      o.alAvanzar?.({ fuente: actual!, hechas: base + cuota.intentos - inicio, total: plan.desglose.find((d) => d.fuente === actual)?.consultas ?? 0 });

    // Pendientes de la fuente actual. Se escriben antes de mover su cursor (para no saltarse un día con fallas) y
    // después de guardar los datos de los que salieron (para no perder uno que salió pero no alcanzó a guardarse).
    let pend: Record<string, number> = {};
    let sucio = false;
    const fijarPendientes = async () => {
      if (sucio) await store.fijarCursor(clavePendientes(actual!), JSON.stringify(pend));
      sucio = false;
    };
    const fin = async () => (await fijarPendientes(), { ...r, consultas: plan.gastadas + cuota.intentos - antes });

    /** Lo pedido de un lote, y el cursor si el lote terminó. Datos antes que cursor, o los dos juntos. */
    const guardar = async (ps: Proceso[], clave?: FuenteSync, valor?: string) => {
      if (clave && valor) await fijarPendientes();
      if (clave && valor && store.guardarConCursor) return store.guardarConCursor(ps, clave, valor);
      if (ps.length) await store.guardar(ps);
      if (clave && valor) await store.fijarCursor(clave, valor);
    };

    /**
     * Pide lo que falte de un lote (un día, una página, el refresco o los pendientes, que llegan como códigos).
     * undefined = hay que parar; lo pedido ya quedó guardado. `anotar`: si un error pasajero queda pendiente.
     */
    const lote = async (items: (Proceso | string)[], anotar = true): Promise<Proceso[] | undefined> => {
      const listos: Proceso[] = [];
      let completo = false;
      try {
        for (const it of items) {
          const codigo = typeof it === "string" ? it : it.codigo;
          if (detalle && actual !== "compra_agil") {
            if (vistos.has(codigo)) continue;
            vistos.add(codigo);
          }
          const s = await store.obtener(codigo);
          if (typeof it === "string" ? s && FINALES.has(s.estado) : !necesita(s, it, detalle)) {
            if (typeof it === "string") (delete pend[codigo], (sucio = true));
            r.omitidos++;
            continue;
          }
          if (parar(detalle)) return undefined;
          try {
            listos.push(detalle ? await this.detalle(actual!, codigo, signal) : (it as Proceso));
            if (s) r.actualizados++;
            else r.nuevos++;
            if (codigo in pend) (delete pend[codigo], (sucio = true));
          } catch (e) {
            if (signal?.aborted) return (parar(), undefined);
            if (e instanceof MercadoPublicoError && ABORTAN.has(e.tipo)) throw e;
            let error = e instanceof Error ? e.message : String(e);
            // Una respuesta inválida (p. ej. una página HTML de mantención con 200) es una caída, no un "no existe".
            if (!(e instanceof MercadoPublicoError && (e.reintentable || e.tipo === "respuesta_invalida"))) {
              if (codigo in pend) (delete pend[codigo], (sucio = true)); // permanente: reintentar no sirve
            } else if (typeof it === "string") {
              // Ya estaba pendiente: un intento más por vuelta (un pendiente que vuelve a fallar en un día no suma).
              sucio = true;
              if ((pend[codigo] = (pend[codigo] ?? 0) + 1) >= PENDIENTES_MAX) {
                delete pend[codigo];
                (r.abandonados ??= []).push(codigo);
                error += ` (se abandona tras ${PENDIENTES_MAX} vueltas con error)`;
              }
            } else if (anotar && !(codigo in pend)) (pend[codigo] = 1), (sucio = true);
            r.errores.push({ codigo, error });
          }
          if (detalle) avanzar();
        }
        completo = true;
        return listos;
      } finally {
        if (!completo) await guardar(listos); // también si se aborta: lo pedido no se pierde
      }
    };

    if (parar(false)) return fin();
    // Un cursor avanza aunque haya detalles con errores pasajeros (red, 5xx, respuesta inválida): quedan pendientes y
    // se reintentan al principio de las vueltas siguientes, sin re-listar días. Los permanentes (no_encontrado,
    // parametros…) solo se anotan.
    for (const l of plan.listados) {
      if (l.fuente !== actual) {
        if (actual) await fijarPendientes();
        actual = l.fuente;
        vistos.clear();
        pend = await leerPendientes(store, actual);
        base = plan.listados.filter((x) => x.fuente === actual && !x.refresco && !x.pendientes).length;
        inicio = cuota.intentos;
      }
      if (l.pendientes) {
        const listos = await lote(l.pendientes);
        if (!listos) return fin();
        await guardar(listos);
        await fijarPendientes();
        continue;
      }
      if (l.fuente !== "compra_agil") {
        const listos = await lote(l.items, !l.refresco);
        if (!listos) return fin();
        // El día en que se planificó no estaba completo: no se marca, la próxima vez se vuelve a listar.
        await guardar(listos, l.fuente, !l.refresco && l.desde < plan.dia ? l.desde : undefined);
        if (!l.refresco) avanzar();
        continue;
      }
      // ponytail: la v2 ordena por último cambio descendente, así que el cursor recién puede avanzar al terminar
      // todas las páginas. Si se corta, la próxima vez se re-listan las páginas, pero los detalles ya guardados se
      // saltan (mismo fecha_ultimo_cambio). Para reanudar sin re-listar haría falta un segundo cursor con cambio_hasta.
      let max = await store.cursor(l.fuente);
      for (let n = 1, items = l.items, total = l.paginas; ; n++) {
        const listos = await lote(items);
        if (!listos) return fin();
        for (const it of items) {
          const u = it.fechas.ultimoCambio;
          if (u && (!max || Date.parse(u) > Date.parse(max))) max = u;
        }
        if (n >= total) {
          // La última página va junto con el cursor.
          await guardar(listos, l.fuente, max);
          break;
        }
        await guardar(listos);
        if (parar()) return fin();
        try {
          ({ items, totalPaginas: total } = await this.mp.compraAgil.pagina(filtrosCA(l.desde, plan.hasta), n + 1, { signal }));
        } catch (e) {
          if (signal?.aborted) return (parar(), fin());
          throw e;
        }
        avanzar();
      }
      avanzar();
    }
    return fin();
  }

  private async detalle(f: FuenteSync, codigo: string, signal?: AbortSignal): Promise<Proceso> {
    const p = f === "compra_agil" ? await this.mp.compraAgil.detalle(codigo, { signal }) : await (f === "licitaciones" ? this.mp.licitaciones : this.mp.ordenes).porCodigo(codigo, { signal });
    if (!p) throw new MercadoPublicoError("no_encontrado", `${codigo} no tiene detalle`);
    return p;
  }
}
