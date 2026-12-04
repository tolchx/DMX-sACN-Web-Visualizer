'use strict';
/**
 * DMX / sACN Web Visualizer & Network Bridge — v2.1
 *
 * DOS ENTRADAS GENÉRICAS: cada una elige su protocolo (Art-Net o sACN), su placa de
 * red y sus universos silenciados. Las dos pueden escuchar a la vez y compartir placa.
 * Unificación: qué fuente se unifica (entrada 1, entrada 2 o ambas). La mezcla interna
 * es HTP (el valor más alto por canal), que sólo actúa si las dos traen el mismo universo.
 * SALIDA: sACN o Art-Net DMX hacia multicast / unicast / broadcast, con placa, puerto y
 * frecuencia configurables.
 */

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const dgram = require('dgram');
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const dmx = require('./lib/dmx');
const cetc = require('./lib/cetc');

const PRESETS_DIR = path.join(__dirname, 'presets');
const INPUT_LABEL = ['Entrada 1', 'Entrada 2'];

function createApp(opts = {}) {
    const httpPort = opts.port || process.env.PORT || 3000;
    const artnetPort = opts.artnetInPort || dmx.ARTNET_PORT;
    const sacnPort = opts.sacnInPort || dmx.SACN_PORT;
    const verbose = opts.verbose !== false;

    if (!fs.existsSync(PRESETS_DIR)) fs.mkdirSync(PRESETS_DIR, { recursive: true });

    const app = express();
    app.use(express.json());
    // CORS: el previewer puede correr desde file:// o desde otro puerto y manda
    // frames binarios por POST, lo que dispara preflight OPTIONS.
    app.use((req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Max-Age', '86400');
        if (req.method === 'OPTIONS') return res.sendStatus(204);
        next();
    });
    app.use(express.static(path.join(__dirname, 'public')));
    const server = http.createServer(app);
    const io = new Server(server);

    const registry = new dmx.SourceRegistry(4000);
    const bridgeCid = crypto.randomBytes(16);
    const sequences = new Map();

    let config = dmx.normalizeConfig({}, dmx.DEFAULT_CONFIG);

    const stats = {
        received: [{ paquetes: 0, universos: 0 }, { paquetes: 0, universos: 0 }],
        sent: { artnet: 0, sacn: 0 },
        lastSendError: null,
        lastSendAt: null,
        boundTo: [null, null],
        multicastGroups: [0, 0],
        droppedMuted: [0, 0],
    };

    let inputSockets = [null, null];
    let outSocket = dgram.createSocket('udp4');

    function log(...args) {
        if (verbose) console.log(...args);
    }

    const ifaceAddr = (iface) => (!iface || iface === '0.0.0.0' ? undefined : iface);
    const portFor = (protocol) => (protocol === 'sacn' ? sacnPort : artnetPort);

    // ---------------------------------------------------------------- recepción
    function closeInput(i) {
        const sock = inputSockets[i];
        if (!sock) return;
        try { sock.dropMembership && sock.dropMembership(); } catch (e) { /* ignorado */ }
        try { sock.close(); } catch (e) { /* ignorado */ }
        inputSockets[i] = null;
    }

    function bindInput(i) {
        closeInput(i);
        const entrada = config.inputs[i];
        stats.boundTo[i] = null;
        stats.multicastGroups[i] = 0;
        if (!entrada.enabled) return;

        const addr = ifaceAddr(entrada.interface);
        const port = portFor(entrada.protocol);
        const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

        sock.on('error', (err) => log(`[${INPUT_LABEL[i]}] error: ${err.message}`));
        sock.on('message', (msg) => {
            const parsed = dmx.parseFor(entrada.protocol, msg);
            if (!parsed) return;

            // Silenciado POR ENTRADA: si el universo está silenciado acá, no entra al sistema
            if (dmx.isMutedInInput(i, config, parsed.universe)) {
                stats.droppedMuted[i]++;
                return;
            }

            stats.received[i].paquetes++;
            registry.update(i, parsed.universe, parsed.data);

            io.to(`in${i + 1}-${parsed.universe}`).to(`in${i + 1}-all`).emit('dmx-data', {
                protocol: i === 0 ? 'Entrada1' : 'Entrada2',
                input: i,
                proto: entrada.protocol,
                universe: parsed.universe,
                data: Array.from(parsed.data),
            });
        });

        sock.bind(port, addr, () => {
            stats.boundTo[i] = addr || '0.0.0.0';
            log(`[${INPUT_LABEL[i]}] ${entrada.protocol.toUpperCase()} escuchando en ${stats.boundTo[i]}:${port}`);

            if (entrada.protocol === 'sacn' && entrada.joinMulticast) {
                const from = Math.min(entrada.multicastFrom, entrada.multicastTo);
                const to = Math.min(Math.max(entrada.multicastFrom, entrada.multicastTo), from + 512);
                let joined = 0;
                for (let u = from; u <= to; u++) {
                    try {
                        sock.addMembership(dmx.sacnMulticastIp(u), addr);
                        joined++;
                    } catch (e) { /* grupo ya unido o sin soporte multicast */ }
                }
                stats.multicastGroups[i] = joined;
                log(`[${INPUT_LABEL[i]}] unido a ${joined} grupos multicast (universos ${from}-${to})`);
            }
        });

        inputSockets[i] = sock;
    }

    // ------------------------------------------------------------------- salida
    function rebindOut() {
        try { outSocket.close(); } catch (e) { /* ignorado */ }
        outSocket = dgram.createSocket('udp4');
        outSocket.on('error', (err) => { stats.lastSendError = err.message; });
        try {
            outSocket.bind(0, ifaceAddr(config.out.interface), () => {
                log(`[OUT] socket de salida en ${ifaceAddr(config.out.interface) || 'default'}`);
            });
        } catch (e) { /* ignorado */ }
        try { outSocket.setBroadcast(true); } catch (e) { /* ignorado */ }
    }

    function targetFor(universe) {
        const out = config.out;
        if (out.targetMode === 'broadcast') return '255.255.255.255';
        if (out.targetMode === 'unicast') return out.targetIp || '127.0.0.1';
        return out.protocol === 'sacn' ? dmx.sacnMulticastIp(universe) : (out.targetIp || '255.255.255.255');
    }

    const outPort = () => config.out.port || (config.out.protocol === 'artnet' ? artnetPort : sacnPort);

    function sendUniverse(universe, slots) {
        const visualizerUni = universe + (config.universeOffset || 0);
        const destIp = targetFor(visualizerUni);
        const key = `${config.out.protocol}:${universe}`;
        let seq = (sequences.get(key) || 0) + 1;
        if (seq > 255) seq = 0;
        sequences.set(key, seq);

        const packet = config.out.protocol === 'artnet'
            ? dmx.buildArtNetDmx(visualizerUni, slots, seq)
            : dmx.buildSacn(visualizerUni, slots, { cid: bridgeCid, sequence: seq, priority: 100 });

        if (config.out.targetMode === 'multicast' && config.out.protocol === 'sacn') {
            try {
                outSocket.setMulticastInterface(ifaceAddr(config.out.interface) || '0.0.0.0');
                outSocket.setMulticastTTL(32);
            } catch (e) { /* ignorado */ }
        }

        outSocket.send(packet, 0, packet.length, outPort(), destIp, (err) => {
            if (err) {
                stats.lastSendError = err.message;
            } else {
                stats.sent[config.out.protocol]++;
                stats.lastSendAt = Date.now();
            }
        });
    }

    // Bucle de salida: manda el estado UNIFICADO de cada universo activo
    let bridgeTimer = null;
    function bridgeTick() {
        if (!config.enabled) return;
        registry.purge();
        const merged = registry.unifiedAll('htp', config.merge.sources);
        for (const [universe, entry] of merged.entries()) {
            sendUniverse(universe, entry.data);
        }
    }

    function startBridgeLoop() {
        if (bridgeTimer) clearInterval(bridgeTimer);
        const hz = Math.max(1, Math.min(120, config.out.rate || 30));
        bridgeTimer = setInterval(bridgeTick, Math.round(1000 / hz));
    }
    startBridgeLoop();

    // ------------------------------------------------------------- estado -> UI
    function snapshot(now = Date.now()) {
        registry.purge(now);
        const merged = registry.unifiedAll('htp', config.merge.sources);
        const detail = {};
        for (const [uni, entry] of merged.entries()) {
            detail[uni] = { winner: entry.winner, present: entry.present };
        }
        for (let i = 0; i < 2; i++) stats.received[i].universos = registry.activeFor(i).length;
        return { merged, detail };
    }

    const stateTimer = setInterval(() => {
        const { merged, detail } = snapshot();
        io.emit('active-universes', {
            input1: registry.activeFor(0),
            input2: registry.activeFor(1),
            Unified: Array.from(merged.keys()),
        });
        io.emit('unified-info', detail);
        for (const [uni, entry] of merged.entries()) {
            io.to(`unified-${uni}`).to('unified-all').emit('dmx-data', {
                protocol: 'Unified', universe: uni, data: Array.from(entry.data),
            });
        }
    }, 500);

    const statsTimer = setInterval(() => io.emit('bridge-stats', stats), 2000);

    // ---------------------------------------------------------------- socket.io
    io.on('connection', (socket) => {
        log(`Cliente conectado: ${socket.id}`);
        socket.emit('bridge-config', config);
        socket.emit('bridge-stats', stats);
        const { detail } = snapshot();
        socket.emit('active-universes', {
            input1: registry.activeFor(0),
            input2: registry.activeFor(1),
            Unified: Array.from(registry.unifiedAll('htp', config.merge.sources).keys()),
        });
        socket.emit('unified-info', detail);

        socket.on('join-universe', (payload) => {
            let protocol = 'input1';
            let universeId = payload;
            if (typeof payload === 'object' && payload !== null) {
                protocol = payload.protocol;
                universeId = payload.universeId;
            }
            socket.rooms.forEach((room) => {
                if (/^(in1|in2|unified)-/.test(room)) socket.leave(room);
            });
            const prefix = protocol === 'Unified' ? 'unified' : (protocol === 'input2' ? 'in2' : 'in1');
            socket.join(`${prefix}-all`);
            if (universeId !== 'all') socket.join(`${prefix}-${universeId}`);
        });

        // Silenciar/dessilenciar un universo en una entrada (desde los chips del menú)
        socket.on('toggle-universe-mute', ({ input, universe }) => {
            const i = parseInt(input, 10);
            const u = parseInt(universe, 10);
            if (isNaN(i) || isNaN(u) || !config.inputs[i]) return;
            const muted = dmx.toggleMuted(config, i, u);
            // al silenciar, se descarta lo que ya estaba en el buffer de esa entrada
            if (muted) registry.sources[i].delete(u);
            io.emit('bridge-config', config);
            log(`[mute] ${INPUT_LABEL[i]} universo ${u} -> ${muted ? 'SILENCIADO' : 'activo'}`);
        });

        socket.on('get-network-interfaces', () => socket.emit('network-interfaces', listInterfaces()));
        socket.on('get-presets', () => socket.emit('presets-list', listPresets()));
        socket.on('update-bridge-config', (partial) => {
            applyConfig(partial);
            io.emit('bridge-config', config);
        });
        socket.on('save-preset', ({ name, config: presetConfig }) => {
            if (!name || !presetConfig) return;
            const safe = String(name).replace(/[^a-z0-9_-]/gi, '_');
            const normalized = dmx.normalizeConfig(presetConfig, dmx.DEFAULT_CONFIG);
            fs.writeFile(path.join(PRESETS_DIR, `${safe}.json`), JSON.stringify(normalized, null, 2), (err) => {
                if (!err) io.emit('presets-list', listPresets());
            });
        });
        socket.on('load-preset', (name) => {
            const safe = String(name).replace(/[^a-z0-9_-]/gi, '_');
            fs.readFile(path.join(PRESETS_DIR, `${safe}.json`), 'utf8', (err, raw) => {
                if (err) return;
                try {
                    applyConfig(JSON.parse(raw));
                    io.emit('bridge-config', config);
                } catch (e) {
                    console.error('Preset inválido:', e.message);
                }
            });
        });
        socket.on('disconnect', () => log(`Cliente desconectado: ${socket.id}`));
    });

    // -------------------------------------------------------------------- API
    app.get('/api/config', (req, res) => res.json({
        config,
        stats,
        interfaces: listInterfaces(),
        active: { input1: registry.activeFor(0), input2: registry.activeFor(1) },
    }));
    app.post('/api/config', (req, res) => {
        applyConfig(req.body || {});
        io.emit('bridge-config', config);
        res.json({ ok: true, config });
    });
    app.get('/api/stats', (req, res) => res.json({ stats }));
    app.post('/api/reset-stats', (req, res) => {
        stats.received = [{ paquetes: 0, universos: 0 }, { paquetes: 0, universos: 0 }];
        stats.sent = { artnet: 0, sacn: 0 };
        stats.droppedMuted = [0, 0];
        res.json({ ok: true });
    });
    // Silenciar por API (para automatizar / probar)
    app.post('/api/mute', (req, res) => {
        const i = parseInt(req.body.input, 10);
        const u = parseInt(req.body.universe, 10);
        if (isNaN(i) || isNaN(u) || !config.inputs[i]) return res.status(400).json({ ok: false, error: 'input/universe inválidos' });
        const muted = dmx.toggleMuted(config, i, u);
        if (muted) registry.sources[i].delete(u);
        io.emit('bridge-config', config);
        res.json({ ok: true, muted, config });
    });

    // ------------------------------------------------- CETC volumétrica (20 módulos)
    // Recibe el canvas de fetas Z del previewer (RGB crudo) y lo reparte en universos
    // Art-Net/sACN respetando el orden físico real de la instalación.
    const cetcState = {
        enabled: false,
        packing: 'port',          // 'port' (1.600) | 'packed' (1.420) | 'even' (1.440)
        layout: 'row2',           // 'row2' 1000x240 | 'row1' 2000x120
        fps: 40,
        gamma: 2.5,               // gamma nativa de las tiras; 1 = sin corregir
        patron: 'vangogh',
        // direccionamiento unicast: cada módulo tiene su propia placa
        ipMode: 'range',          // 'range' 2.0.0.1..20 | 'list' | 'single'
        ipBase: '2.0.0.',
        ipFrom: 1,
        ipList: null,
        // respaldo: si el navegador deja de mandar, el servidor genera el patrón
        fallback: true,
        fallbackPatron: 'vangogh',
        fallbackStep: 2,
        fallbackFps: 10,          // el generador en CPU es caro: no hace falta 40
        watchdogMs: 3000,
        tabla: null,
        emisor: null,
        convertir: null,
        destinos: null,
        ultimoFrame: null,
        ultimoFrameTs: 0,
        timer: null,
        calib: null,              // { universos:Set, rgb:[r,g,b], hasta:ms, etiqueta }
        stats: { frames: 0, universos: 0, ultimoEnvio: 0, msPorTick: 0, error: null,
                 fallbackActivo: false, framesFallback: 0, ultimoErrorTs: 0 },
    };
    const patronSrv = require('./lib/patron');
    const rec = require('./lib/rec');
    const REC_DIR = path.join(__dirname, 'grabaciones');
    const grabador = new rec.Grabador(REC_DIR);
    const reproductor = new rec.Reproductor(REC_DIR);
    let srvTiempo = 0;
    let bufFallback = null;
    let ultimoFallbackTs = 0;

    /** IP de destino de un módulo, según el modo de direccionamiento. */
    function ipDeModulo(m) {
        if (cetcState.ipMode === 'list' && Array.isArray(cetcState.ipList) && cetcState.ipList[m - 1]) {
            return cetcState.ipList[m - 1];
        }
        if (cetcState.ipMode === 'range') return `${cetcState.ipBase}${cetcState.ipFrom + m - 1}`;
        return null;   // 'single' -> usa la IP global del bridge
    }

    /** Destino por universo: en unicast cada módulo recibe lo suyo. */
    function construirDestinos() {
        if (!cetcState.tabla) return null;
        const esUnicast = config.out.targetMode === 'unicast';
        if (!esUnicast || cetcState.ipMode === 'single') return null;   // destino único global
        return cetcState.tabla.universos.map((u) => ipDeModulo(u.module));
    }

    function cetcRebuild() {
        const tabla = cetc.tablaUniversos(cetcState.packing, cetcState.layout);
        cetcState.tabla = tabla;
        cetcState.convertir = cetc.crearConvertidor(tabla);
        cetcState.emisor = cetc.crearEmisor(tabla, { gamma: cetcState.gamma });
        cetcState.destinos = construirDestinos();
        cetcState.ultimoFrame = null;
        cetcState.ultimoFrameTs = 0;
        log(`[CETC] ${tabla.universos.length} universos · ${tabla.bytesFrame} B/frame · ${cetcState.packing}/${cetcState.layout} · gamma ${cetcState.gamma}`);
        return tabla;
    }

    /** Paquetes sólidos para calibración: sólo los universos pedidos, el resto negro. */
    let bufNegro = null;
    function cetcPaquetesCalib(ahora) {
        const c = cetcState.calib;
        if (!c || ahora > c.hasta) { cetcState.calib = null; return null; }
        if (!bufNegro || bufNegro.length !== cetcState.tabla.bytesFrame) {
            bufNegro = Buffer.alloc(cetcState.tabla.bytesFrame, 0);
        }
        const paquetes = cetcState.emisor(bufNegro);
        // el emisor devuelve los paquetes con los datos; los pisamos con el color pedido
        for (const i of c.universos) {
            const pkt = paquetes[i];
            if (!pkt) continue;
            for (let d = 18; d < pkt.length; d += 3) {
                pkt[d] = c.rgb[0]; pkt[d + 1] = c.rgb[1]; pkt[d + 2] = c.rgb[2];
            }
        }
        return paquetes;
    }

    function cetcTick() {
        if (!cetcState.enabled || !cetcState.emisor) return;
        const t0 = Date.now();

        // 1) calibración activa: tiene prioridad sobre el contenido
        let paquetes = cetcPaquetesCalib(t0);
        let modo = 'calib';

        if (!paquetes && reproductor.activo) {
            // 2) reproducción de una toma grabada
            const f = reproductor.siguiente(t0);
            const frameRep = f || cetcState.ultimoReplay;
            if (frameRep) {
                cetcState.ultimoReplay = frameRep;
                paquetes = cetcState.emisor(frameRep);
                modo = 'replay';
            }
        }

        if (!paquetes) {
            // 3) ¿hay frames frescos del cliente?
            const fresco = cetcState.ultimoFrame && (t0 - cetcState.ultimoFrameTs) <= cetcState.watchdogMs;
            if (!fresco && cetcState.fallback) {
                // 3) respaldo: el servidor genera el patrón a su propia cadencia
                const periodo = 1000 / Math.max(1, Math.min(cetcState.fps, cetcState.fallbackFps));
                if (!bufFallback || t0 - ultimoFallbackTs >= periodo) {
                    ultimoFallbackTs = t0;
                    srvTiempo += periodo / 1000;
                    bufFallback = patronSrv.generarRGB(srvTiempo, {
                        layout: cetcState.layout,
                        patron: cetcState.fallbackPatron,
                        step: cetcState.fallbackStep,
                        salida: bufFallback,
                    });
                    cetcState.stats.framesFallback++;
                }
                paquetes = cetcState.emisor(bufFallback);
                cetcState.stats.fallbackActivo = true;
                modo = 'fallback';
            } else if (cetcState.ultimoFrame) {
                paquetes = cetcState.emisor(cetcState.ultimoFrame);
                cetcState.stats.fallbackActivo = false;
                modo = 'cliente';
            } else {
                cetcState.stats.fallbackActivo = false;
                return;   // sin frame y sin respaldo: no hay nada que mandar todavía
            }
        }

        // 4) despacho
        if (config.out.protocol === 'artnet') {
            const port = outPort();
            const destinos = cetcState.destinos;
            const destFijo = destinos ? null : targetFor(0);
            for (let i = 0; i < paquetes.length; i++) {
                const pkt = paquetes[i];
                const dest = destinos ? destinos[i] : destFijo;
                outSocket.send(pkt, 0, pkt.length, port, dest || destFijo);
            }
            stats.sent.artnet += paquetes.length;
            cetcState.stats.universos += paquetes.length;
        } else {
            const buffers = cetcState.convertir(cetcState.ultimoFrame);
            const us = cetcState.tabla.universos;
            for (let i = 0; i < us.length; i++) sendUniverse(us[i].universe, buffers[i]);
            cetcState.stats.universos += us.length;
        }

        cetcState.stats.ultimoEnvio = t0;
        cetcState.stats.modo = modo;
        cetcState.stats.msPorTick = Date.now() - t0;
    }

    function cetcStart() {
        if (cetcState.timer) { clearInterval(cetcState.timer); cetcState.timer = null; }
        if (!cetcState.enabled) return;
        if (!cetcState.tabla) cetcRebuild();
        const hz = Math.max(1, Math.min(120, cetcState.fps || 40));
        cetcState.timer = setInterval(cetcTick, Math.round(1000 / hz));
        log(`[CETC] salida activa a ${hz} Hz · ${cetcState.tabla.universos.length} universos`);
    }

    // Body crudo (RGB sin comprimir) para el frame del previewer
    const rawFrame = express.raw({ type: ['application/octet-stream', 'application/x-cetc-frame'], limit: '4mb' });

    app.post('/api/cetc/frame', rawFrame, (req, res) => {
        const esperado = cetc.dimsDe(cetcState.layout);
        const bytes = esperado.w * esperado.h * 3;
        if (!req.body || req.body.length !== bytes) {
            return res.status(400).json({
                ok: false,
                error: `frame de ${req.body ? req.body.length : 0} B; se esperan ${bytes} B (${esperado.w}x${esperado.h}x3) para layout ${cetcState.layout}`,
            });
        }
        cetcState.ultimoFrame = req.body;
        cetcState.ultimoFrameTs = Date.now();
        cetcState.stats.frames++;
        if (grabador.activo) grabador.agregar(req.body);
        res.json({ ok: true, bytes, enabled: cetcState.enabled });
    });

    app.get('/api/cetc/state', (req, res) => {
        const tabla = cetcState.tabla || cetc.tablaUniversos(cetcState.packing, cetcState.layout);
        const dims = cetc.dimsDe(cetcState.layout);
        const edadFrame = cetcState.ultimoFrameTs ? Date.now() - cetcState.ultimoFrameTs : null;
        res.json({
            enabled: cetcState.enabled,
            packing: cetcState.packing,
            layout: cetcState.layout,
            fps: cetcState.fps,
            gamma: cetcState.gamma,
            patron: cetcState.patron,
            ips: { mode: cetcState.ipMode, base: cetcState.ipBase, from: cetcState.ipFrom,
                   lista: cetcState.ipList, porModulo: [1, 2, 3, 20].map((m) => ipDeModulo(m)) },
            fallback: { activo: cetcState.stats.fallbackActivo, habilitado: cetcState.fallback,
                        patron: cetcState.fallbackPatron, step: cetcState.fallbackStep,
                        fps: cetcState.fallbackFps, watchdogMs: cetcState.watchdogMs },
            direccionamiento: cetcState.destinos ? 'unicast por módulo' : 'destino único del bridge',
            universos: tabla.universos.length,
            bytesPorFrame: tabla.bytesFrame,
            canvas: `${dims.w}x${dims.h}`,
            edadUltimoFrameMs: edadFrame,
            grabacion: grabador.estado(),
            reproduccion: reproductor.estado(),
            geometria: cetc.GEOM,
            stats: cetcState.stats,
        });
    });

    app.post('/api/cetc/config', express.json(), (req, res) => {
        const b = req.body || {};
        const antes = `${cetcState.packing}/${cetcState.layout}`;
        const gammaAntes = cetcState.gamma;
        if (b.packing && ['port', 'packed', 'even'].includes(b.packing)) cetcState.packing = b.packing;
        if (b.layout && ['row2', 'row1'].includes(b.layout)) cetcState.layout = b.layout;
        if (b.fps) cetcState.fps = Math.max(1, Math.min(120, parseInt(b.fps, 10) || 40));
        if (typeof b.enabled === 'boolean') cetcState.enabled = b.enabled;
        if (b.gamma !== undefined) cetcState.gamma = Math.max(0.1, Math.min(4, Number(b.gamma) || 1));
        if (b.patron && patronSrv.PATRONES.includes(b.patron)) cetcState.patron = b.patron;

        // direccionamiento unicast por módulo
        if (b.ipMode && ['range', 'list', 'single'].includes(b.ipMode)) cetcState.ipMode = b.ipMode;
        if (typeof b.ipBase === 'string') cetcState.ipBase = b.ipBase;
        if (b.ipFrom !== undefined) cetcState.ipFrom = parseInt(b.ipFrom, 10) || 1;
        if (Array.isArray(b.ipList)) cetcState.ipList = b.ipList.map(String);

        // respaldo y watchdog
        if (typeof b.fallback === 'boolean') cetcState.fallback = b.fallback;
        if (b.fallbackPatron && patronSrv.PATRONES.includes(b.fallbackPatron)) cetcState.fallbackPatron = b.fallbackPatron;
        if (b.fallbackStep) cetcState.fallbackStep = Math.max(1, Math.min(4, parseInt(b.fallbackStep, 10) || 2));
        if (b.fallbackFps) cetcState.fallbackFps = Math.max(1, Math.min(60, parseInt(b.fallbackFps, 10) || 10));
        if (b.watchdogMs) cetcState.watchdogMs = Math.max(500, Math.min(60000, parseInt(b.watchdogMs, 10) || 3000));

        if (`${cetcState.packing}/${cetcState.layout}` !== antes || cetcState.gamma !== gammaAntes) {
            cetcRebuild();
        } else {
            cetcState.destinos = construirDestinos();
        }
        cetcStart();
        const t = cetcState.tabla || cetc.tablaUniversos(cetcState.packing, cetcState.layout);
        io.emit('cetc-state', { enabled: cetcState.enabled, packing: cetcState.packing, universos: t.universos.length });
        res.json({
            ok: true, enabled: cetcState.enabled, packing: cetcState.packing, layout: cetcState.layout,
            universos: t.universos.length, gamma: cetcState.gamma,
            unicastPorModulo: !!cetcState.destinos, fallback: cetcState.fallback,
        });
    });

    // ------------------------------------------------------------- calibración
    // Enciende un módulo, un puerto o un universo solo, por N segundos. Sirve para
    // verificar el cableado y la orientación de cada tira en la sala.
    app.post('/api/cetc/calib', express.json(), (req, res) => {
        if (!cetcState.tabla) cetcRebuild();
        const b = req.body || {};
        const t = cetcState.tabla;
        const COLORES = { R: [255, 0, 0], G: [0, 255, 0], B: [0, 0, 255], W: [255, 255, 255],
                          Y: [255, 255, 0], C: [0, 255, 255], M: [255, 0, 255] };
        const rgb = COLORES[String(b.color || 'W').toUpperCase()] || COLORES.W;
        const modo = b.modo || 'modulo';
        const segundos = Math.max(1, Math.min(120, Number(b.segundos) || 10));
        const idx = new Set();

        if (modo === 'modulo') {
            const m = parseInt(b.id, 10);
            if (!(m >= 1 && m <= 20)) return res.status(400).json({ ok: false, error: 'id de módulo 1..20' });
            t.universos.forEach((u, i) => { if (u.module === m) idx.add(i); });
        } else if (modo === 'puerto') {
            const m = parseInt(b.id, 10);
            const p = parseInt(b.puerto, 10);
            t.universos.forEach((u, i) => { if (u.module === m && u.portGlobal === p) idx.add(i); });
            if (!idx.size) return res.status(400).json({ ok: false, error: `módulo ${m} no tiene puerto ${p}` });
        } else if (modo === 'universo') {
            const u = parseInt(b.id, 10);
            if (!(u >= 0 && u < t.universos.length)) return res.status(400).json({ ok: false, error: 'universo fuera de rango' });
            idx.add(u);
        } else {
            return res.status(400).json({ ok: false, error: 'modo: modulo | puerto | universo' });
        }

        cetcState.calib = {
            universos: Array.from(idx), rgb,
            hasta: Date.now() + segundos * 1000,
            etiqueta: `${modo} ${b.id}${b.puerto ? '/' + b.puerto : ''}`,
        };
        log(`[CETC] calibración: ${cetcState.calib.etiqueta} · ${idx.size} universos · ${segundos}s`);
        res.json({ ok: true, etiqueta: cetcState.calib.etiqueta, universos: idx.size, segundos, rgb });
    });

    // ------------------------------------------------- grabación y reproducción
    app.post('/api/cetc/record/start', express.json(), (req, res) => {
        if (!cetcState.tabla) cetcRebuild();
        const b = req.body || {};
        const dims = cetc.dimsDe(cetcState.layout);
        const meta = grabador.abrir(b.nombre || `toma_${Date.now()}`, {
            layout: cetcState.layout, w: dims.w, h: dims.h,
            bytesFrame: cetcState.tabla.bytesFrame, fps: b.fps || 10,
        });
        log(`[CETC] grabando "${meta.nombre}" a ${meta.fps} fps`);
        res.json({ ok: true, grabando: meta });
    });

    app.post('/api/cetc/record/stop', express.json(), (req, res) => {
        const est = grabador.cerrar();
        log(`[CETC] grabación cerrada: ${est.frames} frames · ${est.mb} MB (comprimido ${est.ratio}x)`);
        res.json({ ok: true, grabacion: est });
    });

    app.get('/api/cetc/recordings', (req, res) => {
        res.json({ grabando: grabador.estado(), reproduciendo: reproductor.estado(),
                   tomas: reproductor.listar() });
    });

    app.post('/api/cetc/replay', express.json(), (req, res) => {
        if (!cetcState.tabla) cetcRebuild();
        const b = req.body || {};
        try {
            const meta = reproductor.cargar(b.nombre);
            reproductor.loop = b.loop !== false;
            cetcState.ultimoReplay = null;
            log(`[CETC] reproduciendo "${meta.nombre}" · ${meta.frames} frames · loop ${reproductor.loop}`);
            res.json({ ok: true, reproduciendo: reproductor.estado(), meta });
        } catch (e) {
            res.status(400).json({ ok: false, error: e.message });
        }
    });

    app.post('/api/cetc/replay/stop', express.json(), (req, res) => {
        const est = reproductor.detener();
        cetcState.ultimoReplay = null;
        res.json({ ok: true, reproduciendo: est });
    });

    app.post('/api/cetc/calib/stop', express.json(), (req, res) => {
        cetcState.calib = null;
        res.json({ ok: true });
    });

    // ------------------------------------------------------------------ health
    // 200 sólo si la sala está recibiendo datos (del cliente o del respaldo).
    app.get('/health', (req, res) => {
        const ahora = Date.now();
        const edad = cetcState.ultimoFrameTs ? ahora - cetcState.ultimoFrameTs : null;
        const enviando = cetcState.stats.ultimoEnvio && (ahora - cetcState.stats.ultimoEnvio) < 2000;
        const problemas = [];
        if (!cetcState.enabled) problemas.push('emisión desactivada');
        if (cetcState.enabled && !enviando) problemas.push('no se está enviando nada');
        if (cetcState.enabled && !cetcState.stats.fallbackActivo && (edad === null || edad > cetcState.watchdogMs)) {
            problemas.push('el cliente no manda frames y el respaldo está apagado');
        }
        if (edad !== null && edad > cetcState.watchdogMs && !cetcState.stats.fallbackActivo) {
            problemas.push(`último frame hace ${Math.round(edad / 1000)}s`);
        }
        const ok = problemas.length === 0;
        res.status(ok ? 200 : 503).json({
            ok,
            estado: cetcState.stats.fallbackActivo ? 'respaldo' : (cetcState.enabled ? 'normal' : 'apagado'),
            modo: cetcState.stats.modo || null,
            universos: cetcState.tabla ? cetcState.tabla.universos.length : 0,
            fps: cetcState.fps,
            msPorTick: cetcState.stats.msPorTick,
            edadUltimoFrameMs: edad,
            framesCliente: cetcState.stats.frames,
            framesRespaldo: cetcState.stats.framesFallback,
            ultimoError: cetcState.stats.error,
            problemas,
        });
    });

    // Tabla de ruteo para TouchDesigner / LEDBuild
    app.get('/api/cetc/routing.tsv', (req, res) => {
        const packing = ['port', 'packed', 'even'].includes(req.query.packing) ? req.query.packing : cetcState.packing;
        const filas = cetc.tablaRuteo(packing);
        const head = 'universe\tmodule\tboard\tport\tport_global\tpx\tchannels\tnet\tsubnet\tuniverse_local';
        const body = filas.map((f) => [f.universe, f.module, f.board ?? '', f.port ?? '', f.port_global ?? '',
            f.px, f.channels, f.net, f.subnet, f.universe_local].join('\t')).join('\n');
        res.type('text/tab-separated-values').send(`${head}\n${body}`);
    });

    // ------------------------------------------------------------- config apply
    function applyConfig(partial) {
        const antes = config.inputs.map((e) => ({ protocol: e.protocol, enabled: e.enabled, interface: e.interface, from: e.multicastFrom, to: e.multicastTo }));
        const outIfaceAntes = config.out.interface;

        config = dmx.normalizeConfig(Object.assign({}, config, partial), dmx.DEFAULT_CONFIG);

        for (let i = 0; i < 2; i++) {
            const a = antes[i];
            const b = config.inputs[i];
            if (a.protocol !== b.protocol || a.enabled !== b.enabled || a.interface !== b.interface
                || a.from !== b.multicastFrom || a.to !== b.multicastTo) {
                bindInput(i);
            }
        }
        if (config.out.interface !== outIfaceAntes) rebindOut();
        if (config.enabled) startBridgeLoop();
    }

    function listInterfaces() {
        const nets = os.networkInterfaces();
        const list = [];
        for (const name of Object.keys(nets)) {
            for (const net of nets[name] || []) {
                if (net.family === 'IPv4' || net.family === 4) {
                    if (net.internal && net.address !== '127.0.0.1') continue;
                    list.push({ name, address: net.address, internal: !!net.internal });
                }
            }
        }
        if (!list.some((n) => n.address === '127.0.0.1')) {
            list.push({ name: 'Loopback', address: '127.0.0.1', internal: true });
        }
        return list;
    }

    function listPresets() {
        try {
            return fs.readdirSync(PRESETS_DIR).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
        } catch (e) {
            return [];
        }
    }

    // ------------------------------------------------------------------ arranque
    function start() {
        bindInput(0);
        bindInput(1);
        rebindOut();
        return new Promise((resolve) => {
            server.listen(httpPort, '0.0.0.0', () => {
                log(`[+] Panel en http://localhost:${httpPort}`);
                log(`[+] Art-Net UDP ${artnetPort} · sACN UDP ${sacnPort}`);
                resolve({ httpPort, artnetInPort: artnetPort, sacnInPort: sacnPort });
            });
        });
    }

    function stop() {
        if (bridgeTimer) clearInterval(bridgeTimer);
        clearInterval(stateTimer);
        clearInterval(statsTimer);
        closeInput(0);
        closeInput(1);
        try { outSocket.close(); } catch (e) { /* ignorado */ }
        return new Promise((resolve) => {
            io.close(() => server.close(() => resolve()));
        });
    }

    return {
        app, server, io, registry, stats, start, stop,
        getConfig: () => config,
        applyConfig,
        dmx,
        DEFAULT_CONFIG: dmx.DEFAULT_CONFIG,
        ports: { httpPort, artnetInPort: artnetPort, sacnInPort: sacnPort },
    };
}

if (require.main === module) {
    const inst = createApp();
    inst.start().then(() => console.log('[+] Panel: http://localhost:' + inst.ports.httpPort));
}

module.exports = { createApp };
