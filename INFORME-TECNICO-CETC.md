# Informe técnico — Volumétrica CETC (Teatro Colón)
### Estado, decisiones y trampas · handoff para agentes

**Fecha:** 04/12/2026
**Alcance:** sistema de control de la instalación volumétrica LED del CETC (obra Van Gogh), 20 módulos, 240.000 píxeles.
**Repositorio base:** `tolchx/DMX-sACN-Web-Visualizer` + módulo CETC agregado.

---

## 1 · Resumen ejecutivo

El proyecto cambió de arquitectura a mitad de camino y eso redefinió todo:

**Antes:** placa maestra `YC-S918HD` (Shenzhen Ledsune) + software `YC Player` / `LLayout`, con mapas `.mpx` (MADRIX) y `.lpx` (binario propietario), salida por HDMI hacia controladora externa.

**Ahora:** se descartó por incompatibilidad de protocolo propietario de capa 2 con las receptoras instaladas. El control va **directo por Ethernet con Art-Net desde una workstation**, sin placa maestra. Las receptoras internas son **H801RC** (Huacanxing), 3 por módulo, 60 en total.

Consecuencia práctica: **todo el trabajo de `.mpx` / `.lpx` / LLayout quedó como documentación, no como control.** Lo que sobrevivió —y es lo que hoy sostiene el sistema— es el modelo geométrico verificado y el orden físico de conexión.

---

## 2 · Geometría (verificada contra el plano del fabricante)

| Magnitud | Valor |
|---|---|
| Módulos | 20 en grilla **10 (X) × 2 (Z)** |
| Por módulo | 10 × 10 tiras × 120 px = **12.000 px** |
| Total | **100 × 120 × 20 = 240.000 px** = 720.000 canales |
| Controladoras | 3 por módulo × 8 puertos = **60 H801RC** |
| Tiras por puerto | **5** → 20 puertos usados de 24 |

**Orden de plano dentro del módulo** (reconstruido del dibujo de La Rural y validado 1 a 1):

```
fila < 5   →  n = (9 − col) × 5 + fila + 1        banda superior, derecha → izquierda
fila ≥ 5   →  n = 51 + col × 5 + (fila − 5)       banda inferior, izquierda → derecha
```

Verificación: la fórmula reproduce los 100 números del plano sin una sola discrepancia.
Cada bloque de 5 consecutivos es una **columna de media altura**, no una fila. Este fue el
primer error grave del modelado: se asumió recorrido fila por fila.

**Serpiente entre módulos:** M1 arriba a la derecha de la fila inferior → M10 izquierda →
M11 izquierda de la fila superior → M20 derecha.

---

## 3 · Decisión abierta que condiciona los universos

Hay **tres empaquetados** implementados y el modelo no es único:

| Empaquetado | Universos | Base |
|---|---|---|
| `port` (por defecto) | **1.600** | 20 puertos × 4 universos. Coincide con el cableado de 5 tiras |
| `packed` | 1.420 | 170 px por universo, continuo por módulo |
| `even` | 1.440 | 24 puertos parejos × 3 universos |

**El reporte técnico original decía 1.440 (3 universos por puerto) y no cierra:**

- 3 universos = 510 px = **4,25 tiras** de 120 px
- con 4 tiras por puerto hacen falta **25 puertos** y el módulo tiene 24
- con 5 tiras por puerto (el bloque real) hacen falta **4 universos**, no 3

**Bloqueante para cerrar esto:** confirmar si el H801RC acepta universo y canal de arranque libres
por puerto en LEDBuild. Si los acepta, `packed` (1.420) es el más eficiente; si no, `port` (1.600)
es el único que respeta la física.

---

## 4 · Techo físico del puerto

Con 5 tiras de 120 px = 600 px = **14.400 bits por refresco** a 800 kbps (UCS1903/WS2811):

| Frecuencia | Uso del puerto |
|---|---|
| 30 Hz | 54 % |
| **40 Hz** | **72 %** |
| 50 Hz | 90 % |
| 55,6 Hz | 100 % (techo) |

**No pasar de 50 Hz.** Del lado de red: 1.600 universos a 40 Hz = 293 Mbps (29 % del gigabit),
64.000 paquetes/s. Holgado.

---

## 5 · Arquitectura implementada

```
previewer (navegador, file://)          servidor Node                 instalación
  patrón en GLSL + readPixels   ──HTTP──►  /api/cetc/frame   ──UDP──►  60× H801RC
  canvas 1000×240, 720.000 B               mapeo + gamma              240.000 px
                                           emisor preasignado
                                                │
                                     respaldo propio si el cliente cae
```

El navegador **no puede emitir UDP**: manda el frame por HTTP y el servidor arma los paquetes.
Se reutiliza el códec `buildArtNetDmx` del visualizador original (que ya escribía ProtVer y Length
en big-endian correctamente).

---

## 6 · Rendimiento: qué se midió y qué se arregló

### Navegador

| | Antes | Ahora |
|---|---|---|
| Generar el patrón (JS) | 21,74 ms | — |
| Generar el patrón (GLSL + readPixels) | — | **2,47 ms** |
| Preview completo (`updateVoxels`) | 33,97 ms | **9,15 ms** |
| Frame completo en modo Puntos | — | **14,6 ms (68 fps)** |

El patrón se movió a un **shader WebGL2**: la GPU calcula los 240.000 píxeles en ~0,6 ms y el
costo real es la bajada del buffer (1,31 ms de conversión RGBA→RGB).

**Equivalencia verificada:** el shader produce **exactamente** el mismo resultado que el generador
JS en los 5 patrones (0 bytes distintos sobre 720.000, en cada uno).

### Servidor — dos bugs que lo dejaban sin responder

1. **`tablaUniversos` tardaba 824 ms.** Filstraba las 240.000 posiciones una vez por módulo y por
   puerto = 96 millones de operaciones bloqueando el event loop. Reescrito en **una sola pasada**:
   **47 ms**.
2. **Armar los paquetes costaba 9,3 ms por frame** (1.600 `Buffer.alloc` + 64.000 callbacks por
   segundo). Ahora se **prealloca un paquete por universo** y sólo se reescriben los 512 bytes de
   datos y la secuencia: **0,61 ms**.

**Efecto combinado:** de ocupar el 93 % del event loop a **2 %** a 40 Hz. El servidor pasó de
colgarse (POST > 4 s) a responder en 1-17 ms bajo carga.

### Modo Sala (navegador)

Oculta la preview y manda por **timer propio**, no por `requestAnimationFrame`, para que el envío
no dependa del render. Selector de calidad del generador (plena / media / baja).

---

## 7 · Trampas encontradas (importante para quien siga)

1. **`layout` es palabra reservada en GLSL ES 3.00.** Usarla como nombre de uniform da
   `syntax error` y el shader no compila. Se renombró a `layoutMode`.

2. **`readPixels` devuelve las filas desde abajo.** El primer shader aplicaba un flip vertical
   "para compensar" y el resultado salía **espejado**: 68,5 % de bytes distintos contra el
   generador JS. El flip era de más. **Siempre comparar GPU contra CPU byte a byte**; un espejo
   vertical en un patrón de ondas se ve *plausible* y pasa desapercibido a ojo.

3. **Art-Net: el OpCode va little-endian, pero ProtVer y Length van BIG-endian.** Escribirlos al
   revés produce un paquete que muchos receptores descartan en silencio. Se detectó con un sniffer
   local, no en el hardware.

4. **`express.json()` no parsea `application/octet-stream`**, pero **CORS sí hace falta**: el
   previewer corre desde `file://` y el POST binario dispara preflight `OPTIONS`. Sin los headers
   el navegador falla con `Failed to fetch` y el error no dice por qué.

5. **Una pestaña en segundo plano congela `requestAnimationFrame` y baja los `setInterval` a 1 Hz.**
   Cualquier medición de frecuencia desde el navegador en background es inválida. Medir llamando
   las funciones directamente, o traer la ventana al frente.

6. **`patch` sobre un archivo con `const` duplicado**: al mover una declaración hay que borrar la
   original o el script entero deja de parsear (SyntaxError en todo el HTML).

7. **El unicast apuntaba a una sola IP.** Con `ipMode: "single"` los 1.600 universos salían a un
   único destino. En la instalación real **cada módulo tiene su IP**.

---

## 8 · Lo que está implementado y verificado

Todo lo siguiente se probó con paquetes reales capturados por UDP, no por inspección de código.

| Función | Verificación |
|---|---|
| Empaquetado y tabla de universos | 1.600 universos, 240.000 px únicos, 0 duplicados, 0 desbordes |
| Emisión Art-Net | 170.135 paquetes, 1.600 universos, 10/10 byte a byte correctos |
| Unicast por módulo | Escuchando sólo en `127.0.0.7` llegaron **únicamente los universos 480-559** (los 80 de M7) |
| Gamma 2.5 | Valor 128 → **46** (exacto a `255×0.5^2.5`); con gamma 1.0 → 128 |
| Watchdog + respaldo | Cortado el cliente, a los 3 s pasa a `modo: fallback` y **siguen saliendo paquetes** |
| Health | 200 en normal y respaldo; **503** con el problema concreto listado |
| Calibración | M5 → 80 universos (320-399) en verde; puerto 3 de M5 → **exactamente 4 universos (328-331)** en rojo |
| Grabación / reproducción | 20 frames, **178× de compresión**, replay en bucle con 124.801 paquetes y sin disparar el respaldo |

---

## 9 · Lo que falta

- **UI en el previewer** para gamma, IPs, calibración, grabación y respaldo. Todo funciona por API
  pero hoy no hay controles en la interfaz.
- **Presets de escena con crossfade.**
- **Definiciones de campo:**
  - ¿El H801RC acepta universo/canal de arranque libres por puerto? Decide 1.600 vs 1.420.
  - ¿Cómo van montados los módulos? Si alguno va rotado 180°, su numeración de plano se invierte
    respecto de la global y hay que ajustar la orientación por módulo antes de rutear.
  - Dirección de la gamma: verificar a ojo en sala.

---

## 10 · Mapa de archivos

```
lib/cetc.js      geometría, orden de plano, tabla de universos, emisor con gamma y LUT
lib/patron.js    generador de patrones del servidor (respaldo, sin GPU)
lib/rec.js       grabación (.rec con frames zlib) y reproducción
lib/dmx.js       códecs Art-Net / sACN (heredado del visualizador)
server.js        HTTP + socket.io + módulo CETC (frame, config, calib, record, replay, health)
README_CETC.md   documentación de uso y API
grabaciones/     tomas .rec
```

Scripts de operación en la carpeta del proyecto:
`start_oculto.vbs`, `instalar_autostart.ps1`, `monitor_health.ps1`, `artnet_test.py`.

---

## 11 · Cómo seguir

1. Cerrar la definición del H801RC y fijar el empaquetado definitivo.
2. Probar `artnet_test.py` contra el hardware real: `descubrir` para ver las placas en red, después
   `modulo --id 1` y verificar que encienda **sólo** el módulo 1.
3. Con la sala respondiendo, importar el ruteo en LEDBuild y validar la orientación de cada tira
   con la calibración puerto por puerto.
4. Recién ahí, producir contenido con el canvas correcto y dejarlo grabado como respaldo.

**Regla que vale la pena sostener:** todo cambio se valida con paquetes capturados en el cable y
comparación byte a byte. En este proyecto, tres de los errores más caros (endianness de Art-Net,
espejo vertical del shader, división cada 5 tiras) se veían perfectos en el código y fallaban en
los datos.
