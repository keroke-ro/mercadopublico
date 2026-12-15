import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diaSantiago } from "../src/fecha.js";
import { cuotaArchivo, storeArchivo } from "../src/store.js";
import { parseLicitacion } from "../src/v1/parse.js";

const lic = (codigo: string) => parseLicitacion({ CodigoExterno: codigo, Nombre: codigo, CodigoEstado: 5 });
const dir = () => mkdtempSync(join(tmpdir(), "mp-store-"));

describe("storeArchivo", () => {
  it("persiste procesos y cursor juntos, y se relee igual", async () => {
    const ruta = join(dir(), "mp.json");
    const s = await storeArchivo(ruta);
    await s.guardarConCursor!([lic("A")], "licitaciones", "2026-06-01");
    await s.guardar([lic("B")]);
    await s.cerrar!();
    const t = await storeArchivo(ruta);
    expect((await t.obtener("A"))?.codigo).toBe("A");
    expect((await t.obtener("B"))?.codigo).toBe("B");
    expect(await t.cursor("licitaciones")).toBe("2026-06-01");
    await t.cerrar!();
  });

  it("un segundo proceso no puede abrir el mismo store; tras cerrar sí", async () => {
    const ruta = join(dir(), "mp.json");
    const s = await storeArchivo(ruta);
    const lock = JSON.parse(readFileSync(`${ruta}.lock`, "utf8"));
    expect(lock).toMatchObject({ pid: process.pid, host: hostname() });
    await expect(storeArchivo(ruta)).rejects.toThrow(/en uso por otro proceso/);
    await s.cerrar!();
    expect(existsSync(`${ruta}.lock`)).toBe(false);
    await expect(s.guardar([lic("A")])).rejects.toThrow(/cerró/);
    await (await storeArchivo(ruta)).cerrar!();
  });

  it("roba un lock de un proceso muerto o que dejó de renovarlo", async () => {
    const ruta = join(dir(), "mp.json");
    const muerto = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(`${ruta}.lock`, JSON.stringify({ pid: muerto, host: hostname(), desde: "2026-01-01T00:00:00Z" }));
    await (await storeArchivo(ruta)).cerrar!();

    writeFileSync(`${ruta}.lock`, JSON.stringify({ pid: process.pid, host: "otra-maquina" }));
    await expect(storeArchivo(ruta)).rejects.toThrow(/en uso/);
    const viejo = new Date(Date.now() - 11 * 60_000);
    utimesSync(`${ruta}.lock`, viejo, viejo);
    await (await storeArchivo(ruta)).cerrar!();
  });

  it("un proceso vivo de esta máquina no pierde el lock aunque lleve más de 10 min sin renovarlo (suspendido)", async () => {
    const ruta = join(dir(), "mp.json");
    const viejo = new Date(Date.now() - 60 * 60_000);
    writeFileSync(`${ruta}.lock`, JSON.stringify({ pid: process.pid, host: hostname() }));
    utimesSync(`${ruta}.lock`, viejo, viejo);
    await expect(storeArchivo(ruta)).rejects.toThrow(/en uso/);

    writeFileSync(`${ruta}.lock`, JSON.stringify({ host: hostname() })); // sin pid: solo queda la antigüedad
    utimesSync(`${ruta}.lock`, viejo, viejo);
    await (await storeArchivo(ruta)).cerrar!();
  });

  it("si le quitaron el lock, no escribe: falla claro y deja intacto el store del otro", async () => {
    const ruta = join(dir(), "mp.json");
    const s = await storeArchivo(ruta);
    await s.guardar([lic("A")]);
    const otro = JSON.stringify({ pid: 1, host: "otra-maquina", desde: "2026-10-13T00:00:00Z" });
    writeFileSync(`${ruta}.lock`, otro);
    writeFileSync(ruta, '{"procesos":{},"cursores":{"del":"otro"}}');
    await expect(s.guardar([lic("B")])).rejects.toThrow(/Se perdió el lock.*otra-maquina/);
    expect(readFileSync(ruta, "utf8")).toBe('{"procesos":{},"cursores":{"del":"otro"}}');
    expect(readFileSync(`${ruta}.lock`, "utf8")).toBe(otro);
    expect(existsSync(`${ruta}.${process.pid}.tmp`)).toBe(false);
    await s.cerrar!(); // no borra el lock ajeno
    expect(readFileSync(`${ruta}.lock`, "utf8")).toBe(otro);
  });

  it("escribe a un temporal propio del proceso: no toca el .tmp de otro", async () => {
    const ruta = join(dir(), "mp.json");
    writeFileSync(`${ruta}.tmp`, "ajeno");
    const s = await storeArchivo(ruta);
    await s.guardar([lic("A")]);
    await s.cerrar!();
    expect(readFileSync(`${ruta}.tmp`, "utf8")).toBe("ajeno");
    expect(existsSync(`${ruta}.${process.pid}.tmp`)).toBe(false);
  });

  it("un archivo dañado se aparta y falla con un mensaje claro, sin partir vacío en silencio", async () => {
    const d = dir();
    const ruta = join(d, "mp.json");
    writeFileSync(ruta, '{"procesos": {"A": ');
    await expect(storeArchivo(ruta)).rejects.toThrow(/dañado.*corrupto-/);
    const aparte = readdirSync(d).filter((f) => f.startsWith("mp.json.corrupto-"));
    expect(aparte).toHaveLength(1);
    expect(readFileSync(join(d, aparte[0]!), "utf8")).toBe('{"procesos": {"A": ');
    expect(existsSync(ruta)).toBe(false);
    expect(existsSync(`${ruta}.lock`)).toBe(false);

    writeFileSync(ruta, "[]"); // JSON válido pero no es un store
    await expect(storeArchivo(ruta)).rejects.toThrow(/dañado/);
  });
});

describe("storeArchivo: escrituras y reuso", () => {
  it("escribe por trozos el mismo JSON que JSON.stringify y no reescribe si nada cambió", async () => {
    const ruta = join(dir(), "mp.json");
    const s = await storeArchivo(ruta);
    const relleno = "ñ".repeat(3000); // 500 procesos de 3 KB: más de un trozo
    const ps = Array.from({ length: 500 }, (_, i) => ({ ...lic(`${i}-1-LE26`), descripcion: relleno }));
    await s.guardarConCursor!(ps, "licitaciones", "2026-06-01");
    expect(readFileSync(ruta, "utf8")).toBe(JSON.stringify({ procesos: Object.fromEntries(ps.map((p) => [p.codigo, p])), cursores: { licitaciones: "2026-06-01" } }));

    const antes = statSync(ruta).ino; // cada escritura es un rename: cambia el inodo
    await s.fijarCursor("licitaciones", "2026-06-01");
    await s.guardar([]);
    await s.guardarConCursor!([], "licitaciones", "2026-06-01");
    expect(statSync(ruta).ino).toBe(antes);
    await s.fijarCursor("licitaciones", "2026-06-02");
    expect(statSync(ruta).ino).not.toBe(antes);
    expect(JSON.parse(readFileSync(ruta, "utf8")).cursores).toEqual({ licitaciones: "2026-06-02" });
    await s.cerrar!();
  });

  it("una escritura fallida se reintenta aunque después no cambie nada", async () => {
    const ruta = join(dir(), "mp.json");
    const s = await storeArchivo(ruta);
    const lock = readFileSync(`${ruta}.lock`, "utf8");
    writeFileSync(`${ruta}.lock`, "otro");
    await expect(s.fijarCursor("a", "1")).rejects.toThrow(/perdió el lock/);
    writeFileSync(`${ruta}.lock`, lock);
    await s.fijarCursor("a", "1"); // mismo valor, pero el archivo no lo tiene
    expect(JSON.parse(readFileSync(ruta, "utf8")).cursores).toEqual({ a: "1" });
    await s.cerrar!();
  });

  it("con reusoMs reabre sin releer mientras el archivo sea el mismo, y relee si cambió", async () => {
    const ruta = join(dir(), "mp.json");
    const abrir = () => storeArchivo(ruta, { reusoMs: 60_000 });
    let s = await abrir();
    await s.guardar([lic("A")]);
    const a = await s.obtener("A");
    await s.cerrar!();
    expect(existsSync(`${ruta}.lock`)).toBe(false); // el reuso no retiene el lock

    s = await abrir();
    expect(await s.obtener("A")).toBe(a); // el mismo objeto: no se parseó de nuevo
    await s.guardar([lic("B")]);
    await s.cerrar!();

    // Otro proceso reescribe el archivo: la firma ya no calza y se lee del disco.
    writeFileSync(ruta, JSON.stringify({ procesos: { C: lic("C") }, cursores: {} }));
    s = await abrir();
    expect(await s.obtener("A")).toBeUndefined();
    expect((await s.obtener("C"))?.codigo).toBe("C");
    await s.cerrar!();

    // Sin reusoMs siempre relee.
    const t = await storeArchivo(ruta);
    const c = await t.obtener("C");
    await t.cerrar!();
    const u = await storeArchivo(ruta);
    expect(await u.obtener("C")).not.toBe(c);
    await u.cerrar!();
  });
});

describe("cuotaArchivo", () => {
  it("guarda tras cada consulta sumando a lo que diga el archivo, sin contar dos veces", async () => {
    const ruta = join(dir(), "sub", "cuota.json");
    const a = await cuotaArchivo(ruta);
    expect(a.estado).toBeUndefined();
    const consulta = { tipo: "consulta", fuente: "v1", url: "x", status: 200, ms: 1, intento: 1 } as const;
    a.alEvento(consulta);
    a.alEvento({ tipo: "ritmo", fuente: "v1", intervaloMs: 2000 }); // no cuenta
    await a.guardar();
    const dia = diaSantiago();
    expect(JSON.parse(readFileSync(ruta, "utf8"))).toEqual({ dia, usadas: 1 });

    writeFileSync(ruta, JSON.stringify({ dia, usadas: 10 })); // otro proceso sumó mientras tanto
    a.alEvento(consulta);
    a.alEvento(consulta);
    await a.guardar();
    await a.guardar();
    expect(JSON.parse(readFileSync(ruta, "utf8"))).toEqual({ dia, usadas: 12 });
    expect((await cuotaArchivo(ruta)).estado).toEqual({ dia, usadas: 12 });

    writeFileSync(ruta, "{roto");
    expect((await cuotaArchivo(ruta)).estado).toBeUndefined();
  });
});
