# CETC Volumétrico · Bridge Art-Net para 20 módulos

Extensión del [DMX-sACN-Web-Visualizer](https://github.com/tolchx/DMX-sACN-Web-Visualizer) para
controlar la instalación volumétrica LED del CETC (Teatro Colón): **20 módulos, 240.000 píxeles,
60 controladoras H801RC**, por Ethernet con Art-Net, sin placa maestra propietaria.

El visualizador ya sabía recibir y reenviar DMX. Esto le agrega lo que faltaba: **entender la
geometría del volumen** y convertir un canvas de fetas Z en los universos que espera cada placa.

---

## Arquitectura

```
previewer (navegador)                 servidor (Node)                  instalación
┌────────────────────┐   HTTP POST   ┌──────────────────┐  Art-Net UDP  ┌──────────────┐
│ patrón en GLSL     │  720.000 B    │ /api/cetc/frame  │  1.600 pkt    │ 60× H801RC   │
│ canvas 1000×240    │ ────────────► │ mapeo + gamma    │ ────────────► │ 240.000 px   │
└────────────────────┘               └──────────────────┘               └──────────────┘
                                             │
                                    respaldo propio si
                                    el cliente se cae
```

El navegador no puede mandar UDP: manda el frame RGB por HTTP y el servidor arma y emite los
paquetes Art-Net.

---

## Geometría (dato de campo, verificada)

| Magnitud | Valor |
|---|---|
| Módulos | 20, en grilla de **10 columnas (X) × 2 filas (Z)** |
| Por módulo | 10 tiras X × 10 tiras Z × **120 px** Y = **12.000 px** |
| Total | **100 × 120 × 20 = 240.000 px** = 720.000 canales |
| Controladoras | 3 por módulo (8 puertos c/u) = **60 H801RC** |
| Tiras por puerto | **5** (bloque del plano de La Rural) → 20 puertos usados de 24 |
| Serpiente | M1 derecha de la fila inferior → M10 izquierda → M11 izquierda de la superior → M20 derecha |

**Orden de plano dentro de cada módulo** (del dibujo del fabricante, 100 tiras):

```
fila < 5  →  n = (9 − col) × 5 + fila + 1      banda SUPERIOR, derecha → izquierda
fila ≥ 5  →  n = 51 + col × 5 + (fila − 5)     banda INFERIOR, izquierda → derecha
```

Cada bloque de 5 tiras = 5 × 120 px = 600 px = 1.800 canales = **1 puerto**.

---

## Empaquetados de universos

El modelo de universos **no es único**: depende de cómo se reparta el contenido entre los puertos.

| Empaquetado | Universos | Cuándo usarlo |
|---|---|---|
| `port` **(por defecto)** | **1.600** | 20 puertos de 5 tiras, 4 universos por puerto. Coincide con el cableado físico. 12 % de desperdicio |
| `packed` | 1.420 | 170 px por universo, continuo. Mínimo desperdicio, exige universo y canal de arranque libres por puerto en LEDBuild |
| `even` | 1.440 | 24 puertos parejos, 3 universos por puerto. Es lo que asume el reporte técnico original |

**Ojo:** `even` no cierra si los puertos llevan bloques de 5 tiras (600 px = 1.800 canales > 3 × 510).
Con 4 tiras por puerto harían falta 25 puertos y el módulo tiene 24.

### Techo físico

Un puerto con 5 tiras de 120 px mueve **14.400 bits por refresco** a 800 kbps (UCS1903/WS2811):

- 30 Hz → 54 % del puerto
- **40 Hz → 72 %**
- 50 Hz → 90 %

**No conviene pasar de 50 Hz**: arriba de eso el puerto no puede con el refresco.

Red: 1.600 universos a 40 Hz son **293 Mbps** (29 % de un gigabit), 64.000 paquetes/s.

---

## API

### Estado y configuración

| Método | Ruta | Qué hace |
|---|---|---|
| `GET` | `/api/cetc/state` | Config completa, geometría, contadores, edad del último frame |
| `POST` | `/api/cetc/config` | Cambia empaquetado, layout, fps, gamma, IPs, respaldo |
| `GET` | `/health` | **200** si la sala emite; **503** con el detalle del problema |

### Contenido

| Método | Ruta | Qué hace |
|---|---|---|
| `POST` | `/api/cetc/frame` | Recibe un frame RGB crudo (720.000 B, `application/octet-stream`) |

### Calibración

| Método | Ruta | Qué hace |
|---|---|---|
| `POST` | `/api/cetc/calib` | Enciende un módulo, un puerto o un universo por N segundos |
| `POST` | `/api/cetc/calib/stop` | Corta la calibración |

```bash
# módulo 5 en verde, 10 segundos
curl -X POST localhost:3000/api/cetc/calib -H 'Content-Type: application/json' \
     -d '{"modo":"modulo","id":5,"color":"G","segundos":10}'

# puerto 3 del módulo 5 en rojo
curl -X POST localhost:3000/api/cetc/calib -H 'Content-Type: application/json' \
     -d '{"modo":"puerto","id":5,"puerto":3,"color":"R","segundos":10}'
```

### Grabación y reproducción

| Método | Ruta | Qué hace |
|---|---|---|
| `POST` | `/api/cetc/record/start` | Empieza a grabar `{nombre, fps}` |
| `POST` | `/api/cetc/record/stop` | Cierra la toma |
| `GET` | `/api/cetc/recordings` | Lista las tomas y el estado |
| `POST` | `/api/cetc/replay` | Reproduce `{nombre, loop}` |
| `POST` | `/api/cetc/replay/stop` | Detiene la reproducción |

Las tomas van a `grabaciones/<nombre>.rec`, con cada frame comprimido con zlib. Un frame crudo
son 720.000 B; comprimido baja entre 8 y 15 veces con contenido real.

### Ruteo

| Método | Ruta | Qué hace |
|---|---|---|
| `GET` | `/api/cetc/routing.tsv` | Tabla de ruteo (universo, módulo, placa, puerto, net/subnet) |

---

## Direccionamiento unicast por módulo

**Importante:** en unicast cada módulo tiene su propia IP. Si se deja `ipMode: "single"`, los
1.600 universos salen todos a `out.targetIp`, que solo sirve para pruebas o broadcast.

```jsonc
{ "ipMode": "range", "ipBase": "2.0.0.", "ipFrom": 1 }   // M1 -> 2.0.0.1 ... M20 -> 2.0.0.20
{ "ipMode": "list",  "ipList": ["10.0.0.5", "..."] }      // una IP por módulo, a mano
{ "ipMode": "single" }                                     // todo a out.targetIp
```

---

## Gamma

Las tiras tienen respuesta **gamma ~2.5**. Mandar el byte crudo deja los medios y los negros
demasiado claros. El servidor aplica `lut[v] = 255 × (v/255)^gamma` en el emisor.

```jsonc
{ "gamma": 2.5 }   // por defecto
{ "gamma": 1.0 }   // sin corregir
```

**La dirección del ajuste conviene verificarla a ojo en la sala** con un degradé: probá 1.0 contra
2.5 y quedate con el que se vea bien en las tiras reales.

---

## Respaldo y watchdog

Si el cliente (navegador) deja de mandar frames por más de `watchdogMs`, el servidor **genera el
patrón él mismo** para que la sala no se congele ni quede en negro.

```jsonc
{ "fallback": true, "fallbackPatron": "vangogh", "fallbackStep": 2,
  "fallbackFps": 10, "watchdogMs": 3000 }
```

El generador en CPU cuesta ~11 ms por frame, por eso corre a 10 fps y el envío sigue a la
frecuencia configurada.

**Prioridad en cada tick:** calibración → reproducción → frames del cliente → respaldo.

---

## Cómo correrlo

```bash
npm install
node server.js
```

Abre `http://localhost:3000` para el visualizador DMX de siempre.

### Arranque automático en la sala

```powershell
# instala la tarea programada al iniciar sesión
powershell -ExecutionPolicy Bypass -File instalar_autostart.ps1

# vigilancia con aviso por Telegram
setx CETC_TG_TOKEN "123456:ABC..."
setx CETC_TG_CHAT  "620774686"
powershell -ExecutionPolicy Bypass -File monitor_health.ps1
```

`start_oculto.vbs` corre el servidor sin ventana y **lo revive en 5 segundos si se cae**.

---

## Rendimiento medido

| Etapa | Costo |
|---|---|
| Patrón en GLSL + `readPixels` (navegador) | **2,5 ms** |
| Render 3D en modo Puntos (240k vértices) | 0,42 ms |
| Frame completo con preview | ~15 ms |
| Emisión de 1.600 paquetes (servidor) | **0,61 ms** (2 % del event loop a 40 Hz) |
| Armado de la tabla de universos | 47 ms (solo al cambiar configuración) |

Cuello de botella histórico ya resuelto: la tabla tardaba 824 ms (96 millones de operaciones) y
armar los paquetes 9,3 ms por frame; entre las dos cosas el servidor dejaba de responder HTTP.

---

## Estructura

```
lib/cetc.js     geometría, orden de plano, tabla de universos, emisor con gamma
lib/patron.js   generador de patrones del servidor (respaldo)
lib/rec.js      grabación y reproducción de tomas
lib/dmx.js      códecs Art-Net / sACN del visualizador original
server.js       HTTP + socket.io + módulo CETC
grabaciones/    tomas .rec
```

---

## Pendientes conocidos

- **UI en el previewer** para gamma, IPs, calibración, grabación y respaldo: hoy todo se maneja
  por API.
- **Presets de escena con crossfade.**
- **Definiciones abiertas:** si el H801RC acepta universo y canal de arranque libres por puerto
  (decide entre 1.600 y 1.420), y la rotación física de los módulos (si alguno va montado a 180°
  cambia el plano y por lo tanto el ruteo).
