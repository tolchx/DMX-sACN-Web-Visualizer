/**
 * lib/cetc.js — mapeo de la instalación volumétrica del CETC a universos Art-Net/sACN.
 *
 * Convierte el canvas de fetas Z que renderiza el previewer (1000x240 o 2000x120)
 * en los universos que consume cada H801RC, respetando el orden FÍSICO real:
 *
 *   módulos 1..20 en serpiente (1 = derecha de la fila inferior, 11 = izquierda de la superior)
 *   dentro de cada módulo, el orden de plano del fabricante (La Rural): 20 bloques de 5
 *   tiras en columnas de media altura, banda superior derecha->izquierda, inferior
 *   izquierda->derecha.
 *
 * TRES EMPAQUETADOS (el modelo cambia el total de universos):
 *
 *   'port'   4 univ/puerto · 20 puertos usados (5 tiras c/u) · 80/módulo · 1.600 total
 *            Es el que coincide con el cableado físico de La Rural. 12% de desperdicio.
 *   'packed' 170 px/univ continuo por módulo · 71/módulo · 1.420 total
 *            Mínimo desperdicio (0,6%), requiere universo y canal de arranque libres
 *            por puerto en LEDBuild.
 *   'even'   3 univ/puerto · 24 puertos usados (4,17 tiras c/u) · 72/módulo · 1.440 total
 *            Es el que asume el reporte técnico. NO cierra si los puertos llevan
 *            bloques de 5 tiras (600 px = 1.800 canales > 3 x 510).
 */

const PX_POR_UNIVERSO = 170;      // 510 canales activos + 2 de relleno
const CANALES = 512;

const GEOM = {
  modColsX: 10, modRowsZ: 2,
  xPerMod: 10, zPerMod: 10, yHeight: 120,
  totalX: 100, totalZ: 20,
  totalVoxels: 240000,
  modulos: 20, tirasPorModulo: 100,
  pxPorModulo: 12000,
  tirasPorPuerto: 5,             // bloque real de La Rural
  puertosUsadosPorModulo: 20,    // 100 tiras / 5
  puertosPorModulo: 24,          // 3 placas x 8
  placasPorModulo: 3,
};

/** 1..100 -> [fila_local 0=arriba, col_local 0=izquierda], orden de plano del fabricante. */
function planoPorNumero(n) {
  if (n <= 50) { const i = n - 1; return [i % 5, 9 - ((i / 5) | 0)]; }
  const i = n - 51; return [5 + (i % 5), (i / 5) | 0];
}

function numeroDePlano(fila, col) {
  return fila < 5 ? (9 - col) * 5 + (fila + 1) : 51 + col * 5 + (fila - 5);
}

/** Desplazamiento en bytes (RGB) dentro del canvas para un vóxel. */
function canvasOffset(gx, gy, gz, layout) {
  let u, v;
  if (layout === 'row2') {                      // 1000 x 240: 2 filas de 10 fetas
    u = (gz % 10) * GEOM.totalX + gx;
    v = ((gz / 10) | 0) * GEOM.yHeight + gy;
  } else {                                      // 2000 x 120: 20 fetas continuas
    u = gz * GEOM.totalX + gx;
    v = gy;
  }
  return { u, v, off: (v * 1000 + u) * 3 };
}

function dimsDe(layout) {
  return layout === 'row2' ? { w: 1000, h: 240 } : { w: 2000, h: 120 };
}

/**
 * Orden físico completo: 240.000 entradas con el offset de byte en el canvas.
 * Cada entrada lleva además módulo, plano y puerto, para poder rutear y depurar.
 */
function ordenFisico(layout = 'row2') {
  const dims = dimsDe(layout);
  const out = new Array(GEOM.totalVoxels);
  let k = 0;
  for (let m = 1; m <= GEOM.modulos; m++) {
    const filaMod = m <= 10 ? 0 : 1;
    const colMod = m <= 10 ? 10 - m : m - 11;
    for (let n = 1; n <= GEOM.tirasPorModulo; n++) {
      const [fl, cl] = planoPorNumero(n);
      const gx = colMod * GEOM.xPerMod + cl;
      const gz = filaMod * GEOM.zPerMod + fl;
      const puerto = ((n - 1) / GEOM.tirasPorPuerto | 0) + 1;
      const placa = puerto <= 8 ? 1 : puerto <= 16 ? 2 : 3;
      const puertoPlaca = ((puerto - 1) % 8) + 1;
      for (let gy = 0; gy < GEOM.yHeight; gy++) {
        let u, v;
        if (layout === 'row2') {
          u = (gz % 10) * GEOM.totalX + gx;
          v = ((gz / 10) | 0) * GEOM.yHeight + gy;
        } else {
          u = gz * GEOM.totalX + gx;
          v = gy;
        }
        out[k++] = { off: (v * dims.w + u) * 3, mod: m, plano: n, puerto, placa, puertoPlaca, gx, gy, gz };
      }
    }
  }
  return out;
}

/**
 * Tabla de universos: devuelve [{ universe, module, port, board, offsets: Int32Array }]
 * offsets = índices de byte dentro del buffer RGB del canvas, en orden físico.
 *
 * Una sola pasada sobre las 240.000 posiciones (la versión anterior filtraba
 * 240.000 elementos una vez por módulo y por puerto: 96 millones de operaciones
 * y ~800 ms de bloqueo del event loop).
 */
function tablaUniversos(packing = 'port', layout = 'row2') {
  const orden = ordenFisico(layout);
  const dims = dimsDe(layout);
  const porUniverso = PX_POR_UNIVERSO;

  // puertos por módulo:
  //   'port'  20 puertos de 5 tiras (bloque real de La Rural), 4 universos c/u
  //   'even'  24 puertos parejos (500 px cada uno), 3 universos c/u
  //   'packed' flujo continuo cada 170 px, 71 universos por módulo
  const grupos = new Map();   // clave -> { module, board, port, portGlobal, slots }
  const ordenClaves = [];

  for (let i = 0; i < orden.length; i++) {
    const o = orden[i];
    const idxMod = i % GEOM.pxPorModulo;          // posición dentro de su módulo
    let clave, meta;

    if (packing === 'packed') {
      const u = (idxMod / porUniverso) | 0;
      clave = o.mod * 1000 + u;
      meta = { module: o.mod, board: null, port: null, portGlobal: null, slot: 0 };
    } else if (packing === 'port') {
      clave = o.mod * 1000 + o.puerto;            // 20 puertos por módulo
      meta = { module: o.mod, board: o.placa, port: o.puertoPlaca, portGlobal: o.puerto };
    } else {                                      // 'even': 24 puertos de 500 px
      const p = (idxMod / 500 | 0) + 1;
      clave = o.mod * 1000 + p;
      meta = {
        module: o.mod,
        board: p <= 8 ? 1 : p <= 16 ? 2 : 3,
        port: ((p - 1) % 8) + 1,
        portGlobal: p,
      };
    }

    let g = grupos.get(clave);
    if (!g) {
      g = { ...meta, offsets: [] };
      grupos.set(clave, g);
      ordenClaves.push(clave);
    }
    g.offsets.push(o.off);
  }

  // partir cada grupo en universos de 170 px
  const universos = [];
  for (const clave of ordenClaves) {
    const g = grupos.get(clave);
    for (let i = 0; i < g.offsets.length; i += porUniverso) {
      const trozo = g.offsets.slice(i, i + porUniverso);
      universos.push({
        universe: universos.length,
        module: g.module,
        board: g.board,
        port: g.port,
        portGlobal: g.portGlobal,
        offsets: Int32Array.from(trozo),
      });
    }
  }

  for (const u of universos) {
    if (u.offsets.length * 3 > CANALES) {
      throw new Error(`universo ${u.universe}: ${u.offsets.length} px no entran en ${CANALES} canales`);
    }
  }
  return { universos, bytesFrame: dims.w * dims.h * 3 };
}

/**
 * Convierte un frame RGB del canvas en los buffers de 512 bytes de cada universo.
 * reutiliza los buffers (no asigna por frame).
 */
function crearConvertidor(tabla) {
  const buffers = tabla.universos.map(() => Buffer.alloc(CANALES, 0));
  return function frameAUniversos(rgbBuffer) {
    const out = new Array(tabla.universos.length);
    for (let i = 0; i < tabla.universos.length; i++) {
      const u = tabla.universos[i];
      const off = u.offsets;
      const buf = buffers[i];
      for (let p = 0; p < off.length; p++) {
        const src = off[p];
        const dst = p * 3;
        buf[dst] = rgbBuffer[src];
        buf[dst + 1] = rgbBuffer[src + 1];
        buf[dst + 2] = rgbBuffer[src + 2];
      }
      out[i] = buf;
    }
    return out;
  };
}

/** Fila de la tabla de ruteo para TouchDesigner / LEDBuild. */
function tablaRuteo(packing = 'port') {
  const { universos } = tablaUniversos(packing);
  const filas = [];
  for (const u of universos) {
    const net = (u.universe >> 8) & 0x7f;
    const subnet = (u.universe >> 4) & 0x0f;
    const uLocal = u.universe & 0x0f;
    filas.push({
      universe: u.universe,
      module: u.module,
      board: u.board,
      port: u.port,
      port_global: u.portGlobal || null,
      px: u.offsets.length,
      channels: u.offsets.length * 3,
      net, subnet, universe_local: uLocal,
    });
  }
  return filas;
}

/**
 * Emisor rápido: prealloca un paquete Art-Net por universo y en cada frame sólo
 * reescribe los 512 bytes de datos y el byte de secuencia.
 *
 * Evita 1.600 Buffer.alloc por frame (medido: 5,8 ms) y los 64.000 callbacks por
 * segundo del envío. El header (ID, OpCode, ProtVer big-endian, SubUni/Net,
 * Length) se escribe una sola vez al construir el emisor.
 */
/**
 * Tabla de gamma de 256 entradas. Las tiras del CETC (UCS1903/WS2811) tienen
 * respuesta gamma ~2.5, así que mandar el byte crudo deja los medios y los negros
 * demasiado claros. lut[v] = 255 * (v/255)^gamma.
 *
 * La DIRECCIÓN del ajuste (encode vs decode) conviene verificarla a ojo en la sala:
 * por eso el valor es configurable y 1.0 lo desactiva.
 */
function crearLUT(gamma) {
  const g = Number(gamma);
  if (!(g > 0) || g === 1) return null;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = Math.round(255 * Math.pow(v / 255, g));
  }
  return lut;
}

function crearEmisor(tabla, opts = {}) {
  const CANAL = 512;
  const lut = crearLUT(opts.gamma === undefined ? 2.5 : opts.gamma);
  const conGamma = lut !== null;
  const paquetes = tabla.universos.map((u) => {
    const pkt = Buffer.alloc(18 + CANAL, 0);
    pkt.write('Art-Net', 0, 7, 'ascii');
    pkt.writeUInt8(0, 7);
    pkt.writeUInt16LE(0x5000, 8);
    pkt.writeUInt8(0, 10);        // ProtVerHi
    pkt.writeUInt8(14, 11);       // ProtVerLo  (14 = big-endian correcto)
    pkt.writeUInt8(0, 12);        // sequence
    pkt.writeUInt8(0, 13);        // physical
    pkt.writeUInt8(u.universe & 0xff, 14);          // SubUni = subnet<<4 | universe
    pkt.writeUInt8((u.universe >> 8) & 0x7f, 15);   // Net
    pkt.writeUInt16BE(CANAL, 16);                   // Length big-endian
    return pkt;
  });
  const offsets = tabla.universos.map((u) => u.offsets);
  let seq = 0;

  return function emitir(rgbBuffer) {
    seq = (seq % 255) + 1;
    for (let i = 0; i < paquetes.length; i++) {
      const pkt = paquetes[i];
      pkt[12] = seq;
      const off = offsets[i];
      let d = 18;
      if (conGamma) {
        for (let k = 0; k < off.length; k++) {
          const src = off[k];
          pkt[d] = lut[rgbBuffer[src]];
          pkt[d + 1] = lut[rgbBuffer[src + 1]];
          pkt[d + 2] = lut[rgbBuffer[src + 2]];
          d += 3;
        }
      } else {
        for (let k = 0; k < off.length; k++) {
          const src = off[k];
          pkt[d] = rgbBuffer[src];
          pkt[d + 1] = rgbBuffer[src + 1];
          pkt[d + 2] = rgbBuffer[src + 2];
          d += 3;
        }
      }
    }
    return paquetes;
  };
}

module.exports = {
  GEOM, PX_POR_UNIVERSO, CANALES,
  planoPorNumero, numeroDePlano,
  ordenFisico, tablaUniversos, crearConvertidor, crearEmisor, tablaRuteo, dimsDe, canvasOffset,
};
