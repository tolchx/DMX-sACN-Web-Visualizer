/**
 * lib/patron.js — generador de patrones del lado del servidor.
 *
 * Es el respaldo cuando el navegador deja de mandar frames (crash, actualización,
 * pestaña dormida). Reproduce los mismos patrones que el shader del previewer,
 * con la misma geometría de canvas de fetas Z.
 *
 * No es tan rápido como la GPU (acá no hay shader): se usa con step > 1 y a una
 * frecuencia menor que la del envío, porque su función es que la sala NO quede
 * congelada ni en negro, no reemplazar al cliente en régimen normal.
 */

const PATRONES = ['vangogh', 'slices_z', 'cols_x', 'rgb_test', 'id_modules'];

function dimsDe(layout) {
  return layout === 'row2' ? { w: 1000, h: 240 } : { w: 2000, h: 120 };
}

/** Módulo de la serpiente para una columna y fila dadas (M1 derecha abajo). */
function moduloSerpiente(cx, rz) {
  return rz === 0 ? 10 - cx : 11 + cx;
}

/**
 * Genera un frame RGB (720.000 B) para el tiempo t.
 * step = 1 calidad plena; 2 o 3 reducen el costo de la trigonometría.
 */
function generarRGB(t, { layout = 'row2', patron = 'vangogh', step = 2, salida = null } = {}) {
  const { w, h } = dimsDe(layout);
  const n = w * h * 3;
  const out = (salida && salida.length === n) ? salida : Buffer.alloc(n, 0);

  const activeSliceZ = Math.floor((t * 6) % 20);
  const activeColX = Math.floor((t * 28) % 100);
  const activeSnakeMod = Math.floor((t * 3.5) % 20) + 1;
  const row2 = layout === 'row2';

  for (let gz = 0; gz < 20; gz++) {
    const nz = gz / 19;
    const rz = (gz / 10) | 0;
    const baseU = row2 ? (gz % 10) * 100 : gz * 100;
    const baseV = row2 ? rz * 120 : 0;

    for (let gx = 0; gx < 100; gx++) {
      const nx = gx / 99;
      const modNum = moduloSerpiente((gx / 10) | 0, rz);
      const colU = baseU + gx;

      for (let gy = 0; gy < 120; gy += step) {
        const ny = gy / 119;
        let r = 0, g = 0, b = 0;

        if (patron === 'vangogh') {
          const s1 = Math.sin(nx * 9.0 + t * 2.1 + Math.cos(nz * 5.5 - t * 1.4));
          const s2 = Math.cos(ny * 7.5 - t * 1.6 + Math.sin(nx * 6.5 + nz * 4.5));
          const wave = (s1 + s2) * 0.5;
          const star = Math.sin(nx * 29.0 + nz * 19.0) * Math.cos(ny * 23.0 + t * 2.8);
          if (star > 0.87) {
            const k = (star - 0.87) / 0.13;
            r = 255 * k; g = 215 * k; b = 65 * k;
          } else if (wave > 0.12) {
            const k = Math.min(1, (wave - 0.12) * 1.35);
            r = 12 + 25 * k; g = 95 + 135 * k; b = 205 + 50 * k;
          } else {
            const d = Math.max(0, 0.25 + wave * 0.35);
            r = 8 * d; g = 24 * d; b = 88 * d;
          }
        } else if (patron === 'slices_z') {
          const diff = Math.abs(gz - activeSliceZ);
          if (diff === 0) {
            r = rz === 0 ? 0 : 255; g = rz === 0 ? 229 : 179; b = rz === 0 ? 255 : 0;
          } else if (diff === 1) { r = 20; g = 35; b = 55; }
        } else if (patron === 'cols_x') {
          const diff = Math.abs(gx - activeColX);
          if (diff <= 1) { r = 0; g = 229; b = 255; }
          else if (gx % 10 === 0 && gy % 12 === 0) { r = 35; g = 45; b = 65; }
        } else if (patron === 'rgb_test') {
          const band = Math.floor((ny + t * 0.25) * 3) % 3;
          if (band === 0) { r = 255 * nx; g = 20; b = 20; }
          else if (band === 1) { r = 20; g = 255 * (1 - nz); b = 20; }
          else { r = 20; g = 40; b = 255 * (1 - nx); }
        } else if (patron === 'id_modules') {
          if (modNum === activeSnakeMod) {
            if (modNum === 1) { r = 16; g = 245; b = 140; }
            else if (modNum <= 10) { r = 0; g = 229; b = 255; }
            else { r = 255; g = 179; b = 0; }
          } else if (modNum < activeSnakeMod) { r = 18; g = 28; b = 46; }
        }

        const finY = Math.min(gy + step, 120);
        const finX = Math.min(gx + step, 100);
        for (let yy = gy; yy < finY; yy++) {
          let o = ((baseV + yy) * w + colU) * 3;
          for (let xx = gx; xx < finX; xx++) {
            out[o] = r; out[o + 1] = g; out[o + 2] = b;
            o += 3;
          }
        }
      }
    }
  }
  return out;
}

module.exports = { generarRGB, dimsDe, moduloSerpiente, PATRONES };
