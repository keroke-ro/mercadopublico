import { exigirCodigo, exigirDia, exigirRut, exigirUno, MercadoPublicoError } from "../errores.js";
import { desdeHoraSantiago, isoSantiago } from "../fecha.js";
import { cancelable, type Cancelable, type Transporte } from "../http.js";
import type { CompraAgil, Enriquecer } from "../modelo.js";
import { entero } from "../util.js";
import { parseCompraAgil, type EstadoCompraAgil } from "./parse.js";

export interface FiltrosCompraAgil {
  /** `oc_emitida` no sirve como filtro: la API lo rechaza con 400. */
  estado?: Exclude<EstadoCompraAgil, "oc_emitida">[];
  /** Códigos de región, 1 a 16. */
  region?: number[];
  /** Date o ISO. Sin offset se entiende como hora de Santiago. */
  publicadoDesde?: Date | string;
  publicadoHasta?: Date | string;
  /** Excluyente con `ttlCambioMs`. */
  cambioDesde?: Date | string;
  cambioHasta?: Date | string;
  /** Cambios de los últimos N ms. Excluyente con `cambioDesde`/`cambioHasta`. */
  ttlCambioMs?: number;
  /** Palabras clave en nombre y descripción. Excluyente con `id`. */
  q?: string;
  /** Código exacto. Excluyente con `q`. */
  id?: string;
  ordenarPor?: "FechaUltimaModificacion" | "FechaPublicacion";
  /** 10 a 50 (la API real rechaza menos de 10, aunque la guía no lo dice). Por defecto 50 (menos consultas). */
  tamanoPagina?: number;
  /**
   * RUT de la institución (`institucion.rut`). La API no tiene este filtro: se aplica aquí,
   * después de bajar cada página, así que NO ahorra consultas. Combínalo con `region`.
   */
  rutOrganismo?: string;
}

export interface PaginaCompraAgil {
  items: CompraAgil[];
  pagina: number;
  /** Lo que cuesta el listado completo en consultas. */
  totalPaginas: number;
  totalResultados: number;
}

const fallo = (m: string) => new MercadoPublicoError("parametros", m);
// Record y no lista: si EstadoCompraAgil gana un valor, TypeScript obliga a agregarlo aquí.
// La API real acepta todos menos `oc_emitida` (400 "Valores permitidos: …", visto el 2026-10-14).
const ESTADOS = Object.keys({ publicada: 1, cerrada: 1, desierta: 1, cancelada: 1, proveedor_seleccionado: 1 } satisfies Record<Exclude<EstadoCompraAgil, "oc_emitida">, 1>);
const rut = (x: string | null) => x?.replace(/[.\s-]/g, "").toUpperCase();

function iso(x: Date | string | undefined, campo: string): string | undefined {
  if (x === undefined) return undefined;
  try {
    if (typeof x === "string") exigirDia(x.slice(0, 10), campo);
    else if (!(x instanceof Date)) throw fallo(campo);
    // La API lee el filtro como hora de pared de Santiago aunque lleve Z (igual que las fechas que devuelve).
    return `${isoSantiago(typeof x === "string" ? desdeHoraSantiago(x) : x).slice(0, 19)}Z`; // RangeError si es inválida
  } catch {
    throw fallo(`${campo}: fecha inválida (${String(x)})`);
  }
}

/** Valida en local las combinaciones que la API rechaza, para no gastar una consulta en un 400. */
function params(f: FiltrosCompraAgil, numero: number) {
  if (!Number.isSafeInteger(numero) || numero < 1) throw fallo("El número de página debe ser un entero desde 1");
  const id = f.id === undefined ? undefined : exigirCodigo(f.id, "`id`");
  const q = typeof f.q === "string" ? f.q.trim() : undefined;
  if (f.q !== undefined && !q) throw fallo("`q` debe contener texto");
  if (id && q) throw fallo("`id` y `q` son excluyentes");
  if (f.ttlCambioMs !== undefined && (!Number.isSafeInteger(f.ttlCambioMs) || f.ttlCambioMs <= 0))
    throw fallo("`ttlCambioMs` debe ser un entero positivo");
  if (f.ttlCambioMs !== undefined && (f.cambioDesde !== undefined || f.cambioHasta !== undefined))
    throw fallo("`ttlCambioMs` y `cambioDesde`/`cambioHasta` son excluyentes");
  const tamano = f.tamanoPagina ?? 50;
  if (!Number.isInteger(tamano) || tamano < 10 || tamano > 50) throw fallo("`tamanoPagina` va de 10 a 50");
  if (f.region !== undefined && (!Array.isArray(f.region) || f.region.some((r) => !Number.isInteger(r) || r < 1 || r > 16))) throw fallo("`region` va de 1 a 16");
  if (f.estado !== undefined && !Array.isArray(f.estado)) throw fallo("`estado` debe ser una lista");
  for (const e of f.estado ?? []) exigirUno(e, ESTADOS, "estado");
  if (f.ordenarPor !== undefined) exigirUno(f.ordenarPor, ["FechaUltimaModificacion", "FechaPublicacion"], "ordenarPor");
  const publicado_desde = iso(f.publicadoDesde, "publicadoDesde");
  const publicado_hasta = iso(f.publicadoHasta, "publicadoHasta");
  const cambio_desde = iso(f.cambioDesde, "cambioDesde");
  const cambio_hasta = iso(f.cambioHasta, "cambioHasta");
  if (publicado_desde && publicado_hasta && publicado_desde > publicado_hasta) throw fallo("`publicadoDesde` es posterior a `publicadoHasta`");
  if (cambio_desde && cambio_hasta && cambio_desde > cambio_hasta) throw fallo("`cambioDesde` es posterior a `cambioHasta`");
  // Sin ninguno de estos la API responde 500 ERROR_INTERNO (visto el 2026-10-14). `rutOrganismo` no cuenta: es local.
  if (!(f.estado?.length || f.region?.length || publicado_desde || publicado_hasta || cambio_desde || cambio_hasta || f.ttlCambioMs || q || id))
    throw fallo("la API exige al menos un filtro: estado, region, publicadoDesde/Hasta, cambioDesde/Hasta, ttlCambioMs, q o id");
  return {
    estado: f.estado,
    region: f.region,
    publicado_desde, publicado_hasta, cambio_desde, cambio_hasta,
    ttl_cambio_ms: f.ttlCambioMs,
    q, id,
    ordenar_por: f.ordenarPor,
    tamano_pagina: tamano,
    numero_pagina: numero,
  };
}

export class CompraAgilApi {
  constructor(
    private readonly t: Transporte,
    private readonly enriquecer: Enriquecer = async (p) => p,
  ) {}

  /** Una página. Cuesta 1 consulta. */
  async pagina(filtros: FiltrosCompraAgil, numero: number, { signal }: Cancelable = {}): Promise<PaginaCompraAgil> {
    const buscado = filtros.rutOrganismo === undefined ? undefined : rut(exigirRut(filtros.rutOrganismo));
    const p = (await this.t.v2("compra-agil", params(filtros, numero), { signal })) as { items?: unknown; paginacion?: Record<string, unknown> } | null;
    const pag = p?.paginacion;
    const pagina = entero(pag?.numero_pagina);
    const totalPaginas = entero(pag?.total_paginas);
    const totalResultados = entero(pag?.total_resultados);
    if (
      !Array.isArray(p?.items) || pagina !== numero || totalPaginas === null || totalResultados === null ||
      totalPaginas > Math.max(1, totalResultados) || p.items.length > totalResultados ||
      (totalPaginas === 0 && totalResultados > 0) ||
      (pagina <= totalPaginas && totalResultados > 0 && !p.items.length) ||
      (pagina > totalPaginas && p.items.length > 0)
    ) {
      throw new MercadoPublicoError("respuesta_invalida", `La API no devolvió una página válida de Compra Ágil (página ${numero})`);
    }
    const opciones = { detalle: false, avisar: this.t.alEvento ? this.t.avisar : undefined };
    let items = p.items.map((x) => parseCompraAgil(x, opciones));
    if (buscado) items = items.filter((ca) => rut(ca.comprador?.rutUnidad ?? null) === buscado);
    return { items, pagina, totalPaginas, totalResultados };
  }

  /** Recorre todas las páginas; cuesta `totalPaginas` consultas. */
  async *listar(filtros: FiltrosCompraAgil, { signal }: Cancelable = {}): AsyncGenerator<CompraAgil, void, undefined> {
    for (let n = 1; ; n++) {
      const p = await this.pagina(filtros, n, { signal });
      yield* p.items;
      if (n >= p.totalPaginas) return;
    }
  }

  /** Detalle; null si no existe (igual que `porCodigo` en la v1). */
  async detalle(codigo: string, { signal }: Cancelable = {}): Promise<CompraAgil | null> {
    const p = await this.t.v2(`compra-agil/${encodeURIComponent(exigirCodigo(codigo, "código de la Compra Ágil"))}`, {}, { signal }).catch((e: unknown) => {
      if (e instanceof MercadoPublicoError && e.tipo === "no_encontrado") return null;
      throw e;
    });
    if (p === null) return null;
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new MercadoPublicoError("respuesta_invalida", `La API no devolvió el detalle de ${codigo}`);
    const proceso = parseCompraAgil(p, { detalle: true, avisar: this.t.alEvento ? this.t.avisar : undefined });
    return cancelable(this.enriquecer(proceso), signal);
  }
}
