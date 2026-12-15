import { MercadoPublicoError, type TipoError } from "./errores.js";
import { emitir, type AlEvento, type Aviso, type EstadoCircuito, type Fuente } from "./eventos.js";
import { diaSantiago, isoSantiago, proximaMedianoche } from "./fecha.js";

export const BASE_V1 = "https://api.mercadopublico.cl/servicios/v1/publico";

/** Fracciones de la cuota diaria que disparan un evento `cuota` (una vez por día cada una). */
export const UMBRALES_CUOTA = [0.8, 0.95, 1] as const;

export interface EstadoCuota {
  dia: string;
  usadas: number;
}

/**
 * Cuenta local de consultas del día (en Santiago). La API no expone cuánto queda,
 * así que esto es lo que el SDK gastó desde este proceso más el estado inicial que le pases.
 * ponytail: se supone que la cuota se reinicia a medianoche de Santiago; confirmar en M0.
 */
export class Cuota {
  private estado: EstadoCuota;
  private total = 0;
  private inicioDia = 0;
  /** Umbrales ya avisados hoy. */
  private avisados = new Set<number>();

  constructor(
    readonly limite = 10_000,
    estado?: EstadoCuota,
    private readonly ahora: () => Date = () => new Date(),
    private readonly alEvento?: AlEvento,
  ) {
    // Copia: el estado que pasa el usuario (p. ej. leído de un archivo) no se toca.
    this.estado = estado ? { ...estado } : { dia: diaSantiago(this.ahora()), usadas: 0 };
  }

  private hoy(): EstadoCuota {
    const dia = diaSantiago(this.ahora());
    if (this.estado.dia !== dia) {
      this.estado = { dia, usadas: 0 };
      this.inicioDia = this.total;
      this.avisados.clear();
    }
    return this.estado;
  }

  get usadas(): number {
    return this.hoy().usadas;
  }
  /** Intentos registrados desde que se creó el cliente, sin saldo inicial ni ajustes por cuota agotada. */
  get intentos(): number {
    return this.total;
  }
  /** Intentos registrados por este cliente en el día de Santiago. */
  get intentosHoy(): number {
    this.hoy();
    return this.total - this.inicioDia;
  }
  get restante(): number {
    return Math.max(0, this.limite - this.usadas);
  }
  get reinicia(): string {
    return proximaMedianoche(this.ahora());
  }

  registrar(n = 1): void {
    this.hoy().usadas += n;
    this.total += n;
    this.notificar();
  }

  private notificar(): void {
    const { usadas } = this.estado;
    for (const u of UMBRALES_CUOTA) {
      if (usadas < u * this.limite || this.avisados.has(u)) continue;
      this.avisados.add(u);
      emitir(this.alEvento, { tipo: "cuota", usadas, limite: this.limite, restante: this.restante });
    }
  }

  /** La API dijo que la cuota se acabó: la cuenta local pasa a agotada para no seguir consultando hoy. */
  agotar(): void {
    if (!this.restante) return;
    this.estado.usadas = this.limite;
    this.notificar();
  }

  /** Falla antes de empezar si la operación no cabe en lo que queda del día. */
  exigir(consultas: number, que = "la operación"): void {
    if (consultas > this.restante) {
      throw new MercadoPublicoError(
        "cuota_insuficiente",
        `${que} necesita unas ${consultas} consultas y quedan ${this.restante} de ${this.limite} hasta ${this.reinicia}`,
      );
    }
  }

  toJSON() {
    return { dia: this.hoy().dia, usadas: this.usadas, limite: this.limite, restante: this.restante, reinicia: this.reinicia };
  }
}

/** Ritmo adaptativo (AIMD): ante un 10500 la pausa se multiplica; tras varios éxitos seguidos baja de a poco hasta `intervaloMs`. */
export const RITMO = {
  factor: 2,
  maximoMs: 8000,
  /** Éxitos seguidos para bajar un paso. */
  exitos: 20,
  pasoMs: 250,
};

/** Circuit breaker: tras `umbral` caídas seguidas (servidor, red, respuesta inválida) la fuente se da por caída `enfriamientoMs`. */
export const CIRCUITO = { umbral: 5, enfriamientoMs: 60_000 };

/** Los reintentos no pueden pasar de esta fracción de los últimos `ventana` intentos (más `reintentos`, para arrancar). */
export const PRESUPUESTO_REINTENTOS = { fraccion: 0.3, ventana: 100 };

/** Errores que indican que el servicio está caído, no que el pedido estaba mal. */
const CAIDAS: ReadonlySet<TipoError> = new Set(["servidor", "red", "respuesta_invalida"]);

export interface Salud {
  estado: EstadoCircuito;
  fallas: number;
  /** ISO con offset de Santiago. */
  ultimaFalla?: string;
  /** Pausa actual entre consultas (solo v1 y v2). */
  intervaloMs?: number;
}

/** cerrado → abierto tras `umbral` caídas seguidas → semiabierto pasado el enfriamiento, que deja pasar una sola sonda. */
export class Circuito {
  estado: EstadoCircuito = "cerrado";
  fallas = 0;
  ultimaFalla?: string;
  private hasta = 0;

  constructor(
    readonly fuente: Fuente,
    private readonly o: { umbral?: number; enfriamientoMs?: number; ahora?: () => Date; alEvento?: AlEvento } = {},
  ) {}

  private ahora = () => (this.o.ahora?.() ?? new Date()).getTime();

  private cambiar(estado: EstadoCircuito): void {
    if (this.estado === estado) return;
    this.estado = estado;
    emitir(this.o.alEvento, { tipo: "circuito", fuente: this.fuente, estado, fallas: this.fallas });
  }

  /** Lanza "circuito_abierto" si la fuente está caída; en semiabierto la primera llamada pasa como sonda. */
  exigir(): void {
    if (this.estado === "abierto" && this.ahora() >= this.hasta) return this.cambiar("semiabierto");
    if (this.estado === "cerrado") return;
    const cuando = this.estado === "semiabierto" ? "hay una sonda en curso" : `se vuelve a probar después de ${isoSantiago(new Date(this.hasta))}`;
    throw new MercadoPublicoError("circuito_abierto", `${this.fuente} viene fallando (${this.fallas} seguidas); ${cuando}`);
  }

  exito(): void {
    this.fallas = 0;
    this.cambiar("cerrado");
  }

  falla(): void {
    this.fallas++;
    this.ultimaFalla = isoSantiago(new Date(this.ahora()));
    if (this.estado === "semiabierto" || this.fallas >= (this.o.umbral ?? CIRCUITO.umbral)) {
      this.hasta = this.ahora() + (this.o.enfriamientoMs ?? CIRCUITO.enfriamientoMs);
      this.cambiar("abierto");
    }
  }

  /**
   * Anota el resultado de un intento. Un error que no es caída (parámetros, 404, 10500…) prueba que el servicio responde.
   * Un 504 no decide: suele ser una consulta demasiado cara para el gateway, no la fuente caída, y no debe bloquear al resto.
   */
  anotar(e?: unknown): void {
    if (!(e instanceof MercadoPublicoError)) return e === undefined ? this.exito() : this.soltar();
    if (e.tipo === "cancelada" || e.tipo === "cuota_insuficiente" || e.tipo === "circuito_abierto" || e.status === 504) this.soltar();
    else if (CAIDAS.has(e.tipo)) this.falla();
    else this.exito();
  }

  /** La sonda no llegó a decidir (cancelada): la próxima llamada vuelve a ser sonda. */
  private soltar(): void {
    if (this.estado === "semiabierto") {
      this.estado = "abierto";
      this.hasta = 0;
    }
  }

  salud(): Salud {
    return { estado: this.estado, fallas: this.fallas, ...(this.ultimaFalla && { ultimaFalla: this.ultimaFalla }) };
  }
}

export interface Cancelable {
  /** Cancela la consulta en vuelo, la pausa y el backoff; rechaza con tipo "cancelada". */
  signal?: AbortSignal;
}

const cancelada = (s: AbortSignal) => new MercadoPublicoError("cancelada", "Consulta cancelada", { cause: s.reason });

/** `p`, o "cancelada" apenas `signal` aborte. */
export function cancelable<T>(p: Promise<T>, signal?: AbortSignal, alCancelar?: () => void): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((ok, mal) => {
    const fin = () => {
      alCancelar?.();
      mal(cancelada(signal));
    };
    if (signal.aborted) fin();
    else signal.addEventListener("abort", fin, { once: true });
    const quitar = () => signal.removeEventListener("abort", fin);
    p.then((v) => { quitar(); ok(v); }, (e) => { quitar(); mal(e); });
  });
}

/** Une señales; `soltar` quita los listeners del respaldo (sin AbortSignal.any) para no acumularlos en una señal larga. */
function unirSeñales(s: AbortSignal[]): { signal: AbortSignal; soltar: () => void } {
  if (typeof AbortSignal.any === "function") return { signal: AbortSignal.any(s), soltar: () => {} };
  const c = new AbortController();
  const quitar: (() => void)[] = [];
  for (const x of s) {
    if (x.aborted) c.abort(x.reason);
    else {
      const f = () => c.abort(x.reason);
      x.addEventListener("abort", f, { once: true });
      quitar.push(() => x.removeEventListener("abort", f));
    }
  }
  return { signal: c.signal, soltar: () => quitar.forEach((q) => q()) };
}

const dormirReal = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((r) => {
    if (signal?.aborted) return r(); // ya cancelada: no dejar un timer vivo
    const fin = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", fin);
      r();
    };
    const t = setTimeout(fin, ms);
    signal?.addEventListener("abort", fin, { once: true });
  });

export interface OpcionesTransporte {
  ticket: string;
  fetch?: typeof fetch;
  /** Máximo de reintentos ante 10500, 5xx o corte de red. Por defecto 4. Un 504 se repite a lo sumo una vez. */
  reintentos?: number;
  /** Base del backoff exponencial, en ms. Por defecto 1000. */
  esperaBaseMs?: number;
  /** Timeout por consulta, en ms. Por defecto 30000. */
  timeoutMs?: number;
  /**
   * Mínimo entre el inicio de una consulta y la siguiente a la misma API, en ms. Por defecto 1000; 0 desactiva el ritmo.
   * La API responde 10500 ("peticiones simultáneas", con HTTP 429) también a consultas seriales, de forma intermitente.
   * Medido el 2026-10-13: sin pausa fallan 4 de 10, con 1 s 3 de 11 y con 2 s 1 de 7. Por eso la pausa sube sola ante
   * cada 10500 (ver RITMO) y los reintentos cubren el resto, pero cada uno se cuenta en la cuota.
   */
  intervaloMs?: number;
  /** Ajustes del ritmo adaptativo. Por defecto RITMO. */
  ritmo?: Partial<typeof RITMO>;
  /** Ajustes del circuit breaker de v1 y v2. Por defecto CIRCUITO. */
  circuito?: Partial<typeof CIRCUITO>;
  /** Fracción máxima de reintentos sobre los últimos 100 intentos. Por defecto 0.3. */
  presupuestoReintentos?: number;
  limiteDiario?: number;
  /** Estado de cuota guardado de una ejecución anterior del mismo día. */
  cuota?: EstadoCuota;
  baseV1?: string;
  baseV2?: string;
  /** Recibe lo que el SDK observa de sí mismo: consultas, reintentos, ritmo, circuito, cuota, conversiones y avisos. */
  alEvento?: AlEvento;
  /** Inyectables para tests. */
  ahora?: () => Date;
  dormir?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type Params = Record<string, string | number | boolean | undefined | null | readonly (string | number)[]>;
type Api = "v1" | "v2";
type Pedido = { api: Api; url: string; visible: string; signal: AbortSignal; busqueda: boolean };
type Pendiente = { control: AbortController; interesados: number; resultado: Promise<unknown> };
type Ritmo = {
  intervaloMs: number;
  exitos: number;
  ultima: number;
  pausa?: { hasta: number; motivo: TipoError };
};

/** Serializa las tareas, incluso si la anterior falló. La cola no retiene la última respuesta. */
export function enFila() {
  let turno = Promise.resolve();
  return <T>(tarea: () => Promise<T>) => {
    const p = turno.then(tarea);
    turno = p.then(() => {}, () => {});
    return p;
  };
}

/** Cola serial + ritmo + circuito + reintentos + cuota. Todas las consultas a la API pasan por aquí, de a una. */
export class Transporte {
  readonly cuota: Cuota;
  readonly alEvento?: AlEvento;
  /** Para los parsers: convierte cada `Aviso` en un evento. */
  private avisados = new Set<string>();
  /**
   * Un aviso por (origen, tipo, ruta) por cliente: un campo nuevo en la API no puede generar un evento por proceso.
   * ponytail: por vida del cliente; si hace falta volver a verlos, crear otro cliente.
   */
  readonly avisar = ({ tipo, ...a }: Aviso): void => {
    const k = `${a.origen}|${tipo}|${a.ruta}`;
    if (this.avisados.has(k)) return;
    this.avisados.add(k);
    emitir(this.alEvento, { tipo: "aviso", aviso: tipo, ...a });
  };
  /** Uno por fuente. Los de los conversores los usa la cadena por defecto de `MercadoPublico`. */
  readonly circuitos: Record<Fuente, Circuito>;
  // Cada API espera su propio ritmo y backoff. Solo los intentos listos compiten por el turno de red.
  private readonly filas = { v1: enFila(), v2: enFila() };
  private readonly enRed = enFila();
  private readonly pendientes = new Map<string, Pendiente>();
  private readonly ritmo: Record<Api, Ritmo>;
  /** Reintentos ya concedidos que aún esperan turno y por eso no figuran en la ventana. */
  private readonly reservados = new Set<Api>();
  /** true = reintento, de los últimos PRESUPUESTO_REINTENTOS.ventana intentos. */
  private ventana: boolean[] = [];
  private readonly o: Required<Omit<OpcionesTransporte, "cuota" | "limiteDiario" | "alEvento" | "ritmo" | "circuito">> & { ritmo: typeof RITMO };

  constructor(opciones: OpcionesTransporte) {
    if (!opciones.ticket) throw new MercadoPublicoError("ticket_invalido", "Falta el ticket de la API de Mercado Público");
    this.o = {
      ticket: opciones.ticket,
      fetch: opciones.fetch ?? ((...a) => globalThis.fetch(...a)),
      reintentos: opciones.reintentos ?? 4,
      esperaBaseMs: opciones.esperaBaseMs ?? 1000,
      timeoutMs: opciones.timeoutMs ?? 30_000,
      intervaloMs: opciones.intervaloMs ?? 1000,
      ritmo: { ...RITMO, ...opciones.ritmo },
      presupuestoReintentos: opciones.presupuestoReintentos ?? PRESUPUESTO_REINTENTOS.fraccion,
      baseV1: opciones.baseV1 ?? BASE_V1,
      baseV2: opciones.baseV2 ?? BASE_V2,
      ahora: opciones.ahora ?? (() => new Date()),
      dormir: opciones.dormir ?? dormirReal,
    };
    this.alEvento = opciones.alEvento;
    this.cuota = new Cuota(opciones.limiteDiario, opciones.cuota, this.o.ahora, this.alEvento);
    const base = { ahora: this.o.ahora, alEvento: this.alEvento };
    const c = (f: Fuente, extra = {}) => new Circuito(f, { ...base, ...extra });
    this.circuitos = {
      v1: c("v1", opciones.circuito),
      v2: c("v2", opciones.circuito),
      mindicador: c("mindicador"),
      bcentral: c("bcentral"),
      paridad: c("paridad"),
    };
    const r = () => ({ intervaloMs: this.o.intervaloMs, exitos: 0, ultima: -Infinity });
    this.ritmo = { v1: r(), v2: r() };
  }

  /** GET a la API v1. El ticket va en la query. Devuelve el JSON tal cual. */
  v1<T = unknown>(ruta: string, params: Params = {}, { signal }: Cancelable = {}): Promise<T> {
    return this.pedir("v1", ruta, params, signal);
  }

  /** GET a la API v2 (Compra Ágil). El ticket va en un header. Devuelve `payload`. */
  v2<T = unknown>(ruta: string, params: Params = {}, { signal }: Cancelable = {}): Promise<T> {
    return this.pedir("v2", ruta, params, signal);
  }

  /** Estado de cada fuente: circuito, caídas seguidas, última caída y, en v1/v2, la pausa actual. */
  salud(): Record<Fuente, Salud> {
    const s = Object.fromEntries(Object.entries(this.circuitos).map(([f, c]) => [f, c.salud()])) as Record<Fuente, Salud>;
    s.v1.intervaloMs = this.ritmo.v1.intervaloMs;
    s.v2.intervaloMs = this.ritmo.v2.intervaloMs;
    return s;
  }

  private async pedir<T>(api: Api, ruta: string, params: Params, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw cancelada(signal);
    const url = armarUrl(api === "v1" ? this.o.baseV1 : this.o.baseV2, ruta, params);
    const visible = url.href;
    const clave = `${api}:${visible}`;
    let pedido = this.pendientes.get(clave);
    if (pedido) {
      pedido.interesados++;
      emitir(this.alEvento, { tipo: "compartida", fuente: api, url: visible });
    } else {
      if (api === "v1") url.searchParams.set("ticket", this.o.ticket);
      const control = new AbortController();
      const recibido = this.o.ahora().getTime();
      const busqueda = api === "v2" && url.searchParams.has("q");
      const datos = { api, url: url.href, visible, signal: control.signal, busqueda };
      const resultado = this.filas[api](async () => {
        try {
          return await this.consultar(datos, recibido);
        } finally {
          this.reservados.delete(api);
          // Si se cancelaron todos, ya puede haber otro pedido de la misma URL.
          if (this.pendientes.get(clave)?.control === control) this.pendientes.delete(clave);
        }
      });
      pedido = { control, interesados: 1, resultado };
      this.pendientes.set(clave, pedido);
    }
    const valor = await cancelable(pedido.resultado, signal, () => {
      if (--pedido.interesados === 0) {
        if (this.pendientes.get(clave) === pedido) this.pendientes.delete(clave);
        pedido.control.abort(signal?.reason);
      }
    });
    // Los parsers exponen raw. Un consumidor nunca debe poder modificar el resultado de otro.
    return (pedido.interesados > 1 ? structuredClone(valor) : valor) as T;
  }

  private async consultar(pedido: Pedido, desde: number): Promise<unknown> {
    const { api, signal } = pedido;
    const circuito = this.circuitos[api];
    const ritmo = this.ritmo[api];
    let reintentarDesde = -Infinity;
    for (let intento = 1; ; intento++) {
      if (signal.aborted) throw cancelada(signal);
      // La cuota primero: si fallara después de pasar el circuito a semiabierto, la sonda quedaría tomada para siempre.
      this.cuota.exigir(1, "la consulta");
      const ahora = this.o.ahora().getTime();
      const pausa = ritmo.pausa;
      if (pausa && pausa.hasta - ahora > this.o.timeoutMs) {
        throw new MercadoPublicoError(pausa.motivo, `La API ${api} pidió esperar antes de volver a consultar (Retry-After)`, { reintentarEnMs: pausa.hasta - ahora });
      }
      circuito.exigir();
      try {
        const espera = Math.max(ritmo.ultima + ritmo.intervaloMs, pausa?.hasta ?? -Infinity, reintentarDesde) - ahora;
        if (espera > 0) await cancelable(this.o.dormir(espera, signal), signal);
        const r = await this.enRed(() => this.unaVez(pedido, intento, desde));
        circuito.anotar();
        this.ajustarRitmo(api, true);
        return r;
      } catch (e) {
        circuito.anotar(e);
        if (!(e instanceof MercadoPublicoError) || !e.reintentable) throw e;
        if (e.tipo === "simultaneas") this.ajustarRitmo(api, false);
        desde = this.o.ahora().getTime();
        // Se respeta también si se canceló la espera o el usuario desactivó los reintentos.
        if (e.reintentarEnMs) ritmo.pausa = { hasta: desde + e.reintentarEnMs, motivo: e.tipo };
        if (intento > this.o.reintentos || (e.reintentarEnMs ?? 0) > this.o.timeoutMs) throw e;
        // El gateway corta búsquedas de texto de Compra Ágil a los ~30 s incluso con filtros.
        // Repetirlas al llegar al límite vuelve a costar otros 30 s, también si ganó el timeout local.
        const timeout = e.tipo === "red" && e.cause instanceof Error && e.cause.name === "TimeoutError";
        if (pedido.busqueda && (e.status === 504 || timeout)) throw e;
        if (e.status === 504 && intento > 1) throw e;
        // Con el circuito recién abierto o sin presupuesto, se entrega el error real en vez de esperar para nada.
        if (circuito.estado === "abierto" || !this.hayPresupuesto() || !this.cuota.restante) throw e;
        this.reservados.add(api);
        // Backoff exponencial con jitter: entre la mitad y el total de base·2^(intento-1).
        const base = this.o.esperaBaseMs * 2 ** (intento - 1);
        const esperaMs = Math.max(e.reintentarEnMs ?? 0, Math.round(base / 2 + Math.random() * (base / 2)));
        reintentarDesde = desde + esperaMs;
        emitir(this.alEvento, { tipo: "reintento", fuente: api, motivo: e.tipo, intento: intento + 1, esperaMs });
      }
    }
  }

  private anotarIntento(reintento: boolean): void {
    this.ventana.push(reintento);
    if (this.ventana.length > PRESUPUESTO_REINTENTOS.ventana) this.ventana.shift();
  }

  /** ¿Cabe un reintento más? Siempre caben `reintentos` en la ventana, para que una sola consulta pueda usarlos. */
  private hayPresupuesto(): boolean {
    const usados = this.reservados.size + this.ventana.filter(Boolean).length;
    return usados < Math.max(this.o.reintentos, this.o.presupuestoReintentos * this.ventana.length);
  }

  private ajustarRitmo(api: Api, ok: boolean): void {
    const r = this.ritmo[api];
    const { factor, maximoMs, exitos, pasoMs } = this.o.ritmo;
    const antes = r.intervaloMs;
    if (!ok) {
      r.exitos = 0;
      r.intervaloMs = Math.min(Math.max(maximoMs, this.o.intervaloMs), r.intervaloMs * factor);
    } else if (++r.exitos >= exitos && r.intervaloMs > this.o.intervaloMs) {
      r.exitos = 0;
      r.intervaloMs = Math.max(this.o.intervaloMs, r.intervaloMs - pasoMs);
    }
    if (r.intervaloMs !== antes) emitir(this.alEvento, { tipo: "ritmo", fuente: api, intervaloMs: r.intervaloMs });
  }

  private async unaVez({ url, visible, api, signal }: Pedido, intento: number, desde: number): Promise<unknown> {
    if (signal.aborted) throw cancelada(signal);
    // La otra API pudo consumir la última consulta mientras esperábamos turno.
    this.cuota.exigir(1, "la consulta");
    this.reservados.delete(api);
    this.anotarIntento(intento > 1);
    const t0 = this.o.ahora().getTime();
    this.ritmo[api].ultima = t0;
    this.ritmo[api].pausa = undefined;
    this.cuota.registrar();
    let status: number | null = null;
    const host = new URL(url).host;
    let soltar = () => {};
    try {
      let res: Response;
      const senal = unirSeñales([signal, AbortSignal.timeout(this.o.timeoutMs)]);
      soltar = senal.soltar;
      const headers: Record<string, string> = { accept: "application/json" };
      if (api === "v2") headers[HEADER_TICKET_V2] = this.o.ticket;
      try {
        res = await cancelable(this.o.fetch(url, { headers, signal: senal.signal }), senal.signal);
      } catch (e) {
        if (signal.aborted) throw cancelada(signal);
        throw new MercadoPublicoError("red", `No se pudo conectar con ${host}`, { cause: this.sinTicket(senal.signal.reason ?? e) });
      }
      status = res.status;
      let texto: string;
      try {
        texto = await cancelable(res.text(), senal.signal);
      } catch (e) {
        if (signal.aborted) throw cancelada(signal);
        throw new MercadoPublicoError("red", `Se cortó la respuesta de ${host}`, { cause: this.sinTicket(senal.signal.reason ?? e) });
      }
      let cuerpo: unknown;
      try {
        cuerpo = texto ? JSON.parse(texto) : undefined;
      } catch {
        if (res.ok) throw new MercadoPublicoError("respuesta_invalida", "La API respondió algo que no es JSON", { status: res.status });
      }
      const error = clasificar(res.status, cuerpo, api, retryAfter(res.headers?.get("retry-after"), this.o.ahora()));
      if (error?.tipo === "cuota_agotada") this.cuota.agotar();
      if (error) throw error;
      return api === "v2" ? (cuerpo as { payload?: unknown }).payload : cuerpo;
    } finally {
      soltar();
      emitir(this.alEvento, { tipo: "consulta", fuente: api, url: visible, status, ms: this.o.ahora().getTime() - t0, esperaMs: t0 - desde, intento });
    }
  }

  /**
   * Copia del error de red sin el ticket: Bun guarda la URL completa en `path` y Deno la pone en el mensaje, y la v1
   * lleva el ticket en la URL. Se conserva nombre, mensaje y `code` (también el de `cause`), que es lo útil para depurar.
   */
  private sinTicket(e: unknown): Error {
    const codificado = new URLSearchParams({ ticket: this.o.ticket }).toString().slice("ticket=".length);
    const tapar = (t: unknown) => String(t ?? "").replaceAll(codificado, "***").replaceAll(this.o.ticket, "***");
    const x = (e ?? {}) as { name?: string; message?: string; code?: string; cause?: { code?: string } };
    const limpio = new Error(tapar(x.message ?? e), x.cause?.code ? { cause: { code: tapar(x.cause.code) } } : undefined) as Error & { code?: string };
    limpio.name = x.name ?? "Error";
    if (x.code) limpio.code = tapar(x.code);
    return limpio;
  }
}

// Según la Guía API Compra Ágil v2 v3.0 (mayo 2026), ver docs/api-notes.md §3.
export const BASE_V2 = "https://api2.mercadopublico.cl/v2";
export const HEADER_TICKET_V2 = "ticket";

function armarUrl(base: string, ruta: string, params: Params): URL {
  const url = new URL(`${base.replace(/\/$/, "")}/${ruta.replace(/^\//, "")}`);
  url.hash = "";
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) continue;
    url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  // El ticket solo lo aporta el cliente. Ni la clave compartida ni los eventos deben contenerlo.
  for (const k of [...url.searchParams.keys()]) if (k.toLowerCase() === "ticket") url.searchParams.delete(k);
  url.searchParams.sort();
  return url;
}

function retryAfter(valor: string | null | undefined, ahora: Date): number | undefined {
  if (!valor) return;
  if (/^\d+$/.test(valor)) {
    const ms = Number(valor) * 1000;
    return Number.isSafeInteger(ms) ? ms : undefined;
  }
  // No dejar que Date.parse interprete, por ejemplo, "-1" como enero de 2001.
  if (!/GMT$/i.test(valor)) return;
  const fecha = Date.parse(valor);
  if (Number.isFinite(fecha)) return Math.max(0, fecha - ahora.getTime());
}

const TICKET_INVALIDO = /ticket.*(no es v[aá]lido|no v[aá]lido|inv[aá]lido|no existe)/;
const CUOTA_AGOTADA = /cuota|l[ií]mite (diario|de (solicitudes|peticiones|consultas))/;

/**
 * Error de cualquiera de los dos formatos: v1 {Codigo, Mensaje} o v2 {success:"NOK", errors:[{codigo, mensaje}]}.
 * Decide primero por código y status; el texto del mensaje es el último recurso porque la v1 no documenta sus códigos.
 */
function clasificar(status: number, cuerpo: unknown, api: Api, reintentarEnMs?: number): MercadoPublicoError | undefined {
  const c = cuerpo && typeof cuerpo === "object" && !Array.isArray(cuerpo) ? (cuerpo as Record<string, unknown>) : undefined;
  let codigo: number | string | undefined;
  let mensaje: string | undefined;
  if (api === "v1" && c && ("Codigo" in c || (status === 429 && "Mensaje" in c)) && !("Listado" in c)) {
    codigo = c.Codigo as number | string;
    mensaje = String(c.Mensaje ?? "");
  } else if (api === "v2" && c && c.success !== "OK" && c.success !== true && (c.errors || c.success === "NOK" || c.success === "ERROR")) {
    // success llega como "NOK" (error del pedido) o "ERROR" (falla interna, visto con HTTP 500).
    const errs = (Array.isArray(c.errors) ? c.errors : c.errors ? [c.errors] : []) as ({ codigo?: string; mensaje?: string } | string | null)[];
    codigo = typeof errs[0] === "object" ? errs[0]?.codigo : undefined;
    mensaje = errs.map((e) => (typeof e === "object" && e ? (e.mensaje ?? JSON.stringify(e)) : String(e))).join("; ");
  } else if (api === "v2" && c && status >= 400 && typeof c.mensaje === "string") {
    // Error de la v2 sin sobre: {"codigo":"ERROR_INTERNO","mensaje":"…"}.
    codigo = c.codigo as string | undefined;
    mensaje = c.mensaje;
  }
  if (status < 400 && mensaje === undefined) {
    return c ? undefined : new MercadoPublicoError("respuesta_invalida", "La API respondió un JSON inesperado", { status });
  }

  const texto = (mensaje ?? "").toLowerCase();
  let tipo: TipoError;
  const codigoHttp5xx = Number(codigo) >= 500 && Number(codigo) < 600;
  // 10500 / simultáneas siempre es transitorio, incluso si llega con HTTP 429 en v2.
  if (Number(codigo) === 10500 || /simult[aá]ne/.test(texto)) tipo = "simultaneas";
  else if (CUOTA_AGOTADA.test(texto) && (status === 429 || codigo !== undefined)) tipo = "cuota_agotada";
  // En v2 un 429 sin indicio de simultaneidad significa cuota agotada (guía §4.2).
  else if (api === "v2" && (status === 429 || Number(codigo) === 429)) tipo = "cuota_agotada";
  // Un 429 de la v1 sin mensaje de cuota (cuerpo vacío, HTML de un proxy, 10500 cortado) es freno por ritmo: se reintenta.
  else if (api === "v1" && status === 429) tipo = "simultaneas";
  else if (status === 401 || status === 403 || (api === "v2" && [401, 403].includes(Number(codigo)))) tipo = "ticket_invalido";
  else if (api === "v1" && codigo !== undefined && TICKET_INVALIDO.test(texto)) tipo = "ticket_invalido";
  // En la v1 el status HTTP no es confiable: un Codigo propio (10300…) es error del pedido aunque venga con 500.
  // Un Codigo que es un 5xx HTTP, en cambio, es falla del servidor.
  else if (api === "v1" && codigo !== undefined && !codigoHttp5xx) tipo = "parametros";
  else if (status === 404 || (api === "v2" && Number(codigo) === 404)) tipo = "no_encontrado";
  else if (status >= 500 || codigoHttp5xx || (api === "v2" && c?.success === "ERROR")) tipo = "servidor";
  else if (mensaje !== undefined || status === 400 || status === 422) tipo = "parametros";
  else tipo = "respuesta_invalida";

  const sinMensaje = status === 504 ? "La API no respondió a tiempo (HTTP 504). Si la consulta es amplia, acótala con región o fechas" : status < 400 ? "La API rechazó la consulta" : `HTTP ${status}`;
  return new MercadoPublicoError(tipo, mensaje || sinMensaje, { status, codigo, reintentarEnMs });
}
