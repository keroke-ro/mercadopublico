# Guía

[Inicio](index.md) · [Modelo](modelo.md) · [Sync](sync.md) · [CLI](cli.md) · [MCP](mcp.md) · [OCDS](ocds.md) · [Radar](radar.md) · [Contrato](contrato.md) · [Resiliencia](resiliencia.md) · [Testing](testing.md)

## Cliente

```ts
import { MercadoPublico } from "mercadopublico";

const mp = new MercadoPublico({ ticket: process.env.MP_TICKET! });
```

| Opción | Por defecto | Para qué |
|---|---|---|
| `ticket` | (obligatorio) | Tu ticket de la API. Va en la URL en la v1 y en un header en la v2. |
| `conversor` | mindicador.cl; si falla, el Banco Central; y si no, la paridad mensual de ChileCompra | Cómo pasar UF, UTM, USD y EUR a pesos. `false` no convierte. Ver [Modelo](modelo.md#conversores). |
| `reintentos` | `4` | Máximo ante 10500, 5xx o cortes de red. Un 504 se repite a lo sumo una vez. En búsquedas de texto de Compra Ágil se evita repetir un 504 o un timeout. |
| `intervaloMs` | `1000` | Mínimo entre el inicio de una consulta y la siguiente a la misma API. La API da 10500 de forma intermitente aun con consultas seriales; con pausa pasa menos (medido: 4 de 10 sin pausa, 3 de 11 con 1 s). `0` desactiva la pausa y el ritmo adaptativo. |
| `ritmo` | `RITMO`: `{ factor: 2, maximoMs: 8000, exitos: 20, pasoMs: 250 }` | Ritmo adaptativo: ante un 10500 la pausa se multiplica por `factor` hasta `maximoMs`; tras `exitos` consultas seguidas sin 10500 baja `pasoMs` hasta `intervaloMs`. Puedes pasar solo lo que cambias. |
| `esperaBaseMs` | `1000` | Base del backoff: la espera antes del reintento `n` es al azar entre la mitad y el total de `esperaBaseMs · 2^(n−1)` (1, 2, 4 y 8 s). |
| `presupuestoReintentos` | `0.3` | Los reintentos no pasan de esta fracción de los últimos 100 intentos. Sin presupuesto, se entrega el error sin esperar. |
| `circuito` | `CIRCUITO`: `{ umbral: 5, enfriamientoMs: 60000 }` | Circuit breaker de v1 y v2: tras `umbral` caídas seguidas (5xx, red, respuesta inválida), la fuente falla al tiro con `circuito_abierto` durante `enfriamientoMs`. |
| `timeoutMs` | `30000` | Tiempo por intento, incluida la descarga del cuerpo. Para limitar el tiempo total, incluida la cola, pasa un `signal`. |
| `limiteDiario` | `10000` | Consultas por día del ticket. |
| `cuota` | — | `{ dia, usadas }` guardado de una ejecución anterior del mismo día. |
| `fetch` | `globalThis.fetch` | Para inyectar un `fetch` propio (proxy, tests). |
| `alEvento` | — | `(e: Evento) => void`. Recibe lo que el SDK observa de sí mismo: consultas, reintentos, ritmo, circuito, cuota, conversiones y avisos de cambios en la API. Ver [Resiliencia](resiliencia.md#observar-con-alevento). |

`mp.salud()` dice, sin gastar consultas, el estado del circuito, las caídas seguidas y la pausa actual de cada fuente (v1, v2 y los conversores de montos). Ver [Resiliencia](resiliencia.md#salud-mpsalud).

### Compartir solicitudes

Reutiliza un cliente por ticket. Las llamadas al mismo GET comparten el trabajo que aún está pendiente, incluidos los reintentos. El orden de los parámetros en la URL no cambia la identidad del pedido. Las páginas, versiones de API y clientes distintos se mantienen separados.

```ts
const [a, b] = await Promise.all([
  mp.licitaciones.activas(),
  mp.licitaciones.porEstado("activas", { signal: AbortSignal.timeout(5000) }),
]);
// Si ambas terminan bien, a y b son copias independientes, incluido raw.
```

En este ejemplo, si vence el plazo de la segunda llamada, `Promise.all` rechaza y la primera sigue en curso. Usa `Promise.allSettled` si quieres leer los resultados por separado. El SDK libera la respuesta al terminar. La siguiente consulta vuelve a la API. La [caché del servidor MCP](mcp.md) es independiente.

### La cuota entre ejecuciones

`mp.cuota.intentos` cuenta los intentos registrados desde la creación del cliente, incluso si cambia el día. `mp.cuota.intentosHoy` cuenta solo los del día de Santiago. Ambos excluyen el estado inicial y los ajustes por cuota agotada. Para medir una operación en un cliente sin otro tráfico, resta el contador de intentos al empezar del contador al terminar.

`mp.cuota` cuenta lo que gastó este proceso. Para que la cuenta sobreviva, y que no se pierda si el script se cae, usa `cuotaArchivo`. Lee el archivo al abrir y guarda tras cada consulta. Al guardar, suma lo gastado a lo que diga el archivo en ese momento, en vez de sobrescribirlo: así otro proceso con el mismo ticket no pierde su parte. Es lo mismo que usa la CLI.

```ts
import { MercadoPublico, cuotaArchivo } from "mercadopublico";

const archivo = await cuotaArchivo("cuota.json"); // la de la CLI: ~/.mercadopublico/cuota.json
const mp = new MercadoPublico({ ticket: process.env.MP_TICKET!, cuota: archivo.estado, alEvento: archivo.alEvento });
try {
  // … tus consultas …
} finally {
  await archivo.guardar(); // espera la última escritura
}
```

Si ya tienes tu propio `alEvento`, llama a `archivo.alEvento(e)` desde él. Solo funciona en Node, Bun y Deno.

Si `dia` ya no es hoy en Santiago, la cuenta parte de cero sola. La CLI hace lo mismo con `~/.mercadopublico/cuota.json`.

## Validación y cancelación

Todo método valida sus parámetros antes de consultar: un día que no existe (`"2026-02-30"`), un código vacío o con espacios, un RUT mal formado, un estado desconocido o filtros de Compra Ágil fuera de rango fallan con `parametros` sin gastar ninguna consulta.

Todo método que consulta la API acepta `signal` en su último argumento. Al dispararse, rechaza con `cancelada`:

```ts
const lic = await mp.licitaciones.porCodigo("1509-5-L114", { signal: AbortSignal.timeout(10_000) });
const ocs = await mp.ordenes.porOrganismo("7248", { dia: "2026-10-01", signal: AbortSignal.timeout(10_000) });
for await (const ca of mp.compraAgil.listar({ q: "papel" }, { signal: AbortSignal.timeout(60_000) })) console.log(ca.codigo);
```

Detalle en [Resiliencia](resiliencia.md#cancelar-consultas).

## Licitaciones

Cada método gasta 1 consulta. Los listados traen solo código, nombre, estado y cierre; el resto queda en `null` hasta que pidas el detalle.

```ts
const lic = await mp.licitaciones.porCodigo("1509-5-L114"); // Licitacion | null, con montos convertidos
const hoy = await mp.licitaciones.activas(); // publicadas hoy
const delDia = await mp.licitaciones.delDia("2026-10-01");
const adjudicadas = await mp.licitaciones.delDia("2026-10-01", { estado: "adjudicada" });
const desiertas = await mp.licitaciones.porEstado("desierta", { dia: "2026-10-01" }); // sin dia: hoy
const deUnOrganismo = await mp.licitaciones.porOrganismo("7248", { dia: "2026-10-01" });
const deUnProveedor = await mp.licitaciones.porProveedor("17793", { dia: "2026-10-01" });
```

Estados para filtrar: `publicada`, `cerrada`, `desierta`, `adjudicada`, `revocada`, `suspendida`, `todos`, `activas`.

## Órdenes de compra

Igual que licitaciones, sin `activas`. Cada método gasta 1 consulta.

```ts
const oc = await mp.ordenes.porCodigo("2097-241-SE14"); // OrdenCompra | null
const enviadas = await mp.ordenes.delDia("2026-10-01");
const todasDeHoy = await mp.ordenes.porEstado("todos");
const aceptadas = await mp.ordenes.porEstado("aceptada", { dia: "2026-10-01" });
```

Estados para filtrar: `enviada_proveedor`, `aceptada`, `cancelada`, `recepcion_conforme`, `pendiente_recepcion`, `recepcion_parcial`, `recepcion_conforme_incompleta`, `todos`. El SDK los traduce al valor que pide la API (dos de ellos con la errata de la documentación).

## Empresas

```ts
const prov = await mp.empresas.buscarProveedor("76.123.456-7"); // { codigo, nombre } | null
if (prov) await mp.ordenes.porProveedor(prov.codigo, { dia: "2026-10-01" });

const compradores = await mp.empresas.buscarComprador(); // { codigo, nombre }[], todos los organismos
```

`buscarProveedor` acepta el RUT con o sin puntos y guion; `formatearRut` lo deja como lo pide la API (`70.017.820-k`).

## Compra Ágil (v2)

```ts
// Una página: 1 consulta.
const p = await mp.compraAgil.pagina({ region: [13], estado: ["publicada"] }, 1);
p.items; p.totalPaginas; p.totalResultados;

// Todas las páginas: totalPaginas consultas.
for await (const ca of mp.compraAgil.listar({ q: "papel", publicadoDesde: "2026-10-01" })) {
  console.log(ca.codigo, ca.monto);
}

// Detalle con ítems y cotizaciones: 1 consulta.
const ca = await mp.compraAgil.detalle("1057539-228-COT26"); // null si no existe
ca?.cotizaciones; // [{ proveedor, monto, seleccionada, productos }]
ca?.ordenCompra; // código o id de la OC; ver nota abajo
```

Filtros (`FiltrosCompraAgil`): `estado`, `region` (1 a 16), `publicadoDesde`/`publicadoHasta`, `cambioDesde`/`cambioHasta` o `ttlCambioMs`, `q` o `id`, `ordenarPor`, `tamanoPagina` (10 a 50, por defecto 50: la API real rechaza menos de 10) y `rutOrganismo`. Las fechas aceptan `Date` o ISO; sin offset se leen como hora de Santiago. Hace falta al menos un filtro que llegue a la API (todos menos `ordenarPor`, `tamanoPagina` y `rutOrganismo`): sin ninguno, la API responde 500. `estado` no acepta `oc_emitida`, porque la API lo rechaza.

- El SDK valida los filtros antes de gastar cuota. Rechaza fechas inválidas o invertidas, páginas inferiores a 1, texto vacío, intervalos de cambio no positivos y combinaciones incompatibles como `q` con `id` o `ttlCambioMs` con cualquiera de los dos límites de cambio.
- Si tienes el código exacto usa `mp.compraAgil.detalle(codigo)`. Para explorar resultados pide primero una `pagina` y mira `totalPaginas` antes de recorrerlas todas. Una búsqueda por `q` puede agotar el tiempo del servidor incluso con fechas acotadas.
- `rutOrganismo` no existe en la API: se filtra después de bajar cada página y no ahorra consultas. Combínalo con `region`.
- `codigo_orden_compra` llega en `null` aunque la OC exista. `ordenCompra` usa `id_orden_compra` cuando falta el código.
- `detalle` devuelve `null` si el código no existe, igual que `porCodigo` en la v1.

## Códigos

Las tablas de la v1, con las contradicciones de la documentación ya resueltas (cada corrección tiene su test):

```ts
import { codigos } from "mercadopublico";

codigos.TIPO_LICITACION.LE; // "Licitación Pública igual o superior a 100 UTM e inferior a 1.000 UTM"
codigos.REGION[13]; // "Metropolitana"
codigos.glosa(codigos.MODALIDAD_PAGO, 6); // "Contra Entrega Conforme"
codigos.regionCodigo("Región Metropolitana de Santiago"); // 13
```

## Errores

Todo error de la API o de la cuota es un `MercadoPublicoError` con `tipo`, `status` (HTTP), `codigo` (el de la API, p. ej. 10500) y `reintentable`. El campo opcional `reintentarEnMs` informa la pausa solicitada por el servidor. El tipo indica si la falla puede ser transitoria. El presupuesto, la cuota y la clase de consulta determinan si el SDK vuelve a intentarlo.

```ts
import { MercadoPublicoError } from "mercadopublico";

try {
  await mp.licitaciones.activas();
} catch (e) {
  if (e instanceof MercadoPublicoError && e.tipo === "cuota_agotada") {
    console.log("Sin cuota hasta", mp.cuota.reinicia);
  } else throw e;
}
```

| `tipo` | Cuándo | ¿Se reintenta? |
|---|---|---|
| `ticket_invalido` | Falta el ticket, 401, 403 o un mensaje que habla del ticket | No |
| `cuota_agotada` | 429 de v2 o mensaje de cuota agotada | No |
| `cuota_insuficiente` | El SDK se negó antes de gastar: la operación no cabe en lo que queda hoy | No |
| `simultaneas` | Código 10500: dos consultas a la vez | Sí |
| `no_encontrado` | 404 | No |
| `parametros` | 400 o 422, o parámetros inválidos detectados en local (sin gastar consulta) | No |
| `servidor` | 5xx, también la v2 con `success: "ERROR"` | Sí |
| `red` | Corte de red o timeout | Sí |
| `respuesta_invalida` | La API respondió algo que no es JSON o no se entiende (por ejemplo, HTML de mantención con 200) | No |
| `circuito_abierto` | La fuente viene cayéndose (5 caídas seguidas): el SDK no consulta hasta que pase el enfriamiento | No; prueba de nuevo después de la hora que dice el mensaje |
| `cancelada` | Se disparó tu `signal` | No |

Los reintentos usan backoff exponencial con jitter, con un tope de reintentos sobre los últimos 100 intentos, y cada intento cuenta en la cuota. Un error de la v1 se detecta por el cuerpo (`{Codigo, Mensaje}`) aunque llegue con HTTP 200. Qué pasa en cada falla, en [Resiliencia](resiliencia.md).
