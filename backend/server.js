/* =====================================================================
   AETERNA LEDGER — Backend (Xaman / XRPL Mainnet)
   Compatible con el nuevo index.html
   Variables de entorno (Render → Environment):
     XUMM_APIKEY (o XUMM_API_KEY), XUMM_APISECRET (o XUMM_API_SECRET)
     TREASURY_ADDRESS, MINTING_ADDRESS, MINTING_SECRET, PORT
   Opcionales:
     ALLOWED_ORIGINS  → dominios permitidos por CORS, separados por coma (ej. https://tudominio.com)
     ADMIN_API_KEY    → habilita /api/mint-nft (deshabilitado si no existe)
     PLATFORM_FEE_BPS → comisión de la plataforma en puntos básicos sobre cada compra del Marketplace (150 = 1.5 %, valor por defecto). 0 la desactiva. Máx. 2000
     PLATFORM_FEE_STORE_BPS → comisión para compras de la Store (por defecto 150 = 1.5 %; 0 para no cobrar en la Store)
     PLATFORM_FEE_JOEY   → 'off' para no cobrar comisión a usuarios de Joey (por defecto 'on')
     ADMIN_ADDRESSES  → cuentas con permisos de administrador en la web, separadas por coma (por defecto MINTING_ADDRESS y TREASURY_ADDRESS)
     MEDIA_OVERRIDES_FILE / TRANSFERS_FILE → rutas de los archivos de datos (por defecto ./data/*.json; en Render usa un Disk)
     UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN → (opcional, gratis) guarda registro, medios, transferencias y conexiones de forma PERMANENTE
     ANALYTICS_FILE   → (sin Upstash) archivo de conexiones de billeteras (por defecto ./data/connections.jsonl)
     STORE_ADDRESSES  → cuentas cuyas ventas son de la Store, separadas por coma (por defecto MINTING_ADDRESS)
     (mint por lotes: /api/batch-info y /api/mint-batch-payload usan XLS-56 BatchV1_1; no requieren variables nuevas)
     PINATA_JWT       → (Alchemy) JWT de Pinata para subir los metadatos del premio al reclamarlo; PINATA_API_URL opcional
     ALCHEMY_ALLOW_FILE_STORAGE → solo pruebas: permite activar Alchemy sin Redis (no usar en producción)
     REGISTRY_FILE    → ruta del registro del Marketplace (por defecto ./data/registry.json; en Render usa un Disk, ej. /var/data/registry.json)
   ===================================================================== */
require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { XummSdk } = require('xumm-sdk');
const xrpl = require('xrpl');

const PORT = process.env.PORT || 3000;
const XUMM_API_KEY = process.env.XUMM_API_KEY || process.env.XUMM_APIKEY;
const XUMM_API_SECRET = process.env.XUMM_API_SECRET || process.env.XUMM_APISECRET;
const TREASURY_ADDRESS = process.env.TREASURY_ADDRESS;
const MINTING_ADDRESS = process.env.MINTING_ADDRESS;
const MINTING_SECRET = process.env.MINTING_SECRET;
const bpsEnv = (name, def) => { const n = parseInt(process.env[name] ?? String(def), 10); return Number.isFinite(n) ? Math.min(2000, Math.max(0, n)) : def; };
const FEE_BPS = bpsEnv('PLATFORM_FEE_BPS', 150);
const FEE_STORE_BPS = bpsEnv('PLATFORM_FEE_STORE_BPS', 150);
const FEE_JOEY = String(process.env.PLATFORM_FEE_JOEY || 'on').toLowerCase() !== 'off';
const ADMIN_API_KEY = process.env.ADMIN_API_KEY;
const XRPL_WS = 'wss://xrplcluster.com';
const RIPPLE_EPOCH = 946684800;

const xumm = new XummSdk(XUMM_API_KEY, XUMM_API_SECRET);

const app = express();
app.set('trust proxy', 1);   // Render está detrás de un proxy: necesario para limitar por IP
const origins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors(origins.length ? { origin: origins } : undefined));
app.use(express.json({ limit: '100kb' }));

/* ---------- Utilidades ---------- */
const HEX64 = /^[0-9A-Fa-f]{64}$/;
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const isAddr = a => typeof a === 'string' && xrpl.isValidClassicAddress(a);
const ADMIN_ADDRESSES = (process.env.ADMIN_ADDRESSES || [MINTING_ADDRESS, TREASURY_ADDRESS].filter(Boolean).join(',')).split(',').map(x => x.trim()).filter(isAddr);
const isAdminAccount = a => ADMIN_ADDRESSES.includes(a);
const STORE_ADDRESSES = (process.env.STORE_ADDRESSES || MINTING_ADDRESS || '').split(',').map(x => x.trim()).filter(isAddr);
// comisión redondeada hacia arriba (mínimo 1 drop si el precio > 0)
function calcFee(amountDrops, bps) {
    const amt = BigInt(amountDrops);
    if (!bps || amt <= 0n) return 0n;
    const fee = (amt * BigInt(bps) + 9999n) / 10000n;
    return fee < 1n ? 1n : fee;
}

// Convierte el precio a drops sin errores de coma flotante. Prioriza amountDrops (lo envía el front).
function readDrops(body, { allowZero = false } = {}) {
    let drops;
    if (body.amountDrops !== undefined && /^\d+$/.test(String(body.amountDrops))) drops = String(body.amountDrops);
    else {
        try { drops = xrpl.xrpToDrops(String(body.priceXRP)); }
        catch (e) { throw new HttpError(400, 'Precio inválido (máximo 6 decimales).'); }
    }
    if (!allowZero && BigInt(drops) <= 0n) throw new HttpError(400, 'El precio debe ser mayor que 0.');
    return drops;
}

async function withClient(fn) {
    const client = new xrpl.Client(XRPL_WS);
    await client.connect();
    try { return await fn(client); }
    finally { try { await client.disconnect(); } catch (e) { /* ignorar */ } }
}
const rippledError = e => (e && e.data && e.data.error) || (e && e.error) || null;

async function createPayload(txjson, instruction, extraOptions) {
    const created = await xumm.payload.create({
        txjson,
        options: { expire: 5, ...(extraOptions || {}) },   // el QR vence en 5 minutos
        custom_meta: instruction ? { instruction: String(instruction).slice(0, 200) } : undefined
    });
    if (!created || !created.uuid) throw new HttpError(502, 'Xaman no pudo crear el payload.');
    return { uuid: created.uuid, qr_code: created.refs.qr_png, deep_link: created.next.always };
}
// Xaman (por defecto): crea el payload y devuelve el QR.  Joey (wallet:'joey'): devuelve la transacción sin firmar
// para que la web la envíe a la billetera por WalletConnect (xrpl_signTransaction).
async function respondTx(req, res, txjson, instruction, { options, extra } = {}) {
    if (req.body && req.body.wallet === 'joey') return res.json({ success: true, wallet: 'joey', txjson, ...(extra || {}) });
    res.json({ success: true, ...(await createPayload(txjson, instruction, options)), ...(extra || {}) });
}
const wrap = handler => async (req, res) => {
    try { await handler(req, res); }
    catch (e) {
        const status = e.status || 500;
        if (status >= 500) console.error(`[${req.method} ${req.path}]`, e);
        res.status(status).json({ success: false, error: e.message || 'Error interno del servidor' });
    }
};

// Lee una oferta NFTokenOffer del ledger (null si no existe)
async function getOffer(client, index) {
    try {
        const r = await client.request({ command: 'ledger_entry', index, ledger_index: 'validated' });
        const node = r.result.node;
        return node && node.LedgerEntryType === 'NFTokenOffer' ? node : null;
    } catch (e) {
        const code = rippledError(e);
        if (code === 'entryNotFound' || code === 'malformedRequest' || code === 'objectNotFound') return null;
        throw e;
    }
}
async function getSellOffers(client, nftId) {
    try {
        const r = await client.request({ command: 'nft_sell_offers', nft_id: nftId });
        return r.result.offers || [];
    } catch (e) {
        if (rippledError(e) === 'objectNotFound') return [];
        throw e;
    }
}
const isExpired = exp => !!exp && exp + RIPPLE_EPOCH <= Date.now() / 1000;

/* ---------- Límite de peticiones por IP (en memoria) ---------- */
const hits = new Map();
setInterval(() => hits.clear(), 60 * 1000).unref();
const rateLimit = max => (req, res, next) => {
    const k = req.ip + req.path.split('/').slice(0, 3).join('/');
    const n = (hits.get(k) || 0) + 1; hits.set(k, n);
    if (n > max) return res.status(429).json({ success: false, error: 'Demasiadas solicitudes. Espera un minuto.' });
    next();
};
app.use('/api/', rateLimit(90));

/* ---------- Almacenamiento: archivo (temporal en Render gratis) o Upstash Redis (permanente y gratis) ----------
   Con UPSTASH_REDIS_REST_URL y UPSTASH_REDIS_REST_TOKEN todo se guarda en Redis y sobrevive a reinicios y despliegues. */
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_REDIS = !!(UPSTASH_URL && UPSTASH_TOKEN && typeof fetch === 'function');
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
async function redisCall(path, body) {
    const r = await fetch(UPSTASH_URL + path, { method: 'POST', headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(j.error || ('Upstash HTTP ' + r.status));
    return j;
}
const redis = async cmd => (await redisCall('', cmd)).result;
const redisPipeline = async cmds => (await redisCall('/pipeline', cmds)).map(x => { if (x.error) throw new Error(x.error); return x.result; });
const storeReady = [];
// Objeto persistente { data, save }. "data" nunca se reemplaza (solo se muta), así las rutas pueden guardar una referencia.
function jsonStore(name, file) {
    const data = {}, key = 'aeterna:' + name;
    let loaded = !USE_REDIS, timer = null;
    const loadRemote = async () => {
        const raw = await redis(['GET', key]);
        if (raw) { const remote = JSON.parse(raw); for (const k of Object.keys(remote)) if (!(k in data)) data[k] = remote[k]; }
        loaded = true;
    };
    if (USE_REDIS) {
        storeReady.push((async () => {
            for (let i = 0; i < 3 && !loaded; i++) { try { await loadRemote(); } catch (e) { console.error('[redis] lectura de', name, 'falló:', e.message); await sleepMs(1500); } }
            if (!loaded) { const t = setInterval(() => loadRemote().then(() => clearInterval(t)).catch(() => {}), 30000); t.unref(); }   // no se guarda hasta leer, para no pisar datos remotos
        })());
    } else {
        try { Object.assign(data, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { /* primera vez */ }
    }
    const save = () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
            if (!loaded) return;
            const body = JSON.stringify(data);
            if (USE_REDIS) { try { await redis(['SET', key, body]); } catch (e) { console.error('[redis] escritura de', name, 'falló:', e.message); } }
            else {
                try { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = file + '.tmp'; fs.writeFileSync(tmp, body); fs.renameSync(tmp, file); }
                catch (e) { console.error('[store] no se pudo guardar', file, e.message); }
            }
        }, 500);
    }
    return { data, save };
}

/* ---------- Registro del Marketplace ----------
   XRPL no permite listar "todas las ofertas activas". Aquí se guardan los NFTs publicados desde tu web
   (de CUALQUIER emisor). Cada entrada se verifica contra el ledger y las que dejan de estar a la venta se eliminan solas. */
const REGISTRY_FILE = process.env.REGISTRY_FILE || path.join(__dirname, 'data', 'registry.json');
const REGISTRY_MAX = 5000;
const CATEGORIES = ['Planets & Moons', 'Stars & Stellar Systems', 'Fauna & Wild Species', 'Botany & Master Flora', 'Minerals & Pure Elements', 'Global Geography & Waters', 'Concepts, Ideas & Knowledge', 'Symbols, Archetypes & Culture', 'Art & Creation'];
const registryStore = jsonStore('registry', REGISTRY_FILE);
const registry = registryStore.data;
const saveRegistry = registryStore.save;
// ¿Tiene una oferta de venta pública en XRP, vigente y hecha por su dueño actual?
// Devuelve { seller } si hay oferta pública vigente de su dueño actual; null si no.
async function hasPublicListing(client, id) {
    const offers = (await getSellOffers(client, id)).filter(o => (o.flags & 1) && typeof o.amount === 'string' && !o.destination && !isExpired(o.expiration));
    if (!offers.length) return null;
    try {
        const info = await client.request({ command: 'nft_info', nft_id: id });
        if (info.result.is_burned) return null;
        const mine = offers.find(o => o.owner === info.result.owner);
        return mine ? { seller: mine.owner } : null;
    } catch (e) { return { seller: offers[0].owner }; }   // si el servidor no soporta nft_info, confiar en la oferta
}
app.get('/api/market-registry', (req, res) => {
    const ids = Object.entries(registry).sort((a, b) => b[1].ts - a[1].ts).slice(0, 2000)
        .map(([nftokenId, v]) => ({ nftokenId, category: v.category || null, seller: v.seller || null, ts: v.ts }));
    res.json({ success: true, ids });
});
app.post('/api/market-registry', rateLimit(30), wrap(async (req, res) => {
    const { nftokenId, category } = req.body;
    if (!HEX64.test(nftokenId || '')) throw new HttpError(400, 'NFTokenID inválido.');
    const id = nftokenId.toUpperCase();
    if (!registry[id] && Object.keys(registry).length >= REGISTRY_MAX) throw new HttpError(503, 'Registro lleno.');
    // Los nodos públicos pueden ir 1-2 ledgers atrás: reintentar unos segundos antes de rechazar
    let ok = null;
    for (let i = 0; i < 4 && !ok; i++) {
        if (i) await new Promise(r => setTimeout(r, 3000));
        ok = await withClient(client => hasPublicListing(client, id));
    }
    if (!ok) throw new HttpError(404, 'Este NFT no tiene una oferta de venta pública activa en XRPL.');
    registry[id] = { category: CATEGORIES.includes(category) ? category : (registry[id] && registry[id].category) || null, seller: ok.seller, ts: Date.now() };
    saveRegistry();
    res.json({ success: true });
}));
// Limpieza periódica: elimina del registro lo que ya no está a la venta (vendido, cancelado o expirado)
async function pruneRegistry() {
    const stale = Object.entries(registry).filter(([, v]) => Date.now() - v.ts > 10 * 60 * 1000).map(([id]) => id);
    if (!stale.length) return;
    try {
        await withClient(async client => {
            for (const id of stale) {
                try { const l = await hasPublicListing(client, id); if (!l) { delete registry[id]; } else { registry[id].ts = Date.now(); registry[id].seller = l.seller; } }
                catch (e) { /* conservar ante errores de red */ }
            }
        });
        saveRegistry();
    } catch (e) { console.error('[registry] limpieza falló:', e.message); }
}
setInterval(pruneRegistry, 30 * 60 * 1000).unref();


/* ---------- Registro de conexiones de billeteras + sesión de administrador ----------
   Solo se guarda: dirección pública, tipo de billetera y fecha/hora. Xaman se registra en el servidor (firma verificada);
   Joey lo informa la web y se marca como "no verificado". La sesión de administrador se obtiene con una FIRMA de Xaman. */
const CONN_MAX = 50000, CONN_KEY = 'aeterna:connections';
const connections = [];
const CONN_FILE = process.env.ANALYTICS_FILE || path.join(__dirname, 'data', 'connections.jsonl');
storeReady.push((async () => {
    try {
        if (USE_REDIS) { for (const row of (await redis(['LRANGE', CONN_KEY, '0', '-1'])) || []) { try { connections.push(JSON.parse(row)); } catch (e) {} } }
        else { for (const line of fs.readFileSync(CONN_FILE, 'utf8').split('\n').filter(Boolean).slice(-CONN_MAX)) { try { connections.push(JSON.parse(line)); } catch (e) {} } }
    } catch (e) { if (USE_REDIS) console.error('[redis] lectura de conexiones falló:', e.message); }
})());
function recordConnection(account, wallet, verified) {
    const now = Date.now();
    for (let i = connections.length - 1; i >= 0 && now - connections[i].t < 60000; i--) if (connections[i].a === account && connections[i].w === wallet) return;   // evita duplicados inmediatos
    const ev = { t: now, a: account, w: wallet, v: !!verified };
    connections.push(ev);
    if (connections.length > CONN_MAX) connections.splice(0, connections.length - CONN_MAX);
    if (USE_REDIS) redisPipeline([['RPUSH', CONN_KEY, JSON.stringify(ev)], ['LTRIM', CONN_KEY, String(-CONN_MAX), '-1']]).catch(e => console.error('[redis] conexión no guardada:', e.message));
    else { try { fs.mkdirSync(path.dirname(CONN_FILE), { recursive: true }); fs.appendFile(CONN_FILE, JSON.stringify(ev) + '\n', () => {}); } catch (e) {} }
}
const pendingAdmin = new Map();   // uuid -> acción de administrador pendiente de firma
const adminSessions = new Map();   // token -> { account, exp }
const pendingConnect = new Map();  // uuid de SignIn de conexión -> ts
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of adminSessions) if (v.exp < now) adminSessions.delete(k);
    for (const [k, v] of pendingConnect) if (now - v > 15 * 60 * 1000) pendingConnect.delete(k);
}, 5 * 60 * 1000).unref();
function issueAdminSession(account) {
    const token = crypto.randomBytes(32).toString('hex');
    adminSessions.set(token, { account, exp: Date.now() + 12 * 60 * 60 * 1000 });
    return token;
}
function adminFromReq(req) {
    const m = (req.get('authorization') || '').match(/^Bearer ([a-f0-9]{64})$/);
    const sess = m && adminSessions.get(m[1]);
    if (!sess || sess.exp < Date.now()) throw new HttpError(401, 'Sesión de administrador no válida o vencida.');
    return sess.account;
}
app.post('/api/analytics/connect', rateLimit(30), wrap(async (req, res) => {
    const { account, wallet } = req.body;
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    if (wallet !== 'joey') throw new HttpError(400, 'Solo se informan conexiones de Joey (Xaman se registra en el servidor).');
    recordConnection(account, 'joey', false);
    res.json({ success: true });
}));
app.get('/api/admin/analytics', rateLimit(60), wrap(async (req, res) => {
    adminFromReq(req);
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const since = Date.now() - days * 86400000;
    const seen = new Set();
    const all = connections.map(e => { const n = !seen.has(e.a); seen.add(e.a); return { ...e, n }; });
    if (req.query.format === 'csv') {
        const rows = ['utc_time,wallet_address,wallet,verified,first_connection', ...all.map(e => `${new Date(e.t).toISOString()},${e.a},${e.w},${e.v ? 'yes' : 'no'},${e.n ? 'yes' : 'no'}`)];
        res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="aeterna-connections.csv"' });
        return res.send(rows.join('\n') + '\n');
    }
    res.json({ success: true, storage: USE_REDIS ? 'redis' : 'file', now: Date.now(), days,
        totals: { events: all.length, unique: seen.size, verified: all.filter(e => e.v).length },
        events: all.filter(e => e.t >= since).slice(-20000) });
}));
// Verificación de sesión de administrador (firma de Xaman; no crea ningún evento de conexión)
app.post('/api/admin/session', rateLimit(20), wrap(async (req, res) => {
    const { account } = req.body;
    if (!isAddr(account) || !isAdminAccount(account)) throw new HttpError(403, 'Esta cuenta no es administradora.');
    const created = await createPayload({ TransactionType: 'SignIn' }, 'Aeterna Ledger: admin session', { signer: account });
    pendingAdmin.set(created.uuid, { kind: 'session', account, ts: Date.now() });
    res.json({ success: true, ...created });
}));

/* ---------- Medios alternativos de IPFS (solo administradores) ----------
   El NFT ya minteado no puede cambiar su URI, pero la web puede mostrar otra dirección IPFS (imagen y/o video),
   servida por un gateway gratuito (Orbitor). Se exige una firma de Xaman de una cuenta administradora. */
const CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{40,}|k[a-z0-9]{40,}|z[1-9A-HJ-NP-Za-km-z]{40,})$/i;
// null = no se envió (sin cambios) · '' = borrar · 'ipfs://CID[/ruta]' o 'https://…' = valor
function normalizeMedia(v) {
    if (v === undefined || v === null) return null;
    let s = String(v).trim();
    if (!s) return '';
    if (s.length > 600 || /[\s<>"'`\\]/.test(s)) throw new HttpError(400, 'Dirección de medios inválida.');
    let m = s.match(/^https?:\/\/[^/]+\/ipfs\/([^/?#]+)(\/[^?#]*)?/i) || s.match(/^https?:\/\/([a-z2-7]{40,})\.ipfs\.[^/]+(\/[^?#]*)?/i);
    if (m) s = 'ipfs://' + m[1] + (m[2] || '');
    s = s.replace(/^\/ipfs\//i, 'ipfs://').replace(/^ipfs:\/\/ipfs\//i, 'ipfs://');
    if (!/^[a-z]+:/i.test(s) && CID_RE.test(s.split('/')[0])) s = 'ipfs://' + s;
    if (/^ipfs:\/\//i.test(s)) {
        const rest = s.slice(7);
        if (!CID_RE.test(rest.split('/')[0])) throw new HttpError(400, 'CID de IPFS inválido.');
        return 'ipfs://' + rest;
    }
    if (/^https:\/\//i.test(s)) return s;
    throw new HttpError(400, 'Usa un CID, ipfs://CID[/ruta] o una URL https.');
}
const overridesStore = jsonStore('media-overrides', process.env.MEDIA_OVERRIDES_FILE || path.join(__dirname, 'data', 'media-overrides.json'));
setInterval(() => { for (const [k, v] of pendingAdmin) if (Date.now() - v.ts > 15 * 60 * 1000) pendingAdmin.delete(k); }, 5 * 60 * 1000).unref();
function applyAdminAction(a) {
    const all = overridesStore.data;
    if (a.clear) delete all[a.nftokenId];
    else {
        const e = all[a.nftokenId] || {};
        if (a.image !== null) { if (a.image) e.image = a.image; else delete e.image; }
        if (a.video !== null) { if (a.video) e.video = a.video; else delete e.video; }
        if (!e.image && !e.video) delete all[a.nftokenId]; else { e.ts = Date.now(); all[a.nftokenId] = e; }
    }
    overridesStore.save();
}
app.get('/api/media-overrides', (req, res) => res.json({ success: true, overrides: overridesStore.data }));
app.post('/api/admin/media-override', rateLimit(20), wrap(async (req, res) => {
    const { account, nftokenId, clear } = req.body;
    if (!isAddr(account) || !isAdminAccount(account)) throw new HttpError(403, 'Esta cuenta no es administradora.');
    if (!HEX64.test(nftokenId || '')) throw new HttpError(400, 'NFTokenID inválido.');
    const image = normalizeMedia(req.body.image), video = normalizeMedia(req.body.video);
    if (!clear && image === null && video === null) throw new HttpError(400, 'Indica una dirección para la imagen o el video.');
    // SignIn restringido a la cuenta admin: la firma demuestra que quien pide el cambio controla esa cuenta
    const created = await createPayload({ TransactionType: 'SignIn' }, 'Aeterna Ledger: update NFT media', { signer: account });
    pendingAdmin.set(created.uuid, { account, nftokenId: nftokenId.toUpperCase(), image, video, clear: !!clear, ts: Date.now() });
    res.json({ success: true, ...created });
}));

/* ---------- Transferencias pendientes (ofertas privadas de 0 XRP con Destination) ----------
   Una transferencia en XRPL no es un "envío": el destinatario debe aceptar la oferta. Aquí se recuerdan las ofertas
   creadas desde la web para que el destinatario las vea y acepte dentro del sitio. Todo se verifica contra el ledger. */
const transfersStore = jsonStore('transfers', process.env.TRANSFERS_FILE || path.join(__dirname, 'data', 'transfers.json'));
app.post('/api/transfers/report', rateLimit(30), wrap(async (req, res) => {
    const { nftokenId } = req.body;
    if (!HEX64.test(nftokenId || '')) throw new HttpError(400, 'NFTokenID inválido.');
    const id = nftokenId.toUpperCase();
    let found = 0;
    await withClient(async client => {
        for (const o of await getSellOffers(client, id)) {
            if (!(o.flags & 1) || !o.destination || o.amount !== '0' || isExpired(o.expiration)) continue;
            if (Object.keys(transfersStore.data).length >= 5000 && !transfersStore.data[o.nft_offer_index]) continue;
            transfersStore.data[o.nft_offer_index] = { nftokenId: id, from: o.owner, to: o.destination, ts: Date.now() };
            found++;
        }
    });
    if (found) transfersStore.save();
    res.json({ success: true, found });
}));
app.get('/api/transfers/:address', wrap(async (req, res) => {
    if (!isAddr(req.params.address)) throw new HttpError(400, 'Dirección inválida.');
    const mine = Object.entries(transfersStore.data).filter(([, v]) => v.to === req.params.address).slice(0, 50);
    const out = []; let changed = false;
    if (mine.length) await withClient(async client => {
        for (const [offerIndex, v] of mine) {
            const node = await getOffer(client, offerIndex);
            if (node && (node.Flags & 1) && node.Destination === req.params.address && !isExpired(node.Expiration)) out.push({ nftokenId: v.nftokenId, offerIndex, from: node.Owner, ts: v.ts });
            else { delete transfersStore.data[offerIndex]; changed = true; }   // aceptada, cancelada o expirada
        }
    });
    if (changed) transfersStore.save();
    res.json({ success: true, transfers: out });
}));

app.get('/api/fee-info', (req, res) => {
    res.json({ success: true, bps: FEE_BPS, storeBps: FEE_STORE_BPS, joeyApplies: FEE_JOEY, treasury: TREASURY_ADDRESS || null, storeAddresses: STORE_ADDRESSES });
});
app.get('/api/wallet-info/:address', wrap(async (req, res) => {
    if (!isAddr(req.params.address)) throw new HttpError(400, 'Dirección inválida.');
    res.json({ success: true, isAdmin: isAdminAccount(req.params.address) });
}));

/* ---------- ALCHEMY: reunir NFTs concretos desbloquea un NFT secreto (NO se quema nada) ----------
   · Los ingredientes se comprueban en el ledger (solo lectura) y la firma de Xaman (SignIn) demuestra que la billetera es del usuario.
   · Cada NFT ingrediente puede usarse UNA vez por receta (queda marcado aunque se venda). Se bloquea de forma síncrona al reclamar.
   · El premio se crea en el momento del reclamo (los metadatos nunca salen del servidor antes) con NFTokenMint + oferta de 0 XRP
     dirigida solo al usuario (amendment NFTokenMintOffer): el usuario la acepta en su billetera / en "Transferencias recibidas".
   · Requiere almacenamiento permanente (Upstash Redis). Con archivos temporales de Render gratis no se permite activarlo. */
const PINATA_JWT = process.env.PINATA_JWT || '';
const PINATA_API_URL = (process.env.PINATA_API_URL || 'https://api.pinata.cloud').replace(/\/+$/, '');
const ALCHEMY_MAX_TAXON = 4294967295;
const ALCHEMY_POLL_MS = parseInt(process.env.ALCHEMY_POLL_MS || '5000', 10);
const alchemyStore = jsonStore('alchemy', process.env.ALCHEMY_FILE || path.join(__dirname, 'data', 'alchemy.json'));
const AL = () => {                    // acceso perezoso: los datos remotos (Redis) ya están cargados cuando llega una petición
    const d = alchemyStore.data;
    if (!d.cfg) d.cfg = { enabled: false };
    if (!d.recipes) d.recipes = {};
    if (!d.used) d.used = {};
    if (!d.claims) d.claims = {};
    return d;
};
const pendingClaim = new Map();       // uuid de SignIn -> { account, recipeId, ts }
const ownedCache = new Map();
setInterval(() => { const now = Date.now(); for (const [k, v] of pendingClaim) if (now - v.ts > 15 * 60 * 1000) pendingClaim.delete(k); ownedCache.clear(); }, 5 * 60 * 1000).unref();
const needAdmin = req => adminFromReq(req);

function claimFor(recipeId) { return Object.values(AL().claims).find(c => c.recipeId === recipeId && c.state !== 'failed') || null; }
function recipeState(r) {
    if (claimFor(r.id)) return 'claimed';
    if (!r.active) return 'inactive';
    const now = Date.now();
    if (r.start && now < r.start) return 'upcoming';
    if (r.end && now > r.end) return 'ended';
    return 'open';
}
function publicRecipe(r) {            // NUNCA incluye datos del premio hasta que se reclama (y entonces solo su NFTokenID)
    const c = claimFor(r.id);
    const o = { id: r.id, name: r.name, teaser: r.teaser || '', ingredients: r.ingredients, status: recipeState(r), start: r.start || null, end: r.end || null, createdAt: r.createdAt || 0 };
    if (c && c.state === 'minted') { o.winner = c.account; o.prizeNftId = c.nftokenId || null; o.prizeUri = c.metadataUri || null; o.claimedAt = c.mintedAt || c.ts || 0; }
    return o;
}
async function ownedNftIds(account, fresh) {
    const c = ownedCache.get(account);
    if (!fresh && c && Date.now() - c.t < 15000) return c.ids;
    const ids = new Set(), uris = new Map();
    ids.uris = uris;
    try {
        await withClient(async client => {
            let marker, pages = 0;
            do {
                const r = await client.request({ command: 'account_nfts', account, limit: 400, ledger_index: 'validated', ...(marker ? { marker } : {}) });
                for (const n of r.result.account_nfts || []) {
                    const k = String(n.NFTokenID).toUpperCase(); ids.add(k);
                    if (n.URI) uris.set(k, Buffer.from(String(n.URI), 'hex').toString('utf8').slice(0, 300));
                }
                marker = r.result.marker; pages++;
            } while (marker && pages < 50);
        });
    } catch (e) { if (rippledError(e) !== 'actNotFound') throw e; }
    ownedCache.set(account, { t: Date.now(), ids });
    return ids;
}
function buildPrizeMetadata(r) {
    const p = r.prize, m = { name: p.name };
    if (p.description) m.description = p.description;
    m.image = p.image;
    if (p.video) m.animation_url = p.video;
    if (p.category) m.category = p.category;
    if (p.collectionName) { m.collection = { name: p.collectionName }; if (p.collectionDescription) m.collection.description = p.collectionDescription; }
    if (p.attributes && p.attributes.length) m.attributes = p.attributes.map(a => ({ trait_type: a.trait_type, value: a.value }));
    return m;
}
async function pinPrizeMetadata(r) {
    if (!PINATA_JWT) throw new Error('PINATA_JWT no está configurado en Render.');
    const res = await fetch(PINATA_API_URL + '/pinning/pinJSONToIPFS', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + PINATA_JWT },
        body: JSON.stringify({ pinataContent: buildPrizeMetadata(r), pinataMetadata: { name: `alchemy-${r.id}.json` }, pinataOptions: { cidVersion: 1 } })
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.IpfsHash) throw new Error('Pinata: ' + ((j && (j.error && (j.error.details || j.error.reason || j.error) || j.message)) || ('HTTP ' + res.status)));
    return 'ipfs://' + j.IpfsHash;
}
async function mintPrize(r, uri, destination) {
    if (!MINTING_SECRET) throw new Error('MINTING_SECRET no configurada.');
    const wallet = xrpl.Wallet.fromSeed(MINTING_SECRET);
    if (MINTING_ADDRESS && wallet.classicAddress !== MINTING_ADDRESS) throw new Error('MINTING_SECRET no corresponde a MINTING_ADDRESS.');
    const p = r.prize;
    const tx = {
        TransactionType: 'NFTokenMint', Account: wallet.classicAddress, NFTokenTaxon: p.taxon, Flags: 8 | 2,      // transferible + solo XRP
        URI: Buffer.from(uri, 'utf8').toString('hex').toUpperCase(), Amount: '0', Destination: destination,        // oferta de 0 XRP solo para el usuario
        ...(p.royaltyPct > 0 ? { TransferFee: Math.round(p.royaltyPct * 1000) } : {})
    };
    return withClient(async client => {
        const prepared = await client.autofill(tx);
        const signed = wallet.sign(prepared);
        let result = null;
        try { result = (await client.submitAndWait(signed.tx_blob)).result; }
        catch (e) {                                                   // ¿llegó a validarse aunque falló la espera?
            for (let i = 0; i < 6 && !result; i++) {
                await sleepMs(ALCHEMY_POLL_MS);
                try { const x = await client.request({ command: 'tx', transaction: signed.hash }); if (x.result.validated) result = x.result; } catch (e2) { /* aún no */ }
            }
            if (!result) { const err = new Error('resultado desconocido: ' + (e && e.message)); err.ambiguous = true; err.txHash = signed.hash; throw err; }
        }
        const meta = result.meta || {};
        if (meta.TransactionResult !== 'tesSUCCESS') throw new Error('XRPL: ' + meta.TransactionResult);
        let nftokenId = meta.nftoken_id || null, offerIndex = meta.offer_id || null;
        for (const n of meta.AffectedNodes || []) {
            const c = n.CreatedNode;
            if (c && c.LedgerEntryType === 'NFTokenOffer') { offerIndex = offerIndex || c.LedgerIndex; nftokenId = nftokenId || (c.NewFields && c.NewFields.NFTokenID) || null; }
        }
        return { txHash: result.hash || signed.hash, nftokenId: nftokenId && String(nftokenId).toUpperCase(), offerIndex: offerIndex && String(offerIndex).toUpperCase(), issuer: wallet.classicAddress };
    });
}
// Bloqueo SÍNCRONO (nada de await antes de marcar): dos reclamos simultáneos no pueden quedarse con los mismos ingredientes
function startAlchemyClaim(account, recipeId) {
    const d = AL();
    if (!d.cfg.enabled) throw new HttpError(409, 'Alchemy no está disponible ahora.');
    const r = d.recipes[recipeId];
    if (!r) throw new HttpError(404, 'Receta no encontrada.');
    const st = recipeState(r);
    if (st !== 'open') throw new HttpError(409, st === 'claimed' ? 'Esta receta ya fue reclamada.' : st === 'upcoming' ? 'Esta receta aún no está abierta.' : 'Esta receta no está disponible.');
    if (r.ingredients.some(n => d.used[r.id + ':' + n])) throw new HttpError(409, 'Algún ingrediente ya se usó en esta receta.');
    const id = crypto.randomBytes(12).toString('hex');
    d.claims[id] = { id, recipeId, account, state: 'processing', ts: Date.now() };
    r.ingredients.forEach(n => { d.used[r.id + ':' + n] = id; });
    alchemyStore.save();
    processAlchemyClaim(id).catch(e => console.error('[alchemy] error inesperado', e));
    return id;
}
async function processAlchemyClaim(claimId) {
    const d = AL(), c = d.claims[claimId], r = d.recipes[c.recipeId];
    const release = (pub, msg) => {
        c.state = 'failed'; c.publicError = pub; c.error = String(msg).slice(0, 400);
        r.ingredients.forEach(n => { if (d.used[r.id + ':' + n] === claimId) delete d.used[r.id + ':' + n]; });
        alchemyStore.save();
    };
    try {
        const owned = await ownedNftIds(c.account, true);
        if (r.ingredients.some(n => !owned.has(n))) return release('missing', 'faltan ingredientes en la billetera');
        let uri = r.prize.metadataUri;
        if (!uri) { try { uri = await pinPrizeMetadata(r); } catch (e) { return release('delivery', e.message); } }
        let out;
        try { out = await mintPrize(r, uri, c.account); }
        catch (e) {
            if (e && e.ambiguous) { c.state = 'unknown'; c.publicError = 'unknown'; c.error = e.message; c.txHash = e.txHash; c.metadataUri = uri; alchemyStore.save(); return; }
            return release('delivery', e.message);
        }
        Object.assign(c, { state: 'minted', nftokenId: out.nftokenId, offerIndex: out.offerIndex, txHash: out.txHash, from: out.issuer, metadataUri: uri, mintedAt: Date.now() });
        if (out.offerIndex && HEX64.test(out.offerIndex) && out.nftokenId) {      // aparece en "Transferencias recibidas" del usuario
            transfersStore.data[out.offerIndex] = { nftokenId: out.nftokenId, from: out.issuer, to: c.account, ts: Date.now() };
            transfersStore.save();
        }
        alchemyStore.save();
    } catch (e) { release('delivery', e && e.message || e); }
}
function parseRecipe(body) {
    const str = (v, max, req, label) => {
        const s = typeof v === 'string' ? v.trim() : '';
        if (req && !s) throw new HttpError(400, `Falta ${label}.`);
        if (s.length > max) throw new HttpError(400, `${label} es demasiado largo (máx. ${max}).`);
        return s;
    };
    const name = str(body.name, 80, true, 'el nombre de la receta');
    const teaser = str(body.teaser, 200, false, 'la pista');
    const ing = [...new Set((Array.isArray(body.ingredients) ? body.ingredients : []).map(x => String(x).trim().toUpperCase()).filter(Boolean))];
    if (ing.some(x => !HEX64.test(x))) throw new HttpError(400, 'Hay NFTokenID inválidos (deben tener 64 caracteres hexadecimales).');
    if (ing.length < 2 || ing.length > 5) throw new HttpError(400, 'Una receta necesita de 2 a 5 NFTs distintos.');
    const p = body.prize && typeof body.prize === 'object' ? body.prize : {};
    const attributes = (Array.isArray(p.attributes) ? p.attributes : []).map(a => ({ trait_type: str(a && a.trait_type, 40, false, 'el rasgo'), value: str(String(a && a.value != null ? a.value : ''), 80, false, 'el valor') })).filter(a => a.trait_type && a.value).slice(0, 12);
    const taxon = p.taxon === undefined || p.taxon === null || p.taxon === '' ? 100 : Number(p.taxon);
    if (!Number.isInteger(taxon) || taxon < 0 || taxon > ALCHEMY_MAX_TAXON) throw new HttpError(400, 'Taxon inválido (entero entre 0 y 4294967295).');
    const royaltyPct = p.royaltyPct === undefined || p.royaltyPct === null || p.royaltyPct === '' ? 5 : Number(p.royaltyPct);
    if (!Number.isFinite(royaltyPct) || royaltyPct < 0 || royaltyPct > 50) throw new HttpError(400, 'La regalía debe estar entre 0 % y 50 %.');
    const prize = {
        name: str(p.name, 120, true, 'el nombre del premio'), description: str(p.description, 1000, false, 'la descripción del premio'),
        image: normalizeMedia(p.image) || '', video: normalizeMedia(p.video) || '', metadataUri: normalizeMedia(p.metadataUri) || '',
        category: CATEGORIES.includes(p.category) ? p.category : '', collectionName: str(p.collectionName, 80, false, 'el nombre de la colección'),
        collectionDescription: str(p.collectionDescription, 500, false, 'la descripción de la colección'), attributes, taxon, royaltyPct: Math.round(royaltyPct * 1000) / 1000
    };
    if (!prize.image && !prize.metadataUri) throw new HttpError(400, 'Falta la imagen del premio (CID o ipfs://…) o una URI de metadatos ya subida.');
    const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
    const start = num(body.start), end = num(body.end);
    if ((start !== null && !Number.isFinite(start)) || (end !== null && !Number.isFinite(end))) throw new HttpError(400, 'Fechas inválidas.');
    if (start && end && end <= start) throw new HttpError(400, 'La fecha de fin debe ser posterior a la de inicio.');
    return { name, teaser, ingredients: ing, prize, start, end, active: !!body.active };
}
const adminRecipe = r => ({ ...r, status: recipeState(r), claim: claimFor(r.id) });

// --- Público (solo lectura)
app.get('/api/alchemy/config', rateLimit(120), wrap(async (req, res) => {
    const d = AL();
    if (!d.cfg.enabled) return res.json({ success: true, enabled: false, recipes: [] });
    res.json({ success: true, enabled: true, now: Date.now(), recipes: Object.values(d.recipes).filter(r => r.active || claimFor(r.id)).sort((a, b) => b.createdAt - a.createdAt).map(publicRecipe) });
}));
app.get('/api/alchemy/progress/:address', rateLimit(120), wrap(async (req, res) => {
    if (!isAddr(req.params.address)) throw new HttpError(400, 'Dirección inválida.');
    const d = AL();
    if (!d.cfg.enabled) return res.json({ success: true, enabled: false, progress: {} });
    const owned = await ownedNftIds(req.params.address, req.query.fresh === '1');
    const progress = {}, uris = {};
    for (const r of Object.values(d.recipes)) {
        if (!(r.active || claimFor(r.id))) continue;
        const have = r.ingredients.filter(n => owned.has(n)), missing = r.ingredients.filter(n => !owned.has(n)), used = r.ingredients.filter(n => d.used[r.id + ':' + n]);
        progress[r.id] = { have, missing, used, canClaim: recipeState(r) === 'open' && !missing.length && !used.length };
        for (const n of have) { const u = owned.uris && owned.uris.get(n); if (u) uris[n] = u; }
    }
    res.json({ success: true, enabled: true, progress, uris });
}));
app.post('/api/alchemy/claim', rateLimit(120), wrap(async (req, res) => {
    const { account, recipeId } = req.body;
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    const d = AL();
    if (!d.cfg.enabled) throw new HttpError(409, 'Alchemy no está disponible ahora.');
    const r = typeof recipeId === 'string' ? d.recipes[recipeId] : null;
    if (!r) throw new HttpError(404, 'Receta no encontrada.');
    const st = recipeState(r);
    if (st !== 'open') throw new HttpError(409, st === 'claimed' ? 'Esta receta ya fue reclamada.' : 'Esta receta no está disponible ahora.');
    if (r.ingredients.some(n => d.used[r.id + ':' + n])) throw new HttpError(409, 'Algún ingrediente ya se usó en esta receta.');
    const owned = await ownedNftIds(account, true);
    if (r.ingredients.some(n => !owned.has(n))) throw new HttpError(409, 'Aún no tienes todos los ingredientes en esta billetera.');
    if (req.body.wallet === 'joey') {                    // Joey: firma de prueba en lugar de SignIn
        await verifyWalletProof(account, 'alchemy-claim:' + r.id, req.body.proof);
        return res.json({ success: true, wallet: 'joey', claimId: startAlchemyClaim(account, r.id) });
    }
    const created = await createPayload({ TransactionType: 'SignIn' }, 'Aeterna Ledger: Alchemy claim', { signer: account });
    pendingClaim.set(created.uuid, { account, recipeId: r.id, ts: Date.now() });
    res.json({ success: true, ...created });
}));
app.get('/api/alchemy/claim/:id', rateLimit(120), wrap(async (req, res) => {
    const c = /^[0-9a-f]{24}$/.test(req.params.id) ? AL().claims[req.params.id] : null;
    if (!c) throw new HttpError(404, 'Reclamo no encontrado.');
    res.json({ success: true, claim: { state: c.state, error: c.publicError || null, nftokenId: c.nftokenId || null, offerIndex: c.offerIndex || null, from: c.from || null, txHash: c.txHash || null } });
}));

// --- Administración (sesión de administrador firmada con Xaman)
app.get('/api/admin/alchemy', rateLimit(120), wrap(async (req, res) => {
    needAdmin(req);
    const d = AL();
    res.json({ success: true, enabled: !!d.cfg.enabled, storage: USE_REDIS ? 'redis' : 'file', pinata: !!PINATA_JWT, minter: MINTING_ADDRESS || null, canMint: !!MINTING_SECRET,
        recipes: Object.values(d.recipes).sort((a, b) => a.createdAt - b.createdAt).map(adminRecipe),
        claims: Object.values(d.claims).sort((a, b) => b.ts - a.ts).slice(0, 100) });
}));
app.post('/api/admin/alchemy/toggle', rateLimit(120), wrap(async (req, res) => {
    needAdmin(req);
    const on = !!req.body.enabled;
    if (on && !USE_REDIS && !process.env.ALCHEMY_ALLOW_FILE_STORAGE) throw new HttpError(409, 'Configura Upstash Redis en Render antes de activar Alchemy: con archivos temporales los reclamos podrían perderse tras un reinicio.');
    if (on && !MINTING_SECRET) throw new HttpError(409, 'Falta MINTING_SECRET en Render: sin ella no se pueden crear los premios.');
    AL().cfg.enabled = on; alchemyStore.save();
    res.json({ success: true, enabled: on });
}));
app.post('/api/admin/alchemy/recipe', rateLimit(120), wrap(async (req, res) => {
    needAdmin(req);
    const d = AL(), fields = parseRecipe(req.body);
    let r = typeof req.body.id === 'string' ? d.recipes[req.body.id] : null;
    if (req.body.id && !r) throw new HttpError(404, 'Receta no encontrada.');
    if (r && claimFor(r.id)) throw new HttpError(409, 'Esta receta ya tiene un reclamo: no se puede editar.');
    if (Object.keys(d.recipes).length >= 200 && !r) throw new HttpError(503, 'Demasiadas recetas.');
    if (!r) { r = { id: crypto.randomBytes(6).toString('hex'), createdAt: Date.now() }; d.recipes[r.id] = r; }
    Object.assign(r, fields, { updatedAt: Date.now() });
    alchemyStore.save();
    res.json({ success: true, recipe: adminRecipe(r) });
}));
app.post('/api/admin/alchemy/recipe/:id/delete', rateLimit(120), wrap(async (req, res) => {
    needAdmin(req);
    const d = AL(), r = d.recipes[req.params.id];
    if (!r) throw new HttpError(404, 'Receta no encontrada.');
    const busy = Object.values(d.claims).find(c => c.recipeId === r.id && (c.state === 'processing' || c.state === 'unknown'));
    if (busy) throw new HttpError(409, 'Hay un reclamo en curso o sin resolver en esta receta: libéralo primero en la tabla de reclamos.');
    for (const c of Object.values(d.claims)) if (c.recipeId === r.id) c.recipeName = r.name;      // el historial de reclamos conserva el nombre
    delete d.recipes[r.id];
    for (const k of Object.keys(d.used)) if (k.startsWith(r.id + ':')) delete d.used[k];
    alchemyStore.save();
    res.json({ success: true });
}));
// Prueba en seco: no crea nada ni bloquea ingredientes
app.post('/api/admin/alchemy/test', rateLimit(120), wrap(async (req, res) => {
    const admin = needAdmin(req), d = AL(), r = d.recipes[req.body.recipeId];
    if (!r) throw new HttpError(404, 'Receta no encontrada.');
    const account = isAddr(req.body.account) ? req.body.account : admin;
    const owned = await ownedNftIds(account, true);
    res.json({ success: true, account, status: recipeState(r), have: r.ingredients.filter(n => owned.has(n)), missing: r.ingredients.filter(n => !owned.has(n)),
        used: r.ingredients.filter(n => d.used[r.id + ':' + n]), metadata: buildPrizeMetadata(r), metadataUri: r.prize.metadataUri || null, pinata: !!PINATA_JWT });
}));
// Liberar un reclamo atascado ("processing"/"unknown"): el administrador comprueba antes en el explorador si el NFT llegó a crearse
app.post('/api/admin/alchemy/claim/:id/release', rateLimit(120), wrap(async (req, res) => {
    needAdmin(req);
    const d = AL(), c = d.claims[req.params.id];
    if (!c) throw new HttpError(404, 'Reclamo no encontrado.');
    if (c.state !== 'unknown' && c.state !== 'processing') throw new HttpError(409, 'Solo se pueden liberar reclamos en estado "unknown" o "processing".');
    const r = d.recipes[c.recipeId];
    c.state = 'failed'; c.publicError = 'delivery'; c.error = (c.error || '') + ' | liberado por el administrador';
    if (r) r.ingredients.forEach(n => { if (d.used[r.id + ':' + n] === c.id) delete d.used[r.id + ':' + n]; });
    alchemyStore.save();
    res.json({ success: true });
}));

/* ---------- COLECCIONES: perfil público (banner, logo, descripción y redes) ----------
   Una colección agrupa uno o varios "taxon" de UN emisor (así "vampiro" no se parte en dos aunque cada NFT se creara con otro número).
   Solo el emisor puede crearla o editarla: lo demuestra con una firma gratuita de Xaman (SignIn). Los NFTs de la colección se leen del ledger. */
const collStore = jsonStore('collections', process.env.COLLECTIONS_FILE || path.join(__dirname, 'data', 'collections.json'));
const CL = () => { const d = collStore.data; if (!d.items) d.items = {}; return d; };
const pendingColl = new Map();            // uuid de SignIn -> acción de colección pendiente de firma
const issuerNftCache = new Map();         // emisor -> { t, list, truncated }
setInterval(() => { const now = Date.now(); for (const [k, v] of pendingColl) if (now - v.ts > 15 * 60 * 1000) pendingColl.delete(k); for (const [k, v] of issuerNftCache) if (now - v.t > 5 * 60 * 1000) issuerNftCache.delete(k); }, 5 * 60 * 1000).unref();
const SOCIAL_HOSTS = { x: /^(?:www\.)?(?:x|twitter)\.com$/i, discord: /^(?:www\.)?(?:discord\.gg|discord\.com)$/i, telegram: /^(?:t\.me|telegram\.me|telegram\.org)$/i, instagram: /^(?:www\.)?instagram\.com$/i };
function cleanUrl(v, kind) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s) return '';
    if (s.length > 200) throw new HttpError(400, `El enlace de ${kind} es demasiado largo.`);
    let u; try { u = new URL(s); } catch (e) { throw new HttpError(400, `El enlace de ${kind} no es válido.`); }
    if (u.protocol !== 'https:' || u.username || u.password) throw new HttpError(400, `El enlace de ${kind} debe empezar por https://`);
    if (SOCIAL_HOSTS[kind] && !SOCIAL_HOSTS[kind].test(u.hostname)) throw new HttpError(400, `El enlace de ${kind} no pertenece a ese sitio.`);
    return u.toString();
}
const slugify = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'coleccion';
/* Marco de color opcional (de pago): se paga una vez al crear la colección (Payment a la tesorería, verificado en el ledger) y luego se edita gratis */
const FRAME_PRICE_XRP = (() => { const n = Number(process.env.COLLECTION_FRAME_XRP); return Number.isFinite(n) && n > 0 && n <= 1000 ? n : 2; })();
const FRAME_DROPS = String(Math.round(FRAME_PRICE_XRP * 1e6));
const FRAME_ENABLED = isAddr(TREASURY_ADDRESS);
const FRAME_STYLES = ['ring', 'linear', 'solid'];
function parseFrame(f) {
    if (f == null || f === false || f === '') return null;
    if (typeof f !== 'object') throw new HttpError(400, 'Marco inválido.');
    const colors = Array.isArray(f.colors) ? f.colors.map(c => String(c).trim().toLowerCase()) : [];
    if (!colors.length || colors.length > 5 || colors.some(c => !/^#[0-9a-f]{6}$/.test(c))) throw new HttpError(400, 'El marco necesita de 1 a 5 colores válidos (#RRGGBB).');
    const style = FRAME_STYLES.includes(f.style) ? f.style : 'ring';
    return { colors, style, glow: !!f.glow };
}
const framePaymentTx = account => ({ TransactionType: 'Payment', Account: account, Destination: TREASURY_ADDRESS, Amount: FRAME_DROPS,
    Memos: [{ Memo: { MemoType: Buffer.from('aeterna/collection-frame', 'utf8').toString('hex').toUpperCase(), MemoData: Buffer.from('frame', 'utf8').toString('hex').toUpperCase() } }] });
const framePayInflight = new Set();
const FRAME_MEMO_TYPE = Buffer.from('aeterna/collection-frame', 'utf8').toString('hex').toUpperCase();
const FRAME_CREDIT_DAYS = 7;                          // un pago del marco no usado sigue valiendo 7 días (se aplica solo al volver a guardar)
/* xrpl.js 4 usa la API v2 de rippled: la transacción llega dentro de tx_json, el monto de un Payment como DeliverMax
   y la fecha como close_time_iso. Esta función devuelve siempre la misma forma plana (también para respuestas v1). */
function txView(r) {
    if (!r || typeof r !== 'object') return null;
    const base = r.tx_json || r.tx || r;
    const tx = { ...base };
    if (tx.Amount === undefined && tx.DeliverMax !== undefined) tx.Amount = tx.DeliverMax;
    tx.hash = String(r.hash || base.hash || '').toUpperCase() || null;
    tx.meta = r.meta !== undefined ? r.meta : base.meta;
    tx.validated = r.validated !== undefined ? r.validated : base.validated;
    let date = base.date !== undefined ? base.date : r.date;
    if (date === undefined && r.close_time_iso) date = Math.floor(Date.parse(r.close_time_iso) / 1000) - RIPPLE_EPOCH;
    tx.date = date;
    return tx;
}
const hasFrameMemo = tx => (tx.Memos || []).some(m => m && m.Memo && String(m.Memo.MemoType || '').toUpperCase() === FRAME_MEMO_TYPE);
function isFramePayment(tx, account) {
    return !!tx && tx.TransactionType === 'Payment' && tx.Account === account && tx.Destination === TREASURY_ADDRESS && typeof tx.Amount === 'string'
        && BigInt(tx.Amount) >= BigInt(FRAME_DROPS) && tx.meta && typeof tx.meta === 'object' && tx.meta.TransactionResult === 'tesSUCCESS'
        && hasFrameMemo(tx) && Number.isFinite(Number(tx.date)) && (Date.now() / 1000 - (Number(tx.date) + RIPPLE_EPOCH)) < FRAME_CREDIT_DAYS * 86400;
}
// Pago del marco ya hecho por esta cuenta y aún no aplicado a ninguna colección (p. ej. si la verificación falló)
async function findFrameCredit(account) {
    if (!FRAME_ENABLED || !isAddr(TREASURY_ADDRESS)) return null;
    const d = CL(); d.paid = d.paid || {};
    try {
        const r = await withClient(async client => (await client.request({ command: 'account_tx', account, limit: 200, forward: false })).result);
        for (const e of r.transactions || []) {
            const tx = txView(e);
            if (tx && tx.hash && !d.paid[tx.hash] && !framePayInflight.has(tx.hash) && e.validated !== false && isFramePayment(tx, account)) return tx.hash;
        }
    } catch (e) { console.warn('[frame] búsqueda de pago previo:', e.message); }
    return null;
}
async function verifyFramePayment(account, hash) {
    const bad = m => new HttpError(402, m || 'No se pudo verificar el pago del marco en el ledger.');
    if (!FRAME_ENABLED) throw new HttpError(503, 'El marco de color no está disponible ahora.');
    if (typeof hash !== 'string' || !HEX64.test(hash)) throw bad('Falta el hash del pago.');
    hash = hash.toUpperCase();
    const d = CL(); d.paid = d.paid || {};
    if (d.paid[hash] || framePayInflight.has(hash)) throw bad('Este pago ya se usó.');
    framePayInflight.add(hash);
    try {
        for (let i = 0; i < 10; i++) {
            let r = null;
            try { r = txView(await withClient(async client => (await client.request({ command: 'tx', transaction: hash })).result)); }
            catch (e) { if (rippledError(e) !== 'txnNotFound') { console.warn('[frame] consulta tx:', e.message); throw bad('No se pudo consultar el ledger. Vuelve a guardar en unos segundos: el pago no se pierde.'); } }
            if (r && r.validated) {
                if (!isFramePayment(r, account)) { console.warn('[frame] pago no válido:', hash, r.TransactionType, r.Account, r.Destination, r.Amount); throw bad(); }
                return hash;
            }
            await new Promise(ok => setTimeout(ok, 2000));
        }
        throw bad('El pago aún no aparece validado. Si ya pagaste, vuelve a guardar en unos segundos.');
    } finally { framePayInflight.delete(hash); }
}
function parseCollection(body) {
    const str = (v, max, req, label) => {
        const s = typeof v === 'string' ? v.trim() : '';
        if (req && !s) throw new HttpError(400, `Falta ${label}.`);
        if (s.length > max) throw new HttpError(400, `${label} es demasiado largo (máx. ${max}).`);
        return s;
    };
    const taxons = [...new Set((Array.isArray(body.taxons) ? body.taxons : []).map(Number))];
    if (!taxons.length || taxons.length > 50 || taxons.some(n => !Number.isInteger(n) || n < 0 || n > 4294967295)) throw new HttpError(400, 'Elige de 1 a 50 números de colección (taxon) válidos.');
    const img = (v, label) => { const x = normalizeMedia(v) || ''; if (x && !/^ipfs:\/\//i.test(x)) throw new HttpError(400, `${label} debe ser un CID o una dirección ipfs://…`); return x; };
    return { name: str(body.name, 60, true, 'el nombre de la colección'), description: str(body.description, 600, false, 'la descripción'), taxons: taxons.sort((a, b) => a - b),
        logo: img(body.logo, 'El logo'), banner: img(body.banner, 'El banner'),
        frame: parseFrame(body.frame),
        links: { website: cleanUrl(body.website, 'web'), x: cleanUrl(body.x, 'x'), discord: cleanUrl(body.discord, 'discord'), telegram: cleanUrl(body.telegram, 'telegram'), instagram: cleanUrl(body.instagram, 'instagram') } };
}
function checkTaxonConflicts(d, issuer, selfId, taxons) {          // un taxon solo puede pertenecer a una colección del mismo emisor
    for (const c of Object.values(d.items)) {
        if (c.issuer !== issuer || c.id === selfId) continue;
        const dup = c.taxons.find(x => taxons.includes(x));
        if (dup !== undefined) throw new HttpError(409, `El número de colección ${dup} ya pertenece a "${c.name}".`);
    }
}
const publicColl = c => ({ id: c.id, issuer: c.issuer, name: c.name, description: c.description || '', taxons: c.taxons, logo: c.logo || '', banner: c.banner || '', links: c.links || {}, hidden: !!c.hidden, frame: c.frame && c.frame.paid ? { colors: c.frame.colors, style: c.frame.style, glow: !!c.frame.glow } : null, verified: !!c.verified, createdAt: c.createdAt || 0 });
function applyCollectionAction(p) {
    const d = CL();
    if (p.kind === 'delete') {
        const c = d.items[p.id];
        if (!c || c.issuer !== p.account) throw new HttpError(403, 'No eres el propietario de esta colección.');
        delete d.items[p.id]; collStore.save(); return { id: p.id, deleted: true };
    }
    if (p.kind === 'hide') {
        const h = d.items[p.id];
        if (!h || h.issuer !== p.account) throw new HttpError(403, 'No eres el propietario de esta colección.');
        h.hidden = !!(p.fields && p.fields.hidden); collStore.save(); return { id: h.id, hidden: h.hidden };
    }
    let c = p.id ? d.items[p.id] : null;
    if (p.id && (!c || c.issuer !== p.account)) throw new HttpError(403, 'No eres el propietario de esta colección.');
    checkTaxonConflicts(d, p.account, c ? c.id : null, p.fields.taxons);
    if (!c) {
        const base = slugify(p.fields.name); let id = base;
        if (d.items[id]) id = base + '-' + p.account.slice(-4).toLowerCase();
        for (let n = 2; d.items[id]; n++) id = base + '-' + n;
        c = { id, issuer: p.account, createdAt: Date.now(), verified: false }; d.items[id] = c;
    }
    const { frame, ...rest } = p.fields;
    Object.assign(c, rest, { updatedAt: Date.now() });
    if (frame) {
        if (p.paidTx) { c.frame = { ...frame, paid: true, paidTx: p.paidTx, paidAt: Date.now() }; d.paid = d.paid || {}; d.paid[p.paidTx] = Date.now(); }
        else if (c.frame && c.frame.paid) c.frame = { ...c.frame, ...frame, paid: true };
    }
    collStore.save(); return { id: c.id };
}
app.get('/api/collections', rateLimit(120), wrap(async (req, res) => {
    res.json({ success: true, frame: { enabled: FRAME_ENABLED, priceXrp: FRAME_PRICE_XRP }, collections: Object.values(CL().items).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 500).map(publicColl) });
}));
app.get('/api/collections/:id', rateLimit(120), wrap(async (req, res) => {
    const c = /^[a-z0-9-]{1,60}$/.test(req.params.id) ? CL().items[req.params.id] : null;
    if (!c) throw new HttpError(404, 'Colección no encontrada.');
    res.json({ success: true, collection: publicColl(c) });
}));
async function collSignRequest(req, res, kind, id) {
    const { account } = req.body;
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    const d = CL(), existing = id ? d.items[id] : null;
    if (id && !existing) throw new HttpError(404, 'Colección no encontrada.');
    if (existing && existing.issuer !== account) throw new HttpError(403, 'Solo el emisor de la colección puede modificarla.');
    let fields = null;
    if (kind === 'hide') fields = { hidden: !!req.body.hidden };
    if (kind === 'save') {
        fields = parseCollection(req.body);
        checkTaxonConflicts(d, account, existing ? existing.id : null, fields.taxons);
        if (!existing && Object.values(d.items).filter(c => c.issuer === account).length >= 20) throw new HttpError(409, 'Un emisor puede tener hasta 20 colecciones.');
        if (!existing && Object.keys(d.items).length >= 2000) throw new HttpError(503, 'Registro de colecciones lleno.');
    }
    const wantPay = !!(fields && fields.frame && !(existing && existing.frame && existing.frame.paid));
    if (wantPay && !FRAME_ENABLED) throw new HttpError(503, 'El marco de color no está disponible ahora.');
    if (req.body.wallet === 'joey') {
        let paidTx = null;
        if (wantPay) {                                   // el propio pago firmado por la cuenta prueba la propiedad
            const purpose = `coll-${kind}:${existing ? existing.id : 'new'}`;
            if (req.body.payTx) paidTx = await verifyFramePayment(account, req.body.payTx);
            else {
                const credit = await findFrameCredit(account);
                if (!credit) return res.json({ success: true, wallet: 'joey', needPayment: true, priceXrp: FRAME_PRICE_XRP, txjson: framePaymentTx(account) });
                if (!req.body.proof) return res.json({ success: true, wallet: 'joey', needProof: true, credit: true, purpose });
                await verifyWalletProof(account, purpose, req.body.proof);       // el pago previo solo lo usa quien controla la cuenta
                paidTx = await verifyFramePayment(account, credit);
            }
        } else await verifyWalletProof(account, `coll-${kind}:${existing ? existing.id : 'new'}`, req.body.proof);
        const r = applyCollectionAction({ kind, account, id: existing ? existing.id : null, fields, paidTx });
        return res.json({ success: true, wallet: 'joey', collectionId: r.id, collectionDeleted: !!r.deleted });
    }
    const creditTx = wantPay ? await findFrameCredit(account) : null;
    const created = wantPay && !creditTx
        ? await createPayload({ TransactionType: 'Payment', Destination: TREASURY_ADDRESS, Amount: FRAME_DROPS, Memos: framePaymentTx(account).Memos }, 'Aeterna Ledger: collection frame', { signer: account })
        : await createPayload({ TransactionType: 'SignIn' }, 'Aeterna Ledger: collection profile', { signer: account });
    pendingColl.set(created.uuid, { kind, account, id: existing ? existing.id : null, fields, ts: Date.now(), pay: wantPay && !creditTx, creditTx });
    res.json({ success: true, ...created, ...(creditTx ? { credit: true } : {}) });
}
app.post('/api/collections/save', rateLimit(60), wrap(async (req, res) => collSignRequest(req, res, 'save', typeof req.body.id === 'string' && req.body.id ? req.body.id : null)));
app.post('/api/collections/:id/hide', rateLimit(60), wrap(async (req, res) => collSignRequest(req, res, 'hide', req.params.id)));
app.post('/api/collections/:id/delete', rateLimit(60), wrap(async (req, res) => collSignRequest(req, res, 'delete', req.params.id)));
app.post('/api/admin/collections/:id/verify', rateLimit(60), wrap(async (req, res) => {
    adminFromReq(req);
    const c = CL().items[req.params.id];
    if (!c) throw new HttpError(404, 'Colección no encontrada.');
    c.verified = !!req.body.verified; collStore.save();
    res.json({ success: true, verified: c.verified });
}));
// NFTs de un emisor (todos, estén o no a la venta): así los elementos de una colección nunca "desaparecen"
const decodeNftUri = u => { if (!u) return ''; const s = String(u); return /^([0-9A-Fa-f]{2})+$/.test(s) ? Buffer.from(s, 'hex').toString('utf8').slice(0, 300) : s.slice(0, 300); };
async function issuerNfts(issuer) {
    const c = issuerNftCache.get(issuer);
    if (c && Date.now() - c.t < 90000) return c;
    const list = []; let truncated = false;
    try {
        await withClient(async client => {
            let marker, pages = 0;
            do {
                const r = await client.request({ command: 'nfts_by_issuer', issuer, limit: 400, ledger_index: 'validated', ...(marker ? { marker } : {}) });
                for (const n of r.result.nfts || []) { if (n.is_burned) continue; list.push({ id: String(n.nft_id).toUpperCase(), taxon: n.nft_taxon, serial: n.nft_serial, owner: n.owner, uri: decodeNftUri(n.uri) }); }
                marker = r.result.marker; pages++;
            } while (marker && pages < 8);
            if (marker) truncated = true;
        });
    } catch (e) { if (rippledError(e) !== 'actNotFound') throw e; }
    const out = { t: Date.now(), list, truncated };
    if (issuerNftCache.size < 300) issuerNftCache.set(issuer, out);
    return out;
}
app.get('/api/collection-items', rateLimit(120), wrap(async (req, res) => {
    const issuer = String(req.query.issuer || '');
    if (!isAddr(issuer)) throw new HttpError(400, 'Emisor inválido.');
    const taxons = String(req.query.taxons || '').split(',').filter(Boolean).map(Number);
    if (!taxons.length || taxons.length > 50 || taxons.some(n => !Number.isInteger(n) || n < 0 || n > 4294967295)) throw new HttpError(400, 'Taxons inválidos.');
    let r;
    try { r = await issuerNfts(issuer); } catch (e) { throw new HttpError(502, 'No se pudo leer la lista de NFTs del emisor.'); }
    const set = new Set(taxons);
    res.json({ success: true, items: r.list.filter(n => set.has(n.taxon)), truncated: r.truncated });
}));

/* ---------- Prueba de propiedad de la cuenta para Joey ----------
   Joey (WalletConnect) no ofrece SignIn. La web le pide firmar —SIN enviar— una transacción AccountSet inofensiva e inválida
   (Sequence 0, LastLedgerSequence 1: jamás puede validarse en el ledger) con un desafío de un solo uso en un Memo.
   El servidor comprueba la firma criptográfica: solo quien controla la clave de la cuenta puede producirla. */
const walletProofs = new Map();       // nonce -> { account, purpose, ts }
setInterval(() => { const now = Date.now(); for (const [k, v] of walletProofs) if (now - v.ts > 6 * 60 * 1000) walletProofs.delete(k); }, 60 * 1000).unref();
const hexU = s => Buffer.from(String(s), 'utf8').toString('hex').toUpperCase();
const proofTxJson = (account, nonce, purpose) => ({ TransactionType: 'AccountSet', Account: account, Fee: '12', Sequence: 0, LastLedgerSequence: 1,
    Memos: [{ Memo: { MemoType: hexU('aeterna/proof'), MemoData: hexU(nonce + '|' + purpose) } }] });
app.post('/api/wallet-proof', rateLimit(60), wrap(async (req, res) => {
    const { account, purpose } = req.body || {};
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    if (typeof purpose !== 'string' || !/^[\w:.-]{1,80}$/.test(purpose)) throw new HttpError(400, 'Propósito inválido.');
    if (walletProofs.size > 5000) throw new HttpError(503, 'Servidor ocupado, inténtalo de nuevo.');
    const nonce = crypto.randomBytes(16).toString('hex');
    walletProofs.set(nonce, { account, purpose, ts: Date.now() });
    res.json({ success: true, nonce, txjson: proofTxJson(account, nonce, purpose) });
}));
async function verifyWalletProof(account, purpose, proof) {
    const bad = () => new HttpError(401, 'La firma de Joey no es válida o caducó. Inténtalo de nuevo.');
    const nonce = proof && typeof proof.nonce === 'string' ? proof.nonce : '';
    const rec = walletProofs.get(nonce); walletProofs.delete(nonce);                     // un solo uso
    if (!rec || rec.account !== account || rec.purpose !== purpose || Date.now() - rec.ts > 5 * 60 * 1000) throw bad();
    let tj = null;
    try { if (proof && typeof proof.tx_blob === 'string' && /^[0-9A-F]+$/i.test(proof.tx_blob) && proof.tx_blob.length < 4000) tj = xrpl.decode(proof.tx_blob.toUpperCase()); } catch (e) { tj = null; }
    if (!tj) tj = proof && proof.tx_json && typeof proof.tx_json === 'object' ? { ...proof.tx_json } : null;
    if (!tj) throw bad();
    delete tj.hash;
    let signer = null;
    try {
        if (tj.TransactionType !== 'AccountSet' || tj.Account !== account || !tj.TxnSignature || !tj.SigningPubKey) throw 0;
        const want = hexU(nonce + '|' + purpose);
        if (!(tj.Memos || []).some(m => m && m.Memo && String(m.Memo.MemoData || '').toUpperCase() === want)) throw 0;
        if (!xrpl.verifySignature(tj)) throw 0;
        signer = xrpl.deriveAddress(tj.SigningPubKey);
    } catch (e) { throw bad(); }
    if (signer === account) return true;
    try {                                                                                 // clave regular (RegularKey) de la cuenta
        let rk = null;
        await withClient(async client => { const r = await client.request({ command: 'account_info', account, ledger_index: 'validated' }); rk = r.result.account_data.RegularKey || null; });
        if (rk && rk === signer) return true;
    } catch (e) { /* sin acceso al ledger: no se acepta */ }
    throw bad();
}

/* ---------- Salud ---------- */
app.get('/', (req, res) => res.json({ ok: true, service: 'aeterna-ledger-backend' }));
app.get('/health', (req, res) => res.json({ ok: true, storage: USE_REDIS ? 'redis' : 'file' }));

/* ---------- 1. Conectar billetera (SignIn) ---------- */
app.post('/api/connect-wallet', wrap(async (req, res) => {
    const created = await createPayload({ TransactionType: 'SignIn' }, 'Aeterna Ledger: sign in');
    pendingConnect.set(created.uuid, Date.now());
    res.json(created);
}));

/* ---------- 2. Balance XRP ---------- */
app.get('/api/balances/:address', wrap(async (req, res) => {
    if (!isAddr(req.params.address)) throw new HttpError(400, 'Dirección inválida.');
    try {
        const xrp = await withClient(async client => {
            const r = await client.request({ command: 'account_info', account: req.params.address, ledger_index: 'validated' });
            return xrpl.dropsToXrp(r.result.account_data.Balance);
        });
        res.json({ success: true, xrp });
    } catch (e) {
        if (rippledError(e) === 'actNotFound') return res.json({ success: true, xrp: 0 });
        throw e;
    }
}));

/* ---------- 3. Pago directo a tesorería (heredado) ---------- */
app.post('/api/buy-nft', wrap(async (req, res) => {
    const drops = readDrops(req.body);
    if (!isAddr(TREASURY_ADDRESS)) throw new HttpError(500, 'TREASURY_ADDRESS no configurada.');
    res.json(await createPayload({ TransactionType: 'Payment', Destination: TREASURY_ADDRESS, Amount: drops }, 'Aeterna Ledger: payment'));
}));

/* ---------- 4. Mint firmado por el usuario (NFTokenMint) ----------
   La web no aloja archivos: el usuario aporta la URI de sus metadatos (ipfs://CID o https). Todo se valida aquí. */
const MAX_TAXON = 4294967295;
/* Validación común de taxon / regalía / flags (mint simple y mint por lotes) */
function mintParams(body) {
    const taxon = Number(body.taxon === undefined || body.taxon === null || body.taxon === '' ? 0 : body.taxon);
    if (!Number.isInteger(taxon) || taxon < 0 || taxon > MAX_TAXON) throw new HttpError(400, 'Taxon inválido (entero entre 0 y 4294967295).');
    // Regalía en % (0–50, hasta 3 decimales) → TransferFee de XRPL (1 unidad = 0.001 %)
    const pct = Number(body.royaltyPct === undefined || body.royaltyPct === null || body.royaltyPct === '' ? 0 : body.royaltyPct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 50) throw new HttpError(400, 'La regalía debe estar entre 0 % y 50 %.');
    const transferFee = Math.round(pct * 1000);
    const f = body.flags && typeof body.flags === 'object' ? body.flags : {};
    let flags = 0;
    if (f.burnable) flags |= 1;       // tfBurnable
    if (f.onlyXrp) flags |= 2;        // tfOnlyXRP
    if (f.transferable) flags |= 8;   // tfTransferable
    if (f.mutable) flags |= 16;       // tfMutable
    if (transferFee > 0 && !(flags & 8)) throw new HttpError(400, 'Para cobrar regalía el NFT debe ser transferible.');
    return { taxon, flags, transferFee };
}
app.post('/api/mint-payload', rateLimit(30), wrap(async (req, res) => {
    const { account } = req.body;
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    const uri = normalizeMedia(req.body.uri);
    if (!uri) throw new HttpError(400, 'Falta la dirección de los metadatos (URI).');
    const uriBytes = Buffer.from(uri, 'utf8');
    if (uriBytes.length > 256) throw new HttpError(400, `La URI mide ${uriBytes.length} bytes; XRPL permite 256 como máximo.`);
    const { taxon, flags, transferFee } = mintParams(req.body);
    await respondTx(req, res, {
        TransactionType: 'NFTokenMint', Account: account, NFTokenTaxon: taxon, Flags: flags,
        URI: uriBytes.toString('hex').toUpperCase(), ...(transferFee ? { TransferFee: transferFee } : {})
    }, 'Aeterna Ledger: mint');
}));

/* ---------- 4b. Mint por LOTES (Batch / XLS-56): de 2 a 8 NFTs con UNA sola firma ----------
   BatchV1_1 está activo en mainnet desde el 9-oct-2026. Un Batch admite 2–8 transacciones internas.
   Se usa tfAllOrNothing: o se crean todos los NFTs del lote o ninguno. Para más de 8 NFTs la web encadena varios lotes. */
const MAX_BATCH_MINT = 8;
const BATCH_AMENDMENT_ID = crypto.createHash('sha512').update('BatchV1_1').digest('hex').slice(0, 64).toUpperCase();
const AMENDMENTS_INDEX = '7DB0788C020F02780A673DC74757F23823FA3014C1866E72CC4CD8B226CD6EF4';
const batchInfo = { t: 0, enabled: null };
async function batchEnabled() {
    if (batchInfo.enabled === null || Date.now() - batchInfo.t > 10 * 60 * 1000) {
        try {
            batchInfo.enabled = await withClient(async client => {
                const r = await client.request({ command: 'ledger_entry', index: AMENDMENTS_INDEX, ledger_index: 'validated' });
                return (r.result.node.Amendments || []).includes(BATCH_AMENDMENT_ID);
            });
            batchInfo.t = Date.now();
        } catch (e) { batchInfo.enabled = null; }   // desconocido: no se bloquea
    }
    return batchInfo.enabled;
}
app.get('/api/batch-info', rateLimit(30), wrap(async (req, res) => {
    res.json({ success: true, enabled: await batchEnabled(), min: 2, max: MAX_BATCH_MINT });
}));
async function buildMintBatch(client, account, uriHexList, taxon, flags, transferFee) {
    const acc = await client.request({ command: 'account_info', account, ledger_index: 'current' });
    const seq = acc.result.account_data.Sequence;
    const f = await client.request({ command: 'fee' });
    const unit = Math.max(Number(f.result.drops.base_fee), Number(f.result.drops.open_ledger_fee || 0));
    const INNER = 1073741824;                                  // tfInnerBatchTxn
    return {
        TransactionType: 'Batch', Account: account, Sequence: seq, Flags: 65536,   // tfAllOrNothing
        Fee: String(Math.ceil(unit * (2 + uriHexList.length) * 1.3)),              // 2×base + 1 por NFT (+30 % de margen)
        RawTransactions: uriHexList.map((uri, i) => ({ RawTransaction: {
            TransactionType: 'NFTokenMint', Account: account, NFTokenTaxon: taxon, Flags: (flags | INNER) >>> 0,
            URI: uri, Sequence: seq + 1 + i, Fee: '0', SigningPubKey: '',
            ...(transferFee ? { TransferFee: transferFee } : {})
        } }))
    };
}
app.post('/api/mint-batch-payload', rateLimit(20), wrap(async (req, res) => {
    const { account } = req.body;
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    const list = Array.isArray(req.body.uris) ? req.body.uris : [];
    if (list.length < 2 || list.length > MAX_BATCH_MINT) throw new HttpError(400, `Un lote admite de 2 a ${MAX_BATCH_MINT} NFTs por firma.`);
    const uriHex = list.map((u, i) => {
        const uri = normalizeMedia(u);
        if (!uri) throw new HttpError(400, `Falta la URI de metadatos en la posición ${i + 1}.`);
        const bytes = Buffer.from(uri, 'utf8');
        if (bytes.length > 256) throw new HttpError(400, `La URI ${i + 1} mide ${bytes.length} bytes; XRPL permite 256 como máximo.`);
        return bytes.toString('hex').toUpperCase();
    });
    const { taxon, flags, transferFee } = mintParams(req.body);
    if (req.body.wallet === 'joey' && !req.body.batch) {
        // Joey sin Batch (app móvil o extensión antigua): un NFTokenMint estándar por NFT, firmados con UNA aprobación (xrpl_signTransactionBulk)
        return res.json({ success: true, wallet: 'joey', bulk: true, count: uriHex.length,
            txjsons: uriHex.map(uri => ({ TransactionType: 'NFTokenMint', Account: account, NFTokenTaxon: taxon, Flags: flags, URI: uri, ...(transferFee ? { TransferFee: transferFee } : {}) })) });
    }
    if ((await batchEnabled()) === false) throw new HttpError(503, 'El mint por lotes (Batch) aún no está activo en la red XRP Ledger.');
    const batch = await withClient(client => buildMintBatch(client, account, uriHex, taxon, flags, transferFee));
    await respondTx(req, res, batch, `Aeterna Ledger: batch mint ${uriHex.length} NFTs`, { options: { signer: account }, extra: { count: uriHex.length } });
}));

/* ---------- 5. COMPRAR: aceptar una oferta de venta (NFTokenAcceptOffer) ---------- */
app.post('/api/buy-nft-offer', wrap(async (req, res) => {
    const { buyerAccount, nftokenId, ownerAccount } = req.body;
    if (!isAddr(buyerAccount)) throw new HttpError(400, 'Cuenta compradora inválida.');
    if (!HEX64.test(nftokenId || '')) throw new HttpError(400, 'NFTokenID inválido.');
    let offerIndex = req.body.offerIndex || req.body.sellOfferIndex;
    if (offerIndex && !HEX64.test(offerIndex)) throw new HttpError(400, 'Índice de oferta inválido.');
    const expectedDrops = (req.body.amountDrops !== undefined || req.body.priceXRP !== undefined) ? readDrops(req.body, { allowZero: true }) : null;

    const offer = await withClient(async client => {
        // Si el front no envía el índice, se busca la oferta de venta más barata del dueño en el ledger.
        if (!offerIndex) {
            const valid = (await getSellOffers(client, nftokenId))
                .filter(o => typeof o.amount === 'string' && !isExpired(o.expiration) && (!o.destination || o.destination === buyerAccount) && (!ownerAccount || o.owner === ownerAccount))
                .sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : 1));
            if (!valid.length) throw new HttpError(410, 'Este NFT no tiene una oferta de venta activa.');
            offerIndex = valid[0].nft_offer_index;
        }
        const node = await getOffer(client, offerIndex);
        if (!node) throw new HttpError(410, 'La oferta ya no existe en XRPL (vendida o cancelada).');
        return node;
    });
    if (offer.NFTokenID !== nftokenId.toUpperCase()) throw new HttpError(400, 'La oferta no corresponde a este NFT.');
    if (!(offer.Flags & 1)) throw new HttpError(400, 'La oferta indicada no es una oferta de venta.');
    if (typeof offer.Amount !== 'string') throw new HttpError(400, 'Solo se admiten ofertas en XRP.');
    if (isExpired(offer.Expiration)) throw new HttpError(410, 'La oferta expiró.');
    if (offer.Destination && offer.Destination !== buyerAccount) throw new HttpError(403, 'Esta oferta es privada para otra cuenta.');
    if (offer.Owner === buyerAccount) throw new HttpError(400, 'No puedes comprar tu propio NFT.');
    if (expectedDrops !== null && expectedDrops !== offer.Amount) throw new HttpError(409, 'El precio cambió. Actualiza la lista e inténtalo de nuevo.');

    // Comisión de la plataforma: se cobra EN LA MISMA transacción atómica (Batch / XLS-56) que la compra.
    const isStoreSale = STORE_ADDRESSES.includes(offer.Owner);
    let feeDrops = calcFee(offer.Amount, isStoreSale ? FEE_STORE_BPS : FEE_BPS);
    if (req.body.wallet === 'joey' && !FEE_JOEY) feeDrops = 0n;
    if (!isAddr(TREASURY_ADDRESS) || buyerAccount === TREASURY_ADDRESS) feeDrops = 0n;
    const maxFee = req.body.maxFeeDrops;
    if (feeDrops > 0n && maxFee !== undefined && /^\d+$/.test(String(maxFee)) && feeDrops > BigInt(maxFee)) throw new HttpError(409, 'La comisión cambió. Actualiza la página e inténtalo de nuevo.');

    const priceXrp = xrpl.dropsToXrp(offer.Amount);
    if (req.body.wallet === 'joey' && !req.body.batch && feeDrops > 0n) {
        // Joey sin Batch (app móvil o extensión antigua). Modo BROKER nativo de XRPL: el comprador firma UNA oferta de compra
        // estándar (precio + comisión) y el servidor ejecuta la venta en una sola transacción atómica cobrando la comisión.
        const broker = brokerWallet();
        const canBroker = broker && !offer.Destination && offer.Owner !== broker.classicAddress && buyerAccount !== broker.classicAddress;
        if (!canBroker) feeDrops = 0n;   // tienda propia / oferta privada / sin clave del servidor: compra directa sin comisión
        else {
            const total = (BigInt(offer.Amount) + feeDrops).toString();
            return res.json({ success: true, wallet: 'joey', brokered: true, sellOffer: offerIndex, feeDrops: feeDrops.toString(), totalDrops: total,
                txjson: { TransactionType: 'NFTokenCreateOffer', Account: buyerAccount, Owner: offer.Owner, NFTokenID: offer.NFTokenID, Amount: total,
                    Expiration: Math.floor(Date.now() / 1000) - RIPPLE_EPOCH + BROKER_OFFER_TTL } });
        }
    }
    if (feeDrops === 0n) {
        return respondTx(req, res, { TransactionType: 'NFTokenAcceptOffer', Account: buyerAccount, NFTokenSellOffer: offerIndex },
            `Aeterna Ledger: buy NFT for ${priceXrp} XRP`, { extra: { feeDrops: '0', totalDrops: offer.Amount } });
    }
    const batch = await withClient(client => buildBuyBatch(client, buyerAccount, offerIndex, feeDrops));
    const total = (BigInt(offer.Amount) + feeDrops).toString();
    return respondTx(req, res, batch, `Aeterna Ledger: buy NFT ${priceXrp} XRP + ${xrpl.dropsToXrp(feeDrops.toString())} XRP fee`,
        { options: { signer: buyerAccount }, extra: { feeDrops: feeDrops.toString(), totalDrops: total } });
}));

// Batch atómico (XLS-56, BatchV1_1): [aceptar la oferta de venta, pagar la comisión a la tesorería]. Si una falla, ninguna se aplica.
async function buildBuyBatch(client, buyer, offerIndex, feeDrops) {
    const acc = await client.request({ command: 'account_info', account: buyer, ledger_index: 'current' });
    const seq = acc.result.account_data.Sequence;
    const f = await client.request({ command: 'fee' });
    const unit = Math.max(Number(f.result.drops.base_fee), Number(f.result.drops.open_ledger_fee || 0));
    const INNER = 1073741824;                                  // tfInnerBatchTxn
    return {
        TransactionType: 'Batch', Account: buyer, Sequence: seq, Flags: 65536,   // tfAllOrNothing
        Fee: String(Math.ceil(unit * 4 * 1.3)),                // 2×base + 2 transacciones internas (+30 % de margen)
        RawTransactions: [
            { RawTransaction: { TransactionType: 'NFTokenAcceptOffer', Account: buyer, NFTokenSellOffer: offerIndex, Sequence: seq + 1, Fee: '0', Flags: INNER, SigningPubKey: '' } },
            { RawTransaction: { TransactionType: 'Payment', Account: buyer, Destination: TREASURY_ADDRESS, Amount: feeDrops.toString(), Sequence: seq + 2, Fee: '0', Flags: INNER, SigningPubKey: '' } }
        ]
    };
}

/* ---------- 5b. Compra con Joey en modo BROKER (XLS-20 brokered sale) ----------
   1) el comprador firma en Joey una oferta de COMPRA (NFTokenCreateOffer) por precio + comisión, que caduca en 15 min;
   2) aquí se verifica en el ledger y el servidor envía NFTokenAcceptOffer con la oferta de venta + la de compra
      y NFTokenBrokerFee = comisión. Todo ocurre en UNA transacción: o se vende y se cobra, o no pasa nada.
   La comisión llega a la cuenta broker (MINTING_ADDRESS) y se reenvía automáticamente a TREASURY_ADDRESS. */
const BROKER_OFFER_TTL = 15 * 60;
const brokerInflight = new Set();
function brokerWallet() {
    if (!MINTING_SECRET) return null;
    try { const w = xrpl.Wallet.fromSeed(MINTING_SECRET); return (!MINTING_ADDRESS || w.classicAddress === MINTING_ADDRESS) ? w : null; } catch (e) { return null; }
}
async function submitSigned(client, wallet, tx) {
    const signed = wallet.sign(await client.autofill(tx));
    let result = null;
    try { result = (await client.submitAndWait(signed.tx_blob)).result; }
    catch (e) {
        for (let i = 0; i < 6 && !result; i++) {
            await sleepMs(2000);
            try { const x = await client.request({ command: 'tx', transaction: signed.hash }); if (x.result.validated) result = x.result; } catch (e2) { /* aún no */ }
        }
        if (!result) { const err = new Error('resultado desconocido: ' + (e && e.message)); err.txHash = signed.hash; throw err; }
    }
    return { hash: result.hash || signed.hash, code: (result.meta || {}).TransactionResult };
}
app.post('/api/broker-settle', rateLimit(30), wrap(async (req, res) => {
    const { buyerAccount, sellOffer } = req.body || {};
    let txHash = req.body && req.body.txHash;
    if (!isAddr(buyerAccount)) throw new HttpError(400, 'Cuenta compradora inválida.');
    if (!HEX64.test(sellOffer || '')) throw new HttpError(400, 'Índice de oferta de venta inválido.');
    if (!HEX64.test(txHash || '')) throw new HttpError(400, 'Falta el hash de la oferta de compra.');
    txHash = txHash.toUpperCase();
    const broker = brokerWallet();
    if (!broker) throw new HttpError(503, 'El servidor no tiene configurada la cuenta broker (MINTING_SECRET).');
    if (brokerInflight.has(txHash)) throw new HttpError(409, 'Esta compra ya se está procesando.');
    brokerInflight.add(txHash);
    try {
        return await withClient(async client => {
            // a) la oferta de compra del usuario, validada en el ledger
            let r = null;
            for (let i = 0; i < 12 && !(r && r.validated); i++) {
                try { r = txView((await client.request({ command: 'tx', transaction: txHash })).result); } catch (e) { if (rippledError(e) !== 'txnNotFound') throw e; }
                if (!(r && r.validated)) await sleepMs(2000);
            }
            if (!(r && r.validated)) throw new HttpError(504, 'La oferta de compra aún no aparece validada. Inténtalo en unos segundos.');
            if (r.TransactionType !== 'NFTokenCreateOffer' || r.Account !== buyerAccount || !r.meta || r.meta.TransactionResult !== 'tesSUCCESS')
                throw new HttpError(400, 'La transacción no es una oferta de compra válida de esta cuenta.');
            let buyIndex = r.meta.offer_id || null;
            for (const n of r.meta.AffectedNodes || []) { const c = n.CreatedNode; if (!buyIndex && c && c.LedgerEntryType === 'NFTokenOffer') buyIndex = c.LedgerIndex; }
            if (!buyIndex) throw new HttpError(400, 'No se encontró la oferta de compra creada.');
            const [buy, sell] = [await getOffer(client, buyIndex), await getOffer(client, sellOffer)];
            if (!buy) throw new HttpError(410, 'La oferta de compra ya no existe (usada, cancelada o caducada).');
            if (!sell) throw new HttpError(410, 'La oferta de venta ya no existe: el NFT se vendió o se retiró. Tu oferta de compra caduca sola en 15 minutos.');
            // b) comprobaciones: mismo NFT, compra en XRP de esta cuenta, venta pública vigente, comisión correcta
            if (buy.Owner !== buyerAccount || (buy.Flags & 1) || typeof buy.Amount !== 'string') throw new HttpError(400, 'Oferta de compra inválida.');
            if (!(sell.Flags & 1) || typeof sell.Amount !== 'string' || isExpired(sell.Expiration) || (sell.Destination && sell.Destination !== broker.classicAddress))
                throw new HttpError(409, 'La oferta de venta ya no es válida para esta compra.');
            if (buy.NFTokenID !== sell.NFTokenID) throw new HttpError(400, 'Las ofertas no son del mismo NFT.');
            const fee = calcFee(sell.Amount, FEE_BPS);
            if (BigInt(buy.Amount) < BigInt(sell.Amount) + fee) throw new HttpError(409, 'El precio cambió. Tu oferta de compra caduca sola en 15 minutos; actualiza e inténtalo de nuevo.');
            // c) venta atómica en modo broker
            const out = await submitSigned(client, broker, { TransactionType: 'NFTokenAcceptOffer', Account: broker.classicAddress,
                NFTokenSellOffer: sellOffer.toUpperCase(), NFTokenBuyOffer: buyIndex, ...(fee > 0n ? { NFTokenBrokerFee: fee.toString() } : {}) });
            if (out.code !== 'tesSUCCESS') throw new HttpError(409, `XRPL rechazó la venta (${out.code}). No se movió nada; tu oferta de compra caduca sola en 15 minutos.`);
            // d) reenviar la comisión a la tesorería (si es otra cuenta)
            let forwarded = null;
            if (fee > 0n && isAddr(TREASURY_ADDRESS) && TREASURY_ADDRESS !== broker.classicAddress) {
                try { const f = await submitSigned(client, broker, { TransactionType: 'Payment', Account: broker.classicAddress, Destination: TREASURY_ADDRESS, Amount: fee.toString(),
                    Memos: [{ Memo: { MemoType: Buffer.from('aeterna/fee', 'utf8').toString('hex').toUpperCase(), MemoData: Buffer.from(out.hash, 'utf8').toString('hex').toUpperCase() } }] });
                    forwarded = f.code === 'tesSUCCESS' ? f.hash : null; if (!forwarded) console.warn('[broker] reenvío de comisión:', f.code); }
                catch (e) { console.warn('[broker] reenvío de comisión falló:', e.message); }
            }
            res.json({ success: true, txHash: out.hash, nftokenId: buy.NFTokenID, feeDrops: fee.toString(), forwarded });
        });
    } finally { brokerInflight.delete(txHash); }
}));

/* ---------- 6. PUBLICAR EN VENTA (NFTokenCreateOffer, tfSellNFToken) ---------- */
app.post('/api/list-nft-offer', wrap(async (req, res) => {
    const { sellerAccount, nftokenId } = req.body;
    if (!isAddr(sellerAccount)) throw new HttpError(400, 'Cuenta vendedora inválida.');
    if (!HEX64.test(nftokenId || '')) throw new HttpError(400, 'NFTokenID inválido.');
    const drops = readDrops(req.body);
    await respondTx(req, res, {
        TransactionType: 'NFTokenCreateOffer', Account: sellerAccount, NFTokenID: nftokenId.toUpperCase(), Amount: drops, Flags: 1
    }, `Aeterna Ledger: sell NFT for ${xrpl.dropsToXrp(drops)} XRP`);
}));

/* ---------- 7. TRANSFERIR a otra cuenta (oferta privada de 0 XRP con Destination) ---------- */
app.post('/api/transfer-nft-offer', wrap(async (req, res) => {
    const { sellerAccount, nftokenId, destination } = req.body;
    if (!isAddr(sellerAccount) || !isAddr(destination)) throw new HttpError(400, 'Dirección inválida.');
    if (sellerAccount === destination) throw new HttpError(400, 'El destino no puede ser tu propia cuenta.');
    if (!HEX64.test(nftokenId || '')) throw new HttpError(400, 'NFTokenID inválido.');
    await respondTx(req, res, {
        TransactionType: 'NFTokenCreateOffer', Account: sellerAccount, NFTokenID: nftokenId.toUpperCase(), Amount: '0', Destination: destination, Flags: 1
    }, `Aeterna Ledger: transfer NFT to ${destination}`);
}));

/* ---------- 8. CANCELAR OFERTAS (NFTokenCancelOffer) ----------
   Requiere el ÍNDICE de la oferta (nft_offer_index), no el NFTokenID.
   Acepta: offerIndexes[] | offerIndex | nftokenId (heredado: si es un NFTokenID, se buscan sus ofertas del vendedor).  */
app.post('/api/cancel-nft-offer', wrap(async (req, res) => {
    const { sellerAccount } = req.body;
    if (!isAddr(sellerAccount)) throw new HttpError(400, 'Cuenta vendedora inválida.');
    const candidates = [...new Set([
        ...(Array.isArray(req.body.offerIndexes) ? req.body.offerIndexes : []),
        req.body.offerIndex, req.body.nftokenId
    ].filter(x => typeof x === 'string' && HEX64.test(x)).map(x => x.toUpperCase()))].slice(0, 20);
    if (!candidates.length) throw new HttpError(400, 'Faltan parámetros: offerIndex u offerIndexes.');

    const offers = await withClient(async client => {
        const found = [];
        for (const idx of candidates) {
            const node = await getOffer(client, idx);
            if (node) { if (node.Owner === sellerAccount) found.push(idx); }
        }
        if (found.length) return found;
        // Compatibilidad: el valor recibido podía ser un NFTokenID → buscar las ofertas de venta de ese NFT que pertenecen al vendedor.
        const nftId = (req.body.nftId || req.body.nftokenId || '').toUpperCase();
        if (HEX64.test(nftId)) return (await getSellOffers(client, nftId)).filter(o => o.owner === sellerAccount).map(o => o.nft_offer_index);
        return [];
    });
    if (!offers.length) throw new HttpError(410, 'No hay ofertas activas tuyas para cancelar (ya canceladas o vendidas).');
    await respondTx(req, res, {
        TransactionType: 'NFTokenCancelOffer', Account: sellerAccount, NFTokenOffers: offers
    }, 'Aeterna Ledger: cancel sale');
}));

/* ---------- 9. Estado de la firma ---------- */
app.get('/api/check-status/:uuid', wrap(async (req, res) => {
    if (!/^[0-9a-fA-F-]{36}$/.test(req.params.uuid)) throw new HttpError(400, 'UUID inválido.');
    const info = await xumm.payload.get(req.params.uuid);
    if (!info) throw new HttpError(404, 'Payload no encontrado.');
    const { signed, expired, cancelled, resolved } = info.meta;
    if (signed) {
        const account = info.response.account;
        let adminApplied = false, adminToken = null;
        const pend = pendingAdmin.get(req.params.uuid);
        if (pend) {
            pendingAdmin.delete(req.params.uuid);
            if (pend.account === account && isAdminAccount(account)) {
                if (pend.kind === 'session') adminToken = issueAdminSession(account);
                else { applyAdminAction(pend); adminApplied = true; }
            }
        }
        if (pendingConnect.has(req.params.uuid)) {              // conexión de billetera con Xaman (firma verificada)
            pendingConnect.delete(req.params.uuid);
            recordConnection(account, 'xaman', true);
            if (isAdminAccount(account)) adminToken = issueAdminSession(account);
        }
        let collectionId = null, collectionError = null, collectionDeleted = false;
        const pcl = pendingColl.get(req.params.uuid);
        if (pcl) {                                              // perfil de colección (firma verificada del emisor)
            pendingColl.delete(req.params.uuid);
            if (pcl.account !== account) collectionError = 'La cuenta firmante no coincide.';
            else { try { if (pcl.pay) pcl.paidTx = await verifyFramePayment(account, info.response.txid); else if (pcl.creditTx) pcl.paidTx = await verifyFramePayment(account, pcl.creditTx); const r = applyCollectionAction(pcl); collectionId = r.id; collectionDeleted = !!r.deleted; } catch (e) { collectionError = e.message; } }
        }
        let claimId = null, claimError = null;
        const pc = pendingClaim.get(req.params.uuid);
        if (pc) {                                               // reclamo de Alchemy (firma verificada)
            pendingClaim.delete(req.params.uuid);
            if (pc.account !== account) claimError = 'La cuenta firmante no coincide.';
            else { try { claimId = startAlchemyClaim(pc.account, pc.recipeId); } catch (e) { claimError = e.message; } }
        }
        return res.json({ signed: true, expired: false, account, txHash: info.response.txid || null, isAdmin: isAdminAccount(account), adminApplied, adminToken, claimId, claimError, collectionId, collectionError, collectionDeleted });
    }
    if (expired) return res.json({ signed: false, expired: true });
    if (cancelled || resolved) return res.json({ signed: false, expired: false, rejected: true });   // el usuario rechazó en Xaman
    res.json({ signed: false, expired: false });
}));

/* ---------- 10. Mint automático desde la cuenta emisora (SOLO ADMIN) ----------
   Antes estaba abierto a cualquiera en Internet. Ahora exige la cabecera x-admin-key y ADMIN_API_KEY en Render. */
app.post('/api/mint-nft', wrap(async (req, res) => {
    const provided = Buffer.from(String(req.get('x-admin-key') || ''));
    const expected = Buffer.from(String(ADMIN_API_KEY || ''));
    if (!ADMIN_API_KEY || provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) throw new HttpError(403, 'No autorizado.');
    if (!MINTING_SECRET) throw new HttpError(500, 'MINTING_SECRET no configurada.');
    const { title, category, royalty } = req.body;
    if (!title) throw new HttpError(400, 'Falta el título.');
    const metadataURI = 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf4dfuyljbad43rk2q5i4chkuai/' + encodeURIComponent(title);
    const pct = parseFloat(royalty ?? 2.5);
    const transferFee = Math.min(50000, Math.max(0, Math.round((isNaN(pct) ? 2.5 : pct) * 1000)));
    let taxon = 1;
    if (category && category.includes('Zodiac')) taxon = 2;
    else if (category && category.includes('Botanical')) taxon = 3;
    else if (category && category.includes('Universal')) taxon = 4;
    const wallet = xrpl.Wallet.fromSeed(MINTING_SECRET);
    const result = await withClient(client => client.submitAndWait({
        TransactionType: 'NFTokenMint', Account: wallet.classicAddress, NFTokenTaxon: taxon, Flags: 8,
        URI: xrpl.convertStringToHex(metadataURI), TransferFee: transferFee
    }, { wallet }));
    res.json({ success: true, message: 'NFT minted successfully on XRPL', txHash: result.result.hash, issuer: wallet.classicAddress });
}));

Promise.all(storeReady).catch(() => {}).then(() => app.listen(PORT, () => console.log(`Servidor de Aeterna Ledger escuchando en el puerto ${PORT} · almacenamiento: ${USE_REDIS ? 'Upstash Redis (permanente)' : 'archivos locales (temporales en Render gratis)'}`)));