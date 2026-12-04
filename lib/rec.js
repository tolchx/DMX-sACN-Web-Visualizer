/**
 * lib/rec.js — grabación y reproducción de frames de la volumétrica.
 *
 * Para qué sirve: dejar una toma del contenido y poder repetirla sin el navegador.
 * Un frame RGB crudo son 720.000 B; a 20 fps eso son 14 MB/s, así que cada frame
 * se guarda comprimido con zlib (que ya trae Node, sin dependencias). El patrón es
 * suave y comprime muy bien, del orden de 8 a 15 veces.
 *
 * Formato del archivo .rec:
 *   línea 1 : JSON con el encabezado { nombre, layout, w, h, bytesFrame, fps, fecha }
 *   después : por cada frame -> UInt32BE(largoComprimido) + bytes deflate
 *
 * Al reproducir NO se descomprime todo de una: se guardan los buffers comprimidos
 * y se infla uno por vez. Así una toma larga ocupa poco en memoria.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function extensionSegura(nombre) {
  return String(nombre || 'toma').replace(/[^\w\-]+/g, '_').slice(0, 60) || 'toma';
}

class Grabador {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.fd = null;
    this.nombre = null;
    this.frames = 0;
    this.bytes = 0;
    this.bytesCrudos = 0;
    this.fps = 10;
    this.ultimoTs = 0;
    this.meta = null;
  }

  get activo() { return this.fd !== null; }

  abrir(nombre, { layout = 'row2', w = 1000, h = 240, bytesFrame = 720000, fps = 10 } = {}) {
    this.cerrar();
    this.nombre = extensionSegura(nombre);
    this.fps = Math.max(1, Math.min(60, fps));
    this.frames = 0;
    this.bytes = 0;
    this.bytesCrudos = 0;
    this.ultimoTs = 0;
    this.meta = { nombre: this.nombre, layout, w, h, bytesFrame, fps: this.fps, fecha: new Date().toISOString() };
    const archivo = path.join(this.dir, `${this.nombre}.rec`);
    this.fd = fs.openSync(archivo, 'w');
    fs.writeSync(this.fd, JSON.stringify(this.meta) + '\n');
    this.archivo = archivo;
    return this.meta;
  }

  /** Guarda un frame si ya pasó el intervalo del fps de grabación. Devuelve true si grabó. */
  agregar(frame, ahora = Date.now()) {
    if (!this.activo) return false;
    const periodo = 1000 / this.fps;
    if (this.ultimoTs && ahora - this.ultimoTs < periodo) return false;
    this.ultimoTs = ahora;
    const comp = zlib.deflateSync(frame, { level: 6 });
    const cab = Buffer.alloc(4);
    cab.writeUInt32BE(comp.length, 0);
    fs.writeSync(this.fd, cab);
    fs.writeSync(this.fd, comp);
    this.frames++;
    this.bytes += comp.length + 4;
    this.bytesCrudos += frame.length;
    return true;
  }

  cerrar() {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch (e) { /* ignorado */ }
      this.fd = null;
    }
    return this.estado();
  }

  estado() {
    return {
      activo: this.activo,
      nombre: this.nombre,
      archivo: this.archivo || null,
      frames: this.frames,
      fps: this.fps,
      mb: +(this.bytes / 1048576).toFixed(2),
      ratio: this.bytesCrudos ? +(this.bytesCrudos / Math.max(1, this.bytes)).toFixed(1) : null,
    };
  }
}

class Reproductor {
  constructor(dir) {
    this.dir = dir;
    this.frames = null;      // buffers comprimidos
    this.meta = null;
    this.idx = 0;
    this.loop = true;
    this.nombre = null;
    this.ultimoTs = 0;
    this.reproducidos = 0;
  }

  get activo() { return this.frames !== null; }

  listar() {
    try {
      return fs.readdirSync(this.dir)
        .filter((f) => f.endsWith('.rec'))
        .map((f) => {
          const st = fs.statSync(path.join(this.dir, f));
          return { nombre: f.replace(/\.rec$/, ''), mb: +(st.size / 1048576).toFixed(2),
                   modificado: st.mtime.toISOString() };
        })
        .sort((a, b) => a.nombre.localeCompare(b.nombre));
    } catch (e) {
      return [];
    }
  }

  cargar(nombre) {
    const archivo = path.join(this.dir, `${extensionSegura(nombre)}.rec`);
    const buf = fs.readFileSync(archivo);
    const salto = buf.indexOf(0x0a);
    if (salto < 0) throw new Error('archivo .rec sin encabezado válido');
    this.meta = JSON.parse(buf.toString('utf8', 0, salto));
    const frames = [];
    let p = salto + 1;
    while (p + 4 <= buf.length) {
      const largo = buf.readUInt32BE(p);
      p += 4;
      if (largo <= 0 || p + largo > buf.length) break;
      frames.push(buf.subarray(p, p + largo));
      p += largo;
    }
    if (!frames.length) throw new Error('el archivo no tiene frames');
    this.frames = frames;
    this.nombre = this.meta.nombre;
    this.idx = 0;
    this.reproducidos = 0;
    this.ultimoTs = 0;
    return { ...this.meta, frames: frames.length };
  }

  detener() {
    this.frames = null;
    this.idx = 0;
    this.nombre = null;
    return this.estado();
  }

  estado() {
    return {
      activo: this.activo,
      nombre: this.nombre,
      frames: this.frames ? this.frames.length : 0,
      frameActual: this.idx,
      loop: this.loop,
      fps: this.meta ? this.meta.fps : null,
      reproducidos: this.reproducidos,
    };
  }

  /** Devuelve el frame descomprimido que toca, o null si todavía no es el momento. */
  siguiente(ahora = Date.now()) {
    if (!this.activo) return null;
    const fps = Math.max(1, (this.meta && this.meta.fps) || 10);
    const periodo = 1000 / fps;
    if (this.ultimoTs && ahora - this.ultimoTs < periodo) return null;
    this.ultimoTs = ahora;
    const comp = this.frames[this.idx];
    this.idx++;
    if (this.idx >= this.frames.length) {
      this.idx = this.loop ? 0 : this.frames.length - 1;
      if (!this.loop) this.frames = this.frames;   // queda congelado en el último
    }
    this.reproducidos++;
    return zlib.inflateSync(comp);
  }
}

module.exports = { Grabador, Reproductor, extensionSegura };
