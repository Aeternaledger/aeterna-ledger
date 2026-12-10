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
     SHARE_PUBLIC_BASE → (opcional) dirección pública de los enlaces de compartir, p. ej. https://share.aeternaledger.com
                         (un subdominio tuyo apuntado a este servicio en Render → Settings → Custom Domains). Sin ella se usa onrender.com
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
/* Nodo XRPL: variable XRPL_SERVER de Render (opcional). SIEMPRE Mainnet: si apunta a una red de pruebas o no es wss://,
   se ignora y se usa el nodo público por defecto. Si el nodo configurado no responde, se reintenta con el de por defecto. */
const XRPL_DEFAULT_WS = 'wss://xrplcluster.com';
const XRPL_WS = (() => {
    const v = String(process.env.XRPL_SERVER || '').trim();
    if (!v) return XRPL_DEFAULT_WS;
    if (!/^wss:\/\/[^\s/]+(:\d+)?\/?$/i.test(v)) { console.warn(`[xrpl] XRPL_SERVER no es una dirección wss:// válida ("${v}"): se usa ${XRPL_DEFAULT_WS}`); return XRPL_DEFAULT_WS; }
    if (/altnet|testnet|devnet|rippletest|sidechain|xahau|hooks/i.test(v)) { console.warn(`[xrpl] XRPL_SERVER apunta a una red de PRUEBAS ("${v}"): se ignora y se usa Mainnet (${XRPL_DEFAULT_WS})`); return XRPL_DEFAULT_WS; }
    return v;
})();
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
    let client = new xrpl.Client(XRPL_WS);
    try { await client.connect(); }
    catch (e) {                                   // el nodo configurado no responde: se intenta con el nodo por defecto
        if (XRPL_WS === XRPL_DEFAULT_WS) throw e;
        console.warn(`[xrpl] ${XRPL_WS} no responde (${e && e.message}); se usa ${XRPL_DEFAULT_WS}`);
        client = new xrpl.Client(XRPL_DEFAULT_WS);
        await client.connect();
    }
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
        res.status(status).json({ success: false, error: e.message || 'Error interno del servidor', ...(e.data && typeof e.data === 'object' ? e.data : {}) });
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

const SHARE_PUBLIC_BASE = (() => { const v = String(process.env.SHARE_PUBLIC_BASE || '').trim().replace(/\/+$/, ''); return /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/i.test(v) ? v : null; })();
app.get('/api/fee-info', (req, res) => {
    res.json({ success: true, bps: FEE_BPS, storeBps: FEE_STORE_BPS, joeyApplies: FEE_JOEY, treasury: TREASURY_ADDRESS || null, storeAddresses: STORE_ADDRESSES, shareBase: SHARE_PUBLIC_BASE });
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
    if (r.prizeLost) return 'unavailable';
    if (!r.active) return 'inactive';
    const now = Date.now();
    if (r.start && now < r.start) return 'upcoming';
    if (r.end && now > r.end) return 'ended';
    return 'open';
}
function publicRecipe(r) {            // NUNCA incluye datos del premio hasta que se reclama (y entonces solo su NFTokenID)
    const c = claimFor(r.id);
    const o = { id: r.id, name: r.name, teaser: r.teaser || '', ingredients: r.ingredients, status: recipeState(r), start: r.start || null, end: r.end || null, createdAt: r.createdAt || 0 };
    if (r.kind === 'user') { o.community = true; o.owner = r.owner; }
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
// ¿El NFT ya está en esta cuenta? (lectura fresca del ledger validado; ante error de red responde "no")
async function buyerHolds(account, nftId) {
    try { ownedCache.delete(account); return (await ownedNftIds(account, true)).has(String(nftId).toUpperCase()); } catch (e) { return false; }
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
async function offerExistingPrize(r, destination) {
    if (!MINTING_SECRET) throw new Error('MINTING_SECRET no configurada.');
    const wallet = xrpl.Wallet.fromSeed(MINTING_SECRET);
    if (MINTING_ADDRESS && wallet.classicAddress !== MINTING_ADDRESS) throw new Error('MINTING_SECRET no corresponde a MINTING_ADDRESS.');
    const nftId = r.prize.existingNftId;
    const tx = { TransactionType: 'NFTokenCreateOffer', Account: wallet.classicAddress, NFTokenID: nftId, Amount: '0', Flags: 1, Destination: destination };
    return withClient(async client => {
        const signed = wallet.sign(await client.autofill(tx));
        let result = null;
        try { result = (await client.submitAndWait(signed.tx_blob)).result; }
        catch (e) {
            for (let i = 0; i < 6 && !result; i++) {
                await sleepMs(ALCHEMY_POLL_MS);
                try { const x = await client.request({ command: 'tx', transaction: signed.hash }); if (x.result.validated) result = x.result; } catch (e2) { /* aún no */ }
            }
            if (!result) { const err = new Error('resultado desconocido: ' + (e && e.message)); err.ambiguous = true; err.txHash = signed.hash; throw err; }
        }
        const meta = result.meta || {};
        if (meta.TransactionResult !== 'tesSUCCESS') throw new Error('XRPL: ' + meta.TransactionResult);
        let offerIndex = meta.offer_id || null;
        for (const n of meta.AffectedNodes || []) { const cn = n.CreatedNode; if (!offerIndex && cn && cn.LedgerEntryType === 'NFTokenOffer') offerIndex = cn.LedgerIndex; }
        return { txHash: result.hash || signed.hash, nftokenId: nftId, offerIndex: offerIndex && String(offerIndex).toUpperCase(), issuer: wallet.classicAddress };
    });
}
// Opciones de minteo del premio (solo para premios que se mintean al reclamarse).
// Por defecto (y en recetas antiguas sin este campo): transferible + solo XRP.
function prizeFlagsFrom(f, royaltyPct) {
    const o = f && typeof f === 'object' ? f : {};
    const b = (v, d) => (v === undefined || v === null ? d : !!v);
    const flags = { transferable: b(o.transferable, true), onlyXrp: b(o.onlyXrp, true), burnable: b(o.burnable, false), mutable: b(o.mutable, false) };
    if (Number(royaltyPct) > 0) flags.transferable = true;      // XRPL exige tfTransferable para cobrar TransferFee
    return flags;
}
function prizeMintFlags(p) {
    const f = prizeFlagsFrom(p.flags, p.royaltyPct);
    return (f.burnable ? 1 : 0) | (f.onlyXrp ? 2 : 0) | (f.transferable ? 8 : 0) | (f.mutable ? 16 : 0);
}
async function mintPrize(r, uri, destination) {
    if (!MINTING_SECRET) throw new Error('MINTING_SECRET no configurada.');
    const wallet = xrpl.Wallet.fromSeed(MINTING_SECRET);
    if (MINTING_ADDRESS && wallet.classicAddress !== MINTING_ADDRESS) throw new Error('MINTING_SECRET no corresponde a MINTING_ADDRESS.');
    const p = r.prize;
    const tx = {
        TransactionType: 'NFTokenMint', Account: wallet.classicAddress, NFTokenTaxon: p.taxon, Flags: prizeMintFlags(p),      // opciones elegidas por el admin (por defecto: transferible + solo XRP)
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
function startAlchemyClaim(account, recipeId, opts) {
    const d = AL();
    if (!d.cfg.enabled) throw new HttpError(409, 'Alchemy no está disponible ahora.');
    const r = d.recipes[recipeId];
    if (!r) throw new HttpError(404, 'Receta no encontrada.');
    const st = recipeState(r);
    if (st !== 'open') throw new HttpError(409, st === 'claimed' ? 'Esta receta ya fue reclamada.' : st === 'upcoming' ? 'Esta receta aún no está abierta.' : 'Esta receta no está disponible.');
    if (r.ingredients.some(n => d.used[r.id + ':' + n])) throw new HttpError(409, 'Algún ingrediente ya se usó en esta receta.');
    const id = crypto.randomBytes(12).toString('hex');
    if (r.kind === 'user' && !(opts && opts.buyTx)) throw new HttpError(400, 'Falta la oferta de compra del premio.');
    d.claims[id] = { id, recipeId, account, state: 'processing', ts: Date.now(), ...(r.kind === 'user' ? { kind: 'user', buyTx: opts.buyTx } : {}) };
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
        if (r.kind === 'user') return await processUserClaim(c, r, release);      // premio de la comunidad: entrega por broker, sin mint
        const owned = await ownedNftIds(c.account, true);
        if (r.ingredients.some(n => !owned.has(n))) return release('missing', 'faltan ingredientes en la billetera');
        let uri = r.prize.metadataUri;
        if (r.prize.existingNftId) {                                    // premio ya minteado: se ofrece por 0 XRP solo al ganador
            const mine = await ownedNftIds(MINTING_ADDRESS, true);
            if (!mine.has(r.prize.existingNftId)) { r.prizeLost = true; alchemyStore.save(); return release('prize', 'el NFT premio ya no está en la cuenta de mint'); }
            uri = (mine.uris && mine.uris.get(r.prize.existingNftId)) || null;
        } else if (!uri) { try { uri = await pinPrizeMetadata(r); } catch (e) { return release('delivery', e.message); } }
        let out;
        try { out = r.prize.existingNftId ? await offerExistingPrize(r, c.account) : await mintPrize(r, uri, c.account); }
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
    const existingNftId = String(p.existingNftId || '').trim().toUpperCase();
    if (existingNftId && !HEX64.test(existingNftId)) throw new HttpError(400, 'El NFTokenID del premio ya minteado no es válido (64 caracteres hexadecimales).');
    if (existingNftId && ing.includes(existingNftId)) throw new HttpError(400, 'El premio no puede ser también un ingrediente.');
    const attributes = (Array.isArray(p.attributes) ? p.attributes : []).map(a => ({ trait_type: str(a && a.trait_type, 40, false, 'el rasgo'), value: str(String(a && a.value != null ? a.value : ''), 80, false, 'el valor') })).filter(a => a.trait_type && a.value).slice(0, 12);
    const taxon = p.taxon === undefined || p.taxon === null || p.taxon === '' ? 100 : Number(p.taxon);
    if (!Number.isInteger(taxon) || taxon < 0 || taxon > ALCHEMY_MAX_TAXON) throw new HttpError(400, 'Taxon inválido (entero entre 0 y 4294967295).');
    const royaltyPct = p.royaltyPct === undefined || p.royaltyPct === null || p.royaltyPct === '' ? 5 : Number(p.royaltyPct);
    if (!Number.isFinite(royaltyPct) || royaltyPct < 0 || royaltyPct > 50) throw new HttpError(400, 'La regalía debe estar entre 0 % y 50 %.');
    const prize = {
        name: str(p.name, 120, !existingNftId, 'el nombre del premio'), existingNftId, description: str(p.description, 1000, false, 'la descripción del premio'),
        image: normalizeMedia(p.image) || '', video: normalizeMedia(p.video) || '', metadataUri: normalizeMedia(p.metadataUri) || '',
        category: CATEGORIES.includes(p.category) ? p.category : '', collectionName: str(p.collectionName, 80, false, 'el nombre de la colección'),
        collectionDescription: str(p.collectionDescription, 500, false, 'la descripción de la colección'), attributes, taxon, royaltyPct: Math.round(royaltyPct * 1000) / 1000,
        flags: prizeFlagsFrom(p.flags, royaltyPct)
    };
    if (!existingNftId && !prize.image && !prize.metadataUri) throw new HttpError(400, 'Falta la imagen del premio (CID o ipfs://…), una URI de metadatos ya subida o el NFTokenID de un NFT ya minteado.');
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
    if (r.kind === 'user') {                             // premio de la comunidad: el ganador firma una oferta de compra de 1 drop (también prueba su identidad)
        if (account === r.owner || account === (brokerWallet() || {}).classicAddress) throw new HttpError(409, 'Esta cuenta no puede ganar esta receta.');
        const pz = await checkPrize(r, true);
        if (!pz.ok) { if (pz.reason !== 'network') { r.prizeLost = true; alchemyStore.save(); } throw new HttpError(409, 'El premio de esta receta ya no está disponible.'); }
        const txjson = { TransactionType: 'NFTokenCreateOffer', Account: account, Owner: r.owner, NFTokenID: r.prize.nftokenId, Amount: '1',
            Expiration: Math.floor(Date.now() / 1000) - RIPPLE_EPOCH + 15 * 60 };
        if (req.body.wallet === 'joey') return res.json({ success: true, wallet: 'joey', userPrize: true, txjson });
        const created = await createPayload(txjson, 'Aeterna Ledger: Alchemy claim (receive the prize, 0.000001 XRP)', { signer: account });
        pendingClaim.set(created.uuid, { account, recipeId: r.id, ts: Date.now(), kind: 'user' });
        return res.json({ success: true, userPrize: true, ...created });
    }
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
    res.json({ success: true, claim: { state: c.state, error: c.publicError || null, nftokenId: c.nftokenId || null, offerIndex: c.offerIndex || null, from: c.from || null, txHash: c.txHash || null, delivered: !!c.delivered } });
}));

// --- Administración (sesión de administrador firmada con Xaman)
app.get('/api/admin/alchemy', rateLimit(120), wrap(async (req, res) => {
    needAdmin(req);
    const d = AL();
    res.json({ success: true, enabled: !!d.cfg.enabled, storage: USE_REDIS ? 'redis' : 'file', pinata: !!PINATA_JWT, minter: MINTING_ADDRESS || null, canMint: !!MINTING_SECRET,
        recipes: Object.values(d.recipes).sort((a, b) => a.createdAt - b.createdAt).map(adminRecipe),
        claims: Object.values(d.claims).sort((a, b) => b.ts - a.ts).slice(0, 100),
        user: { approval: !!aluCfg().userApproval, priceXrp: aluCfg().userPrice, push: adminPushActive(), telegram: telegramReady(), ntfy: ntfyReady(), pushTs: (d.adminPush && d.adminPush.ts) || null, broker: (brokerWallet() || {}).classicAddress || null } });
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
    const d = AL();
    let r = typeof req.body.id === 'string' ? d.recipes[req.body.id] : null;
    if (req.body.id && !r) throw new HttpError(404, 'Receta no encontrada.');
    if (r && r.kind === 'user') throw new HttpError(409, 'Las recetas de la comunidad no se editan aquí: apruébalas, recházalas o elimínalas.');
    const fields = parseRecipe(req.body);
    if (r && claimFor(r.id)) throw new HttpError(409, 'Esta receta ya tiene un reclamo: no se puede editar.');
    const ex = fields.prize.existingNftId;
    if (ex) {
        if (!MINTING_ADDRESS) throw new HttpError(409, 'Falta MINTING_ADDRESS en Render.');
        if (!(nftFlagsOf(ex) & 8) && nftIssuer(ex) !== MINTING_ADDRESS) throw new HttpError(400, 'Ese NFT no es transferible: no puede entregarse como premio.');
        const owned = await ownedNftIds(MINTING_ADDRESS, true);
        if (!owned.has(ex)) throw new HttpError(409, 'Ese NFT no está en la cuenta de mint (' + MINTING_ADDRESS + '): el premio ya minteado debe estar en esa cuenta.');
        const dup = Object.values(d.recipes).find(x => x.id !== (r && r.id) && x.prize && x.prize.existingNftId === ex && !claimFor(x.id));
        if (dup) throw new HttpError(409, 'Ese NFT ya es el premio de la receta "' + dup.name + '".');
    }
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
        used: r.ingredients.filter(n => d.used[r.id + ':' + n]), metadata: r.prize.existingNftId ? null : buildPrizeMetadata(r), metadataUri: r.prize.metadataUri || null, pinata: !!PINATA_JWT,
        existingNftId: r.prize.existingNftId || null, existingInMint: r.prize.existingNftId && MINTING_ADDRESS ? (await ownedNftIds(MINTING_ADDRESS, true)).has(r.prize.existingNftId) : null });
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
setInterval(() => { const now = Date.now(); for (const [k, v] of pendingColl) if (now - v.ts > 15 * 60 * 1000) pendingColl.delete(k); for (const [k, v] of pendingVerifyPay) if (now - v.ts > 15 * 60 * 1000) pendingVerifyPay.delete(k); for (const [k, v] of issuerNftCache) if (now - v.t > 5 * 60 * 1000) issuerNftCache.delete(k); }, 5 * 60 * 1000).unref();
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
const FRAME_PRICE_DEFAULT = (() => { const n = Number(process.env.COLLECTION_FRAME_XRP); return Number.isFinite(n) && n > 0 && n <= 1000 ? n : 2; })();
const FRAME_AVAILABLE = isAddr(TREASURY_ADDRESS);
const FRAME_STYLES = ['ring', 'linear', 'solid'];
// Precios y modo del marco y de la insignia: editables desde Admin (se guardan en Redis). Los valores de Render son solo el valor inicial.
const settingsStore = jsonStore('settings', process.env.SETTINGS_FILE || path.join(__dirname, 'data', 'settings.json'));
const SET = () => settingsStore.data;
const priceIn = (v, min, max) => { const n = Math.round(Number(v) * 1e6) / 1e6; return Number.isFinite(n) && n >= min && n <= max ? n : null; };
function framePriceXrp() { return priceIn(SET().framePriceXrp, 0.1, 1000) || FRAME_PRICE_DEFAULT; }
function frameDrops() { return String(Math.round(framePriceXrp() * 1e6)); }
function frameOn() { return FRAME_AVAILABLE && SET().frameEnabled !== false; }
function verifyPriceXrp() { return priceIn(SET().verifyPriceXrp, 0.1, 10000) || VERIFY_PRICE_DEFAULT; }
function verifyDrops() { return String(Math.round(verifyPriceXrp() * 1e6)); }
function verifyOn() { return VERIFY_AVAILABLE && SET().verifyEnabled !== false; }
function verifyMode() { return SET().verifyMode === 'auto' ? 'auto' : 'review'; }    // review: el admin aprueba antes del pago · auto: se paga y se activa sin revisión
function publicSettings() {
    return { frame: { available: FRAME_AVAILABLE, enabled: frameOn(), priceXrp: framePriceXrp(), defaultXrp: FRAME_PRICE_DEFAULT },
             verify: { available: VERIFY_AVAILABLE, enabled: verifyOn(), priceXrp: verifyPriceXrp(), defaultXrp: VERIFY_PRICE_DEFAULT, mode: verifyMode() } };
}
function parseFrame(f) {
    if (f == null || f === false || f === '') return null;
    if (typeof f !== 'object') throw new HttpError(400, 'Marco inválido.');
    const colors = Array.isArray(f.colors) ? f.colors.map(c => String(c).trim().toLowerCase()) : [];
    if (!colors.length || colors.length > 5 || colors.some(c => !/^#[0-9a-f]{6}$/.test(c))) throw new HttpError(400, 'El marco necesita de 1 a 5 colores válidos (#RRGGBB).');
    const style = FRAME_STYLES.includes(f.style) ? f.style : 'ring';
    return { colors, style, glow: !!f.glow };
}
const framePaymentTx = account => ({ TransactionType: 'Payment', Account: account, Destination: TREASURY_ADDRESS, Amount: frameDrops(),
    Memos: [{ Memo: { MemoType: Buffer.from('aeterna/collection-frame', 'utf8').toString('hex').toUpperCase(), MemoData: Buffer.from('frame', 'utf8').toString('hex').toUpperCase() } }] });
const framePayInflight = new Set();
const FRAME_MEMO_TYPE = Buffer.from('aeterna/collection-frame', 'utf8').toString('hex').toUpperCase();
/* Insignia "Verificada" (de pago, con revisión): el emisor la SOLICITA al crear o editar la colección (gratis); el admin la revisa;
   solo si la aprueba, el emisor paga (10 XRP por defecto, a la tesorería) y la insignia se activa sola al validarse el pago en el ledger.
   Así nunca hay que devolver dinero y la insignia sigue significando que la colección fue revisada. */
const VERIFY_PRICE_DEFAULT = (() => { const n = Number(process.env.COLLECTION_VERIFY_XRP); return Number.isFinite(n) && n > 0 && n <= 10000 ? n : 10; })();
const VERIFY_AVAILABLE = isAddr(TREASURY_ADDRESS);
const VERIFY_MEMO_TYPE = Buffer.from('aeterna/collection-verify', 'utf8').toString('hex').toUpperCase();
const VERIFY_CREDIT_DAYS = 30;
const pendingVerifyPay = new Map();                  // uuid de Xaman → { account, id, ts }
const verifyPaymentTx = (account, id) => ({ TransactionType: 'Payment', Account: account, Destination: TREASURY_ADDRESS, Amount: verifyDrops(),
    Memos: [{ Memo: { MemoType: VERIFY_MEMO_TYPE, MemoData: Buffer.from(String(id), 'utf8').toString('hex').toUpperCase() } }] });
const verifyMemoId = tx => { for (const m of tx.Memos || []) { if (m && m.Memo && String(m.Memo.MemoType || '').toUpperCase() === VERIFY_MEMO_TYPE) { try { return Buffer.from(String(m.Memo.MemoData || ''), 'hex').toString('utf8'); } catch (e) { return null; } } } return null; };
function isVerifyPayment(tx, account, id) {
    return !!tx && tx.TransactionType === 'Payment' && tx.Account === account && tx.Destination === TREASURY_ADDRESS && typeof tx.Amount === 'string'
        && BigInt(tx.Amount) >= BigInt(verifyDrops()) && tx.meta && typeof tx.meta === 'object' && tx.meta.TransactionResult === 'tesSUCCESS'
        && verifyMemoId(tx) === id && Number.isFinite(Number(tx.date)) && (Date.now() / 1000 - (Number(tx.date) + RIPPLE_EPOCH)) < VERIFY_CREDIT_DAYS * 86400;
}
// Pago de verificación ya hecho para ESA colección y aún no aplicado (p. ej. si se cerró la página antes de terminar)
async function findVerifyCredit(account, id) {
    if (!verifyOn()) return null;
    const d = CL(); d.paid = d.paid || {};
    try {
        const r = await withClient(async client => (await client.request({ command: 'account_tx', account, limit: 200, forward: false })).result);
        for (const e of r.transactions || []) {
            const tx = txView(e);
            if (tx && tx.hash && !d.paid[tx.hash] && !framePayInflight.has(tx.hash) && e.validated !== false && isVerifyPayment(tx, account, id)) return tx.hash;
        }
    } catch (e) { console.warn('[verify] búsqueda de pago previo:', e.message); }
    return null;
}
async function checkVerifyPayment(account, hash, id) {
    const bad = m => new HttpError(402, m || 'No se pudo verificar el pago de la verificación en el ledger.');
    if (typeof hash !== 'string' || !HEX64.test(hash)) throw bad('Falta el hash del pago.');
    hash = hash.toUpperCase();
    const d = CL(); d.paid = d.paid || {};
    if (d.paid[hash] || framePayInflight.has(hash)) throw bad('Este pago ya se usó.');
    framePayInflight.add(hash);
    try {
        for (let i = 0; i < 10; i++) {
            let r = null;
            try { r = txView(await withClient(async client => (await client.request({ command: 'tx', transaction: hash })).result)); }
            catch (e) { if (rippledError(e) !== 'txnNotFound') throw bad('No se pudo consultar el ledger. Inténtalo de nuevo en unos segundos: el pago no se pierde.'); }
            if (r && r.validated) { if (!isVerifyPayment(r, account, id)) throw bad(); return hash; }
            await new Promise(ok => setTimeout(ok, 2000));
        }
        throw bad('El pago aún no aparece validado. Si ya pagaste, vuelve a intentarlo en unos segundos: no se cobra de nuevo.');
    } finally { framePayInflight.delete(hash); }
}
function applyVerifyPaid(c, hash) {
    const d = CL(); d.paid = d.paid || {}; d.paid[hash] = Date.now();
    c.verified = true; c.verify = { ...(c.verify || {}), status: 'paid', paidTx: hash, paidAt: Date.now() };
    collStore.save();
    adminNotify('✅ Verified badge paid', `"${c.name}" paid ${verifyPriceXrp()} XRP: the verified badge is now active.`).catch(() => {});
}
function verifyPayTarget(id, account) {
    const c = /^[a-z0-9-]{1,60}$/.test(String(id || '')) ? CL().items[id] : null;
    if (!c) throw new HttpError(404, 'Colección no encontrada.');
    if (c.issuer !== account) throw new HttpError(403, 'Solo el emisor de la colección puede pagar su verificación.');
    if (!verifyOn()) throw new HttpError(503, 'La verificación no está disponible ahora.');
    if (c.verified) throw new HttpError(409, 'Esta colección ya está verificada.');
    if (!c.verify || c.verify.status !== 'approved') throw new HttpError(409, 'La verificación de esta colección aún no fue aprobada.');
    return c;
}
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
        && BigInt(tx.Amount) >= BigInt(frameDrops()) && tx.meta && typeof tx.meta === 'object' && tx.meta.TransactionResult === 'tesSUCCESS'
        && hasFrameMemo(tx) && Number.isFinite(Number(tx.date)) && (Date.now() / 1000 - (Number(tx.date) + RIPPLE_EPOCH)) < FRAME_CREDIT_DAYS * 86400;
}
// Pago del marco ya hecho por esta cuenta y aún no aplicado a ninguna colección (p. ej. si la verificación falló)
async function findFrameCredit(account) {
    if (!frameOn() || !isAddr(TREASURY_ADDRESS)) return null;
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
    if (!frameOn()) throw new HttpError(503, 'El marco de color no está disponible ahora.');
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
        frame: parseFrame(body.frame), requestVerify: body.requestVerify === true,
        links: { website: cleanUrl(body.website, 'web'), x: cleanUrl(body.x, 'x'), discord: cleanUrl(body.discord, 'discord'), telegram: cleanUrl(body.telegram, 'telegram'), instagram: cleanUrl(body.instagram, 'instagram') } };
}
function checkTaxonConflicts(d, issuer, selfId, taxons) {          // un taxon solo puede pertenecer a una colección del mismo emisor
    for (const c of Object.values(d.items)) {
        if (c.issuer !== issuer || c.id === selfId) continue;
        const dup = c.taxons.find(x => taxons.includes(x));
        if (dup !== undefined) throw new HttpError(409, `El número de colección ${dup} ya pertenece a "${c.name}".`);
    }
}
const publicColl = c => ({ id: c.id, issuer: c.issuer, name: c.name, description: c.description || '', taxons: c.taxons, logo: c.logo || '', banner: c.banner || '', links: c.links || {}, hidden: !!c.hidden, frame: c.frame && c.frame.paid ? { colors: c.frame.colors, style: c.frame.style, glow: !!c.frame.glow } : null, verified: !!c.verified, verifyStatus: c.verified ? 'verified' : (c.verify && c.verify.status) || null, createdAt: c.createdAt || 0 });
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
    const { frame, requestVerify, ...rest } = p.fields;
    Object.assign(c, rest, { updatedAt: Date.now() });
    if (requestVerify && verifyOn() && !c.verified && (!c.verify || c.verify.status === 'rejected')) {   // solicitud gratuita: se cobra solo si se aprueba
        if (verifyMode() === 'auto') c.verify = { status: 'approved', requestedAt: Date.now(), reviewedAt: Date.now(), auto: true };
        else {
            c.verify = { status: 'pending', requestedAt: Date.now() };
            adminNotify('🔵 Verification request', `"${c.name}" by ${c.issuer.slice(0, 6)}…${c.issuer.slice(-4)} asks for the verified badge. Review it in the Admin panel.`).catch(() => {});
        }
    }
    if (frame) {
        if (p.paidTx) { c.frame = { ...frame, paid: true, paidTx: p.paidTx, paidAt: Date.now() }; d.paid = d.paid || {}; d.paid[p.paidTx] = Date.now(); }
        else if (c.frame && c.frame.paid) c.frame = { ...c.frame, ...frame, paid: true };
        else if (isAdminAccount(p.account) && frameOn()) c.frame = { ...frame, paid: true, adminFree: true, paidAt: Date.now() };   // cuenta admin: gratis
    }
    collStore.save(); return { id: c.id };
}
app.get('/api/collections', rateLimit(120), wrap(async (req, res) => {
    res.json({ success: true, frame: { enabled: frameOn(), priceXrp: framePriceXrp() }, verify: { enabled: verifyOn(), priceXrp: verifyPriceXrp(), mode: verifyMode() }, collections: Object.values(CL().items).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 500).map(publicColl) });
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
    const wantPay = !!(fields && fields.frame && !(existing && existing.frame && existing.frame.paid)) && !isAdminAccount(account);   // las cuentas admin no pagan el marco
    if (wantPay && !frameOn()) throw new HttpError(503, 'El marco de color no está disponible ahora.');
    if (req.body.wallet === 'joey') {
        let paidTx = null;
        if (wantPay) {                                   // el propio pago firmado por la cuenta prueba la propiedad
            const purpose = `coll-${kind}:${existing ? existing.id : 'new'}`;
            if (req.body.payTx) paidTx = await verifyFramePayment(account, req.body.payTx);
            else {
                const credit = await findFrameCredit(account);
                if (!credit) return res.json({ success: true, wallet: 'joey', needPayment: true, priceXrp: framePriceXrp(), txjson: framePaymentTx(account) });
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
        ? await createPayload({ TransactionType: 'Payment', Destination: TREASURY_ADDRESS, Amount: frameDrops(), Memos: framePaymentTx(account).Memos }, 'Aeterna Ledger: collection frame', { signer: account })
        : await createPayload({ TransactionType: 'SignIn' }, 'Aeterna Ledger: collection profile', { signer: account });
    pendingColl.set(created.uuid, { kind, account, id: existing ? existing.id : null, fields, ts: Date.now(), pay: wantPay && !creditTx, creditTx });
    res.json({ success: true, ...created, ...(creditTx ? { credit: true } : {}) });
}
app.post('/api/collections/save', rateLimit(60), wrap(async (req, res) => collSignRequest(req, res, 'save', typeof req.body.id === 'string' && req.body.id ? req.body.id : null)));
app.post('/api/collections/:id/hide', rateLimit(60), wrap(async (req, res) => collSignRequest(req, res, 'hide', req.params.id)));
app.post('/api/collections/:id/delete', rateLimit(60), wrap(async (req, res) => collSignRequest(req, res, 'delete', req.params.id)));
// Pago de la verificación aprobada. Primero se busca un pago ya hecho y no aplicado (no se cobra dos veces).
app.post('/api/collections/:id/verify-pay', rateLimit(30), wrap(async (req, res) => {
    const account = req.body && req.body.account;
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    const c = verifyPayTarget(req.params.id, account);
    if (req.body.payTx) { const h = await checkVerifyPayment(account, req.body.payTx, c.id); applyVerifyPaid(c, h); return res.json({ success: true, verified: true }); }
    const credit = await findVerifyCredit(account, c.id);
    if (credit) { const h = await checkVerifyPayment(account, credit, c.id); applyVerifyPaid(c, h); return res.json({ success: true, verified: true, credit: true }); }
    if (req.body.wallet === 'joey') return res.json({ success: true, wallet: 'joey', needPayment: true, priceXrp: verifyPriceXrp(), txjson: verifyPaymentTx(account, c.id) });
    const tx = verifyPaymentTx(account, c.id); delete tx.Account;
    const created = await createPayload(tx, `Aeterna Ledger: verified badge for "${c.name}" (${verifyPriceXrp()} XRP)`, { signer: account });
    pendingVerifyPay.set(created.uuid, { account, id: c.id, ts: Date.now() });
    res.json({ success: true, ...created });
}));
app.get('/api/admin/collections/verify-requests', rateLimit(60), wrap(async (req, res) => {
    adminFromReq(req);
    const rows = Object.values(CL().items).filter(c => c.verify && c.verify.status).map(c => ({ ...publicColl(c), verify: { status: c.verify.status, requestedAt: c.verify.requestedAt || null, reviewedAt: c.verify.reviewedAt || null, note: c.verify.note || '', paidAt: c.verify.paidAt || null, paidTx: c.verify.paidTx || null } }));
    const order = { pending: 0, approved: 1, paid: 2, rejected: 3 };
    rows.sort((a, b) => (order[a.verify.status] ?? 9) - (order[b.verify.status] ?? 9) || (b.verify.requestedAt || 0) - (a.verify.requestedAt || 0));
    res.json({ success: true, priceXrp: verifyPriceXrp(), enabled: verifyOn(), requests: rows.slice(0, 200) });
}));
app.post('/api/admin/collections/:id/verify-review', rateLimit(60), wrap(async (req, res) => {
    adminFromReq(req);
    const c = CL().items[req.params.id];
    if (!c) throw new HttpError(404, 'Colección no encontrada.');
    if (!c.verify || !['pending', 'approved'].includes(c.verify.status)) throw new HttpError(409, 'Esta solicitud ya no está pendiente.');
    const approve = req.body.approve === true, note = typeof req.body.note === 'string' ? req.body.note.trim().slice(0, 200) : '';
    c.verify = { ...c.verify, status: approve ? 'approved' : 'rejected', reviewedAt: Date.now(), note };
    collStore.save();
    res.json({ success: true, status: c.verify.status });
}));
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
const SERVER_VERSION = '2026-12-10-share1';
app.get('/health', (req, res) => res.json({ ok: true, storage: USE_REDIS ? 'redis' : 'file', version: SERVER_VERSION }));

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

/* (El antiguo /api/buy-nft —pago libre a tesorería sin NFT— se retiró: la web no lo usaba y permitía crear firmas de Xaman arbitrarias.) */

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
    // Joey sin Batch cobra la comisión con el modo broker; si el broker no puede intervenir (venta de la propia tienda/cuenta broker,
    // oferta privada o sin clave del servidor) la compra es directa SIN comisión. Se decide ANTES de comparar con lo que mostró la web.
    if (req.body.wallet === 'joey' && !req.body.batch && feeDrops > 0n) {
        const bw = brokerWallet();
        if (!(bw && !offer.Destination && offer.Owner !== bw.classicAddress && buyerAccount !== bw.classicAddress)) feeDrops = 0n;
    }
    const maxFee = req.body.maxFeeDrops;
    if (feeDrops > 0n && maxFee !== undefined && /^\d+$/.test(String(maxFee)) && feeDrops > BigInt(maxFee)) throw new HttpError(409, 'La comisión cambió. Actualiza la página e inténtalo de nuevo.');

    const priceXrp = xrpl.dropsToXrp(offer.Amount);
    const brokerPath = req.body.wallet === 'joey' && !req.body.batch && feeDrops > 0n;
    let reuseBuyOffer = null;
    if (brokerPath) {   // ¿ya hay una oferta de compra vigente de este comprador para este NFT (de un intento anterior)? se reutiliza: nada de firmar otra
        const need = BigInt(offer.Amount) + feeDrops, nowR = Math.floor(Date.now() / 1000) - RIPPLE_EPOCH;
        reuseBuyOffer = await withClient(async client => {
            const r = await client.request({ command: 'account_objects', account: buyerAccount, type: 'nft_offer', limit: 400, ledger_index: 'validated' });
            const o = (r.result.account_objects || []).find(x => x.NFTokenID === offer.NFTokenID && !(x.Flags & 1) && typeof x.Amount === 'string' && BigInt(x.Amount) >= need
                && (!x.Expiration || x.Expiration > nowR + 90) && !x.Destination && (!x.Owner || x.Owner === buyerAccount));
            return o ? o.index : null;
        }).catch(() => null);
    }
    {   // saldo DISPONIBLE suficiente (precio + comisión + reserva), antes de pedir ninguna firma
        const chk = await withClient(client => spendableCheck(client, buyerAccount, (BigInt(offer.Amount) + feeDrops).toString(), reuseBuyOffer ? 0 : 1)).catch(e => (e instanceof HttpError ? Promise.reject(e) : null));
        if (chk && !chk.ok) throw insufficientError(chk.info);
    }
    if (req.body.wallet === 'joey' && !req.body.batch && feeDrops > 0n) {
        // Joey sin Batch (app móvil o extensión antigua). Modo BROKER nativo de XRPL: el comprador firma UNA oferta de compra
        // estándar (precio + comisión) y el servidor ejecuta la venta en una sola transacción atómica cobrando la comisión.
        const broker = brokerWallet();
        const canBroker = broker && !offer.Destination && offer.Owner !== broker.classicAddress && buyerAccount !== broker.classicAddress;
        if (!canBroker) feeDrops = 0n;   // tienda propia / oferta privada / sin clave del servidor: compra directa sin comisión
        else {
            const total = (BigInt(offer.Amount) + feeDrops).toString();
            if (reuseBuyOffer) return res.json({ success: true, wallet: 'joey', brokered: true, sellOffer: offerIndex, feeDrops: feeDrops.toString(), totalDrops: total, reuseBuyOffer });
            return res.json({ success: true, wallet: 'joey', brokered: true, sellOffer: offerIndex, feeDrops: feeDrops.toString(), totalDrops: total,
                txjson: { TransactionType: 'NFTokenCreateOffer', Account: buyerAccount, Owner: offer.Owner, NFTokenID: offer.NFTokenID, Amount: total,
                    Expiration: Math.floor(Date.now() / 1000) - RIPPLE_EPOCH + BROKER_OFFER_TTL } });
        }
    }
    if (feeDrops === 0n) {
        // Nota legible en la transacción: algunas billeteras (p. ej. Joey en el teléfono) no logran leer la oferta y no muestran el precio
        const memo = req.body.wallet === 'joey' ? { Memos: [{ Memo: { MemoType: Buffer.from('aeterna/buy', 'utf8').toString('hex').toUpperCase(),
            MemoData: Buffer.from(`Aeterna Ledger: buy NFT for ${priceXrp} XRP (price fixed on-ledger by the sell offer)`, 'utf8').toString('hex').toUpperCase() } }] } : {};
        return respondTx(req, res, { TransactionType: 'NFTokenAcceptOffer', Account: buyerAccount, NFTokenSellOffer: String(offerIndex).toUpperCase(), ...memo },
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
/* Saldo DISPONIBLE: en XRPL parte del saldo queda bloqueada como reserva (1 XRP base + 0,2 XRP por cada objeto de la cuenta:
   trustlines, páginas de NFTs, ofertas…). Las billeteras muestran el saldo total, pero XRPL solo deja gastar lo que sobra.
   Antes de pedir la firma se comprueba que alcance para precio + comisión + la reserva de la oferta/página del NFT. */
let reserveCache = null;
async function networkReserves(client) {
    if (reserveCache && Date.now() - reserveCache.t < 600000) return reserveCache;
    const r = await client.request({ command: 'server_info' });
    const v = (r.result.info || {}).validated_ledger || {};
    const base = BigInt(Math.round(Number(v.reserve_base_xrp ?? 1) * 1e6)), inc = BigInt(Math.round(Number(v.reserve_inc_xrp ?? 0.2) * 1e6));
    reserveCache = { base, inc, t: Date.now() };
    return reserveCache;
}
async function expiredOffersOf(client, account) {
    const now = Math.floor(Date.now() / 1000) - RIPPLE_EPOCH, out = [];
    try {
        let marker, pages = 0;
        do {
            const r = await client.request({ command: 'account_objects', account, type: 'nft_offer', limit: 400, ledger_index: 'validated', ...(marker ? { marker } : {}) });
            for (const o of r.result.account_objects || []) if (o.Expiration && o.Expiration <= now) out.push(o.index);
            marker = r.result.marker; pages++;
        } while (marker && pages < 3);
    } catch (e) { /* sin datos: no se limpia nada */ }
    return out;
}
// Cualquier cuenta puede cancelar ofertas CADUCADAS: la cuenta broker las borra y la reserva (0,2 XRP c/u) vuelve al usuario
async function cancelExpiredOffers(client, indexes) {
    const broker = brokerWallet(); if (!broker || !indexes.length) return 0;
    try { const out = await submitSigned(client, broker, { TransactionType: 'NFTokenCancelOffer', Account: broker.classicAddress, NFTokenOffers: indexes.slice(0, 200) }); return out.code === 'tesSUCCESS' ? Math.min(indexes.length, 200) : 0; }
    catch (e) { console.warn('[broker] limpieza de ofertas caducadas:', e.message); return 0; }
}
async function spendableCheck(client, account, totalDrops, extraObjects = 1) {
    const res = await client.request({ command: 'account_info', account, ledger_index: 'validated' });
    const ad = res.result.account_data, rs = await networkReserves(client);
    let objects = Number(ad.OwnerCount || 0), cleaned = 0;
    const balance = BigInt(ad.Balance), total = BigInt(totalDrops);
    const reserveFor = n => rs.base + rs.inc * BigInt(n);
    if (balance - total < reserveFor(objects + extraObjects)) {           // ¿hay ofertas viejas caducadas ocupando reserva? se limpian y se vuelve a calcular
        const expired = await expiredOffersOf(client, account);
        if (expired.length) { cleaned = await cancelExpiredOffers(client, expired); objects = Math.max(0, objects - cleaned); }
    }
    const reserved = reserveFor(objects + extraObjects), need = total + reserved;
    const x = d => String(xrpl.dropsToXrp((d < 0n ? 0n : d).toString()));
    return { ok: balance >= need, cleaned, info: { code: 'insufficientSpendable', balance: x(balance), reserved: x(reserved), total: x(total), need: x(need), missing: x(need - balance), objects } };
}
function insufficientError(info) {
    const e = new HttpError(409, `Saldo disponible insuficiente: tienes ${info.balance} XRP, pero ${info.reserved} XRP quedan reservados por XRPL (reserva de la cuenta y sus ${info.objects} objetos). Necesitas ${info.need} XRP en total (${info.total} de la compra + reserva); te faltan ${info.missing} XRP.`);
    e.data = info; return e;
}
// Si una compra con broker falla, la oferta de compra del usuario se borra sola cuando caduca (libera su reserva de 0,2 XRP)
function scheduleOfferCleanup(index, expiration) {
    if (!index || !expiration) return;
    const wait = Math.max(5000, ((expiration + RIPPLE_EPOCH) * 1000) - Date.now() + 20000);
    if (wait > 2 * 3600000) return;
    setTimeout(() => { withClient(async client => { const o = await getOffer(client, index); if (o) await cancelExpiredOffers(client, [index]); }).catch(() => {}); }, wait).unref?.();
}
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
    const reuseIndex = HEX64.test(String((req.body && req.body.buyOffer) || '')) ? String(req.body.buyOffer).toUpperCase() : null;
    if (!isAddr(buyerAccount)) throw new HttpError(400, 'Cuenta compradora inválida.');
    if (!HEX64.test(sellOffer || '')) throw new HttpError(400, 'Índice de oferta de venta inválido.');
    if (!reuseIndex && !HEX64.test(txHash || '')) throw new HttpError(400, 'Falta el hash de la oferta de compra.');
    txHash = reuseIndex ? 'OFFER:' + reuseIndex : txHash.toUpperCase();
    const broker = brokerWallet();
    if (!broker) throw new HttpError(503, 'El servidor no tiene configurada la cuenta broker (MINTING_SECRET).');
    if (brokerInflight.has(txHash)) throw new HttpError(409, 'Esta compra ya se está procesando.');
    brokerInflight.add(txHash);
    try {
        return await withClient(async client => {
            // a) la oferta de compra del usuario, validada en el ledger (o una ya existente de un intento anterior)
            let buyIndex = reuseIndex;
            if (!buyIndex) {
            let r = null;
            for (let i = 0; i < 12 && !(r && r.validated); i++) {
                try { r = txView((await client.request({ command: 'tx', transaction: txHash })).result); } catch (e) { if (rippledError(e) !== 'txnNotFound') throw e; }
                if (!(r && r.validated)) await sleepMs(2000);
            }
            if (!(r && r.validated)) throw new HttpError(504, 'La oferta de compra aún no aparece validada. Inténtalo en unos segundos.');
            if (r.TransactionType !== 'NFTokenCreateOffer' || r.Account !== buyerAccount || !r.meta || r.meta.TransactionResult !== 'tesSUCCESS')
                throw new HttpError(400, 'La transacción no es una oferta de compra válida de esta cuenta.');
            buyIndex = r.meta.offer_id || null;
            for (const n of r.meta.AffectedNodes || []) { const c = n.CreatedNode; if (!buyIndex && c && c.LedgerEntryType === 'NFTokenOffer') buyIndex = c.LedgerIndex; }
            if (!buyIndex) throw new HttpError(400, 'No se encontró la oferta de compra creada.');
            }
            const [buy, sell] = [await getOffer(client, buyIndex), await getOffer(client, sellOffer)];
            // Idempotente: si la venta ya se ejecutó (reintento, doble envío desde la billetera, respuesta perdida por la red),
            // y el NFT ya está en la cuenta compradora, se responde como compra correcta en lugar de un error.
            const nftOf = (buy && buy.NFTokenID) || (sell && sell.NFTokenID) || (HEX64.test(String(req.body.nftokenId || '')) ? String(req.body.nftokenId).toUpperCase() : null);
            if ((!buy || !sell) && nftOf && await buyerHolds(buyerAccount, nftOf)) return res.json({ success: true, alreadyOwned: true, txHash: null, nftokenId: nftOf });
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
            if (out.code !== 'tesSUCCESS' && (out.code === 'tecNO_ENTRY' || out.code === 'tecOBJECT_NOT_FOUND') && await buyerHolds(buyerAccount, buy.NFTokenID))
                return res.json({ success: true, alreadyOwned: true, txHash: null, nftokenId: buy.NFTokenID });
            if (out.code !== 'tesSUCCESS') {
                scheduleOfferCleanup(buyIndex, buy.Expiration);
                if (out.code === 'tecINSUFFICIENT_FUNDS' || out.code === 'tecINSUFFICIENT_RESERVE') {
                    const chk = await spendableCheck(client, buyerAccount, buy.Amount, 0).catch(() => null);
                    if (chk && !chk.ok) { const e = insufficientError(chk.info); e.message = 'No se movió nada. ' + e.message; throw e; }
                }
                throw new HttpError(409, `XRPL rechazó la venta (${out.code}). No se movió nada; tu oferta de compra se borra sola en unos minutos.`);
            }
            // d) reenviar la comisión a la tesorería (si es otra cuenta)
            let forwarded = null;
            if (fee > 0n && isAddr(TREASURY_ADDRESS) && TREASURY_ADDRESS !== broker.classicAddress) {
                try { const f = await submitSigned(client, broker, { TransactionType: 'Payment', Account: broker.classicAddress, Destination: TREASURY_ADDRESS, Amount: fee.toString(),
                    Memos: [{ Memo: { MemoType: Buffer.from('aeterna/fee', 'utf8').toString('hex').toUpperCase(), MemoData: Buffer.from(out.hash, 'utf8').toString('hex').toUpperCase() } }] });
                    forwarded = f.code === 'tesSUCCESS' ? f.hash : null; if (!forwarded) console.warn('[broker] reenvío de comisión:', f.code); }
                catch (e) { console.warn('[broker] reenvío de comisión falló:', e.message); }
            }
            trackTx(out.hash).catch(() => {});
            histCache.delete(String(buy.NFTokenID).toUpperCase());
            ownedCache.delete(buyerAccount);
            res.json({ success: true, txHash: out.hash, nftokenId: buy.NFTokenID, feeDrops: fee.toString(), forwarded });
        });
    } finally { brokerInflight.delete(txHash); }
}));

/* ---------- 5c. ALCHEMY DE LA COMUNIDAD (recetas de usuarios, premio SIN CUSTODIA) ----------
   · El creador elige 2–5 NFTs de SU colección como ingredientes y un NFT premio que ya tiene en su billetera.
   · Autoriza el premio con una oferta de venta por 0 XRP cuyo Destination es la cuenta broker de la plataforma:
     el NFT sigue en su billetera y solo la plataforma puede entregarlo (XRPL: ofertas de venta a 0 XRP con Destination).
   · Revisión del administrador (por notificación push de Xaman, o en el panel) → el creador paga (15 XRP) → se publica.
   · Al ganar, el ganador firma una oferta de compra de 1 drop (XRPL no admite compras a 0) y el servidor junta ambas
     ofertas en modo broker: el NFT pasa directo del creador al ganador.
   Todo queda inactivo mientras Alchemy esté apagado. */
const ALU_MEMO_TYPE = Buffer.from('aeterna/alchemy-recipe', 'utf8').toString('hex').toUpperCase();
const ALU_MAX_ACTIVE = 2, ALU_MAX_DAYS = 30, ALU_CREDIT_DAYS = 7, ALU_PUSH_DAYS = 29;
const pendingAlu = new Map();                 // uuid de Xaman -> acción de receta de usuario pendiente de firma
const aluPayInflight = new Set();
setInterval(() => { const now = Date.now(); for (const [k, v] of pendingAlu) if (now - v.ts > 15 * 60 * 1000) pendingAlu.delete(k); }, 5 * 60 * 1000).unref();
const aluCfg = () => { const c = AL().cfg; if (c.userApproval === undefined) c.userApproval = true; if (!(Number(c.userPrice) > 0)) c.userPrice = Number(process.env.ALCHEMY_RECIPE_XRP || 15); return c; };
const aluDrops = () => xrpl.xrpToDrops(String(aluCfg().userPrice));
const nftIssuer = id => { try { return xrpl.encodeAccountID(Buffer.from(String(id).slice(8, 48), 'hex')); } catch (e) { return null; } };
const nftFlagsOf = id => parseInt(String(id).slice(0, 4), 16) || 0;
const isUserRecipe = r => !!r && r.kind === 'user';
function aluNeedEnabled() { if (!AL().cfg.enabled) throw new HttpError(409, 'Alchemy no está disponible ahora.'); }
function aluBroker() { const b = brokerWallet(); if (!b) throw new HttpError(503, 'La plataforma no tiene configurada la cuenta broker (MINTING_SECRET).'); return b; }
const aluPaymentTx = account => ({ TransactionType: 'Payment', Account: account, Destination: TREASURY_ADDRESS, Amount: aluDrops(),
    Memos: [{ Memo: { MemoType: ALU_MEMO_TYPE, MemoData: Buffer.from('recipe', 'utf8').toString('hex').toUpperCase() } }] });
function isAluPayment(tx, account) {
    return !!tx && tx.TransactionType === 'Payment' && tx.Account === account && tx.Destination === TREASURY_ADDRESS && typeof tx.Amount === 'string'
        && BigInt(tx.Amount) >= BigInt(aluDrops()) && tx.meta && typeof tx.meta === 'object' && tx.meta.TransactionResult === 'tesSUCCESS'
        && (tx.Memos || []).some(m => m && m.Memo && String(m.Memo.MemoType || '').toUpperCase() === ALU_MEMO_TYPE)
        && Number.isFinite(Number(tx.date)) && (Date.now() / 1000 - (Number(tx.date) + RIPPLE_EPOCH)) < ALU_CREDIT_DAYS * 86400;
}
async function verifyAluPayment(account, hash) {
    const bad = m => new HttpError(402, m || 'No se pudo verificar el pago de la receta en el ledger.');
    if (typeof hash !== 'string' || !HEX64.test(hash)) throw bad('Falta el hash del pago.');
    hash = hash.toUpperCase();
    const d = AL(); d.paid = d.paid || {};
    if (d.paid[hash] || aluPayInflight.has(hash)) throw bad('Este pago ya se usó.');
    aluPayInflight.add(hash);
    try {
        for (let i = 0; i < 10; i++) {
            let r = null;
            try { r = txView(await withClient(async client => (await client.request({ command: 'tx', transaction: hash })).result)); }
            catch (e) { if (rippledError(e) !== 'txnNotFound') throw bad('No se pudo consultar el ledger. Inténtalo de nuevo en unos segundos: el pago no se pierde.'); }
            if (r && r.validated) { if (!isAluPayment(r, account)) throw bad(); return hash; }
            await sleepMs(2000);
        }
        throw bad('El pago aún no aparece validado. Si ya pagaste, vuelve a intentarlo en unos segundos: el pago no se pierde.');
    } finally { aluPayInflight.delete(hash); }
}
async function findAluCredit(account) {          // pago de receta ya hecho y aún sin usar (p. ej. si falló la verificación)
    if (!isAddr(TREASURY_ADDRESS)) return null;
    const d = AL(); d.paid = d.paid || {};
    try {
        const r = await withClient(async client => (await client.request({ command: 'account_tx', account, limit: 200, forward: false })).result);
        for (const e of r.transactions || []) { const tx = txView(e); if (tx && tx.hash && !d.paid[tx.hash] && !aluPayInflight.has(tx.hash) && e.validated !== false && isAluPayment(tx, account)) return tx.hash; }
    } catch (e) { console.warn('[alchemy-user] búsqueda de pago previo:', e.message); }
    return null;
}
// Oferta de 0 XRP del creador hacia la cuenta broker para ese NFT (la busca en el ledger)
function isPrizeOffer(o, owner, nftId, broker) {
    return !!o && (o.Flags & 1) === 1 && o.Owner === owner && o.Amount === '0' && o.Destination === broker && String(o.NFTokenID).toUpperCase() === nftId && !isExpired(o.Expiration);
}
async function findPrizeOffer(owner, nftId) {
    const broker = aluBroker().classicAddress;
    return withClient(async client => {
        const offers = await getSellOffers(client, nftId);
        const o = offers.find(x => isPrizeOffer({ ...x, Owner: x.owner, Amount: x.amount, Destination: x.destination, Flags: x.flags, NFTokenID: nftId, Expiration: x.expiration }, owner, nftId, broker));
        return o ? String(o.nft_offer_index).toUpperCase() : null;
    });
}
const prizeCache = new Map();                   // recipeId -> { t, ok, reason }
async function checkPrize(r, fresh) {
    const c = prizeCache.get(r.id);
    if (!fresh && c && Date.now() - c.t < 60000) return c;
    let out = { ok: false, reason: 'offer' };
    try {
        const broker = aluBroker().classicAddress;
        const o = await withClient(client => getOffer(client, r.prize.sellOffer));
        out = isPrizeOffer(o, r.owner, r.prize.nftokenId, broker) ? { ok: true } : { ok: false, reason: o ? 'changed' : 'offer' };
    } catch (e) { out = { ok: !!(c && c.ok), reason: 'network' }; }      // si el ledger no responde, se conserva el último resultado
    out.t = Date.now(); prizeCache.set(r.id, out);
    return out;
}
// Vigilancia del premio de las recetas de usuarios publicadas:
//  · si el creador cancela la oferta de 0 XRP (o vende / transfiere el NFT), la receta pasa a "premio no disponible" al instante
//    y deja de aparecer como abierta, para que nadie compre ingredientes buscando un premio que ya no existe;
//  · si el creador vuelve a autorizar el premio (nueva oferta de 0 XRP), la receta se reactiva sola.
const ALU_PRIZE_WATCH_MS = Math.max(30000, parseInt(process.env.ALU_PRIZE_WATCH_MS || '120000', 10) || 120000);
const aluWatchable = r => isUserRecipe(r) && r.publishedAt && !r.withdrawn && !claimFor(r.id) && !(r.end && Date.now() > r.end);
async function aluPrizeRecheck(r) {
    if (!r.prizeLost) {
        const pz = await checkPrize(r, true);
        if (!pz.ok && pz.reason !== 'network') { r.prizeLost = true; r.prizeLostAt = Date.now(); alchemyStore.save(); console.log('[alchemy-user] premio no disponible:', r.id, pz.reason); }
        return { ok: !r.prizeLost, restored: false };
    }
    let idx = null;
    try { idx = await findPrizeOffer(r.owner, r.prize.nftokenId); } catch (e) { return { ok: false, restored: false, network: true }; }
    if (!idx) return { ok: false, restored: false };
    r.prize.sellOffer = idx; r.prizeLost = false; r.prizeRestoredAt = Date.now(); delete r.prizeLostAt;
    prizeCache.delete(r.id); alchemyStore.save();
    console.log('[alchemy-user] premio reautorizado, receta reactivada:', r.id);
    return { ok: true, restored: true };
}
let aluWatchBusy = false;
setInterval(async () => {
    if (aluWatchBusy || !alchemyStore.data || !alchemyStore.data.recipes) return;
    try { aluBroker(); } catch (e) { return; }
    aluWatchBusy = true;
    try { for (const r of Object.values(alchemyStore.data.recipes)) if (aluWatchable(r)) { try { await aluPrizeRecheck(r); } catch (e) { /* siguiente */ } } }
    finally { aluWatchBusy = false; }
}, ALU_PRIZE_WATCH_MS).unref();
function aluActiveCount(owner) {
    return Object.values(AL().recipes).filter(r => isUserRecipe(r) && r.owner === owner && !r.withdrawn && r.review !== 'rejected'
        && !claimFor(r.id) && !(r.publishedAt && r.end && Date.now() > r.end)).length;
}
function parseUserRecipe(body, account) {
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
    if (ing.some(x => nftIssuer(x) !== account)) throw new HttpError(400, 'Los ingredientes deben ser NFTs de tus propias colecciones (emitidos por tu cuenta).');
    const prize = String(body.prizeNftId || '').trim().toUpperCase();
    if (!HEX64.test(prize)) throw new HttpError(400, 'Falta el NFTokenID del premio.');
    if (ing.includes(prize)) throw new HttpError(400, 'El premio no puede ser también un ingrediente.');
    if (!(nftFlagsOf(prize) & 8) && nftIssuer(prize) !== account) throw new HttpError(400, 'Ese NFT no es transferible: no puede entregarse como premio.');
    const days = Math.round(Number(body.days || 7));
    if (!Number.isInteger(days) || days < 1 || days > ALU_MAX_DAYS) throw new HttpError(400, `La duración debe ser de 1 a ${ALU_MAX_DAYS} días.`);
    return { name, teaser, ingredients: ing, prizeNftId: prize, days };
}
async function applyAluSubmit(account, f) {
    aluNeedEnabled();
    if (account === aluBroker().classicAddress) throw new HttpError(409, 'La cuenta oficial publica recetas oficiales desde el panel de Admin.');
    const d = AL();
    if (aluActiveCount(account) >= ALU_MAX_ACTIVE) throw new HttpError(409, `Puedes tener como máximo ${ALU_MAX_ACTIVE} recetas activas o en revisión.`);
    if (Object.values(d.recipes).some(r => isUserRecipe(r) && !r.withdrawn && r.review !== 'rejected' && !claimFor(r.id) && r.prize.nftokenId === f.prizeNftId)) throw new HttpError(409, 'Ese NFT ya es el premio de otra receta.');
    const owned = await ownedNftIds(account, true);
    if (!owned.has(f.prizeNftId)) throw new HttpError(409, 'El NFT premio no está en tu billetera.');
    const sellOffer = await findPrizeOffer(account, f.prizeNftId);
    if (!sellOffer) throw new HttpError(409, 'Falta autorizar el premio: firma primero la oferta de 0 XRP hacia la plataforma.');
    if (Object.keys(d.recipes).length >= 500) throw new HttpError(503, 'Demasiadas recetas.');
    const approval = aluCfg().userApproval && !isAdminAccount(account);   // la receta de una cuenta admin no necesita revisión
    const r = { id: crypto.randomBytes(6).toString('hex'), kind: 'user', owner: account, name: f.name, teaser: f.teaser, ingredients: f.ingredients,
        prize: { nftokenId: f.prizeNftId, sellOffer }, days: f.days, review: approval ? 'pending' : 'approved', reviewedAt: approval ? null : Date.now(),
        active: false, start: null, end: null, createdAt: Date.now() };
    d.recipes[r.id] = r; alchemyStore.save();
    if (approval) notifyAdminReview(r).catch(e => console.warn('[alchemy-user] aviso al admin:', e.message));
    return r;
}
function publishAlu(r, paidTx) {
    const d = AL(); d.paid = d.paid || {};
    d.paid[paidTx] = r.id;
    const now = Date.now();
    Object.assign(r, { paidTx, publishedAt: now, start: now, end: now + r.days * 86400000, active: true });
    alchemyStore.save();
}
function aluOwnerView(r) {
    const c = claimFor(r.id);
    return { id: r.id, name: r.name, teaser: r.teaser, ingredients: r.ingredients, prizeNftId: r.prize.nftokenId, days: r.days, review: r.review, reviewNote: r.reviewNote || '',
        published: !!r.publishedAt, withdrawn: !!r.withdrawn, status: recipeState(r), start: r.start, end: r.end, createdAt: r.createdAt, prizeLost: !!r.prizeLost,
        winner: c && c.state === 'minted' ? c.account : null };
}
// Acciones del creador que necesitan su firma (Xaman: SignIn · Joey: prueba de propiedad)
async function aluSigned(req, res, kind, payloadFn, apply) {
    const account = req.body.account;
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    aluNeedEnabled();
    const purpose = `alu-${kind}:${req.params.id || 'new'}`;
    if (req.body.wallet === 'joey') {
        if (!req.body.proof) return res.json({ success: true, wallet: 'joey', needProof: true, purpose });
        await verifyWalletProof(account, purpose, req.body.proof);
        return res.json({ success: true, ...(await apply(account)) });
    }
    const created = await createPayload({ TransactionType: 'SignIn' }, 'Aeterna Ledger: Alchemy recipe', { signer: account });
    pendingAlu.set(created.uuid, { ...payloadFn(account), account, ts: Date.now() });
    res.json({ success: true, ...created });
}
async function applyPendingAlu(p, account, info) {
    if (p.account !== account) throw new Error('La cuenta firmante no coincide.');
    if (p.kind === 'submit') return { aluRecipeId: (await applyAluSubmit(account, p.fields)).id };
    const r = AL().recipes[p.id];
    if (!isUserRecipe(r) || r.owner !== account) throw new Error('Receta no encontrada.');
    if (p.kind === 'cancel') return aluCancel(r);
    if (p.kind === 'publish') {
        if (r.publishedAt) return { aluRecipeId: r.id, aluPublished: true };
        const hash = p.pay ? await verifyAluPayment(account, info.response.txid) : await verifyAluPayment(account, p.creditTx);
        publishAlu(r, hash); return { aluRecipeId: r.id, aluPublished: true };
    }
    throw new Error('Acción desconocida.');
}
function aluCancel(r) {
    const busy = Object.values(AL().claims).find(c => c.recipeId === r.id && (c.state === 'processing' || c.state === 'unknown' || c.state === 'minted'));
    if (busy) throw new HttpError(409, 'Esta receta ya tiene un reclamo: no se puede retirar.');
    r.withdrawn = true; r.active = false; alchemyStore.save();
    return { aluRecipeId: r.id, aluWithdrawn: true };
}

// --- Público: configuración para el formulario
app.get('/api/alchemy/user/config', rateLimit(120), wrap(async (req, res) => {
    const d = AL(), b = brokerWallet();
    res.json({ success: true, enabled: !!d.cfg.enabled && !!b, priceXrp: aluCfg().userPrice, approval: !!aluCfg().userApproval, broker: b ? b.classicAddress : null, maxActive: ALU_MAX_ACTIVE, maxDays: ALU_MAX_DAYS }); }));
// --- Mis recetas (creador)
app.get('/api/alchemy/user/mine/:address', rateLimit(120), wrap(async (req, res) => {
    if (!isAddr(req.params.address)) throw new HttpError(400, 'Dirección inválida.');
    const list = Object.values(AL().recipes).filter(r => isUserRecipe(r) && r.owner === req.params.address).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50).map(aluOwnerView);
    res.json({ success: true, recipes: list });
}));
// --- Paso 1: autorizar el premio (oferta de venta por 0 XRP solo para la cuenta broker)
app.post('/api/alchemy/user/prize-offer', rateLimit(120), wrap(async (req, res) => {
    aluNeedEnabled();
    const account = req.body.account, nftId = String(req.body.nftokenId || '').trim().toUpperCase();
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    if (!HEX64.test(nftId)) throw new HttpError(400, 'NFTokenID inválido.');
    if (!(nftFlagsOf(nftId) & 8) && nftIssuer(nftId) !== account) throw new HttpError(400, 'Ese NFT no es transferible: no puede entregarse como premio.');
    const owned = await ownedNftIds(account, true);
    if (!owned.has(nftId)) throw new HttpError(409, 'Ese NFT no está en tu billetera.');
    const existing = await findPrizeOffer(account, nftId);
    if (existing) return res.json({ success: true, already: true, sellOffer: existing });
    const broker = aluBroker().classicAddress;
    await respondTx(req, res, { TransactionType: 'NFTokenCreateOffer', Account: account, NFTokenID: nftId, Amount: '0', Flags: 1, Destination: broker },
        'Aeterna Ledger: authorize Alchemy prize (0 XRP, only the platform can deliver it)');
}));
// --- Comprobar / reactivar el premio de una receta propia (tras volver a autorizarlo)
app.post('/api/alchemy/user/:id/prize-check', rateLimit(60), wrap(async (req, res) => {
    aluNeedEnabled();
    const r = AL().recipes[req.params.id];
    if (!isUserRecipe(r) || r.owner !== req.body.account) throw new HttpError(404, 'Receta no encontrada.');
    if (!aluWatchable(r)) return res.json({ success: true, ok: !r.prizeLost, restored: false, recipe: aluOwnerView(r) });
    const out = await aluPrizeRecheck(r);
    res.json({ success: true, ...out, recipe: aluOwnerView(r) });
}));
// --- Paso 2: enviar la receta (firma del creador)
app.post('/api/alchemy/user/submit', rateLimit(120), wrap(async (req, res) => {
    const fields = parseUserRecipe(req.body, req.body.account);
    await aluSigned(req, res, 'submit', () => ({ kind: 'submit', fields }), async account => ({ aluRecipeId: (await applyAluSubmit(account, fields)).id }));
}));
// --- Retirar una receta propia (sin reembolso si ya estaba publicada)
app.post('/api/alchemy/user/:id/cancel', rateLimit(120), wrap(async (req, res) => {
    const r = AL().recipes[req.params.id];
    if (!isUserRecipe(r) || r.owner !== req.body.account) throw new HttpError(404, 'Receta no encontrada.');
    await aluSigned(req, res, 'cancel', () => ({ kind: 'cancel', id: r.id }), async () => aluCancel(r));
}));
// --- Paso 3: pagar y publicar (solo recetas aprobadas). El pago desde la cuenta del creador es su propia prueba de identidad.
app.post('/api/alchemy/user/:id/publish', rateLimit(120), wrap(async (req, res) => {
    aluNeedEnabled();
    const account = req.body.account, r = AL().recipes[req.params.id];
    if (!isAddr(account) || !isUserRecipe(r) || r.owner !== account) throw new HttpError(404, 'Receta no encontrada.');
    if (r.withdrawn) throw new HttpError(409, 'Esta receta fue retirada.');
    if (r.publishedAt) return res.json({ success: true, aluRecipeId: r.id, aluPublished: true });
    if (r.review !== 'approved') throw new HttpError(409, r.review === 'rejected' ? 'Esta receta fue rechazada.' : 'Esta receta aún está en revisión.');
    if (!isAddr(TREASURY_ADDRESS)) throw new HttpError(503, 'Falta TREASURY_ADDRESS en el servidor.');
    const pz = await checkPrize(r, true);
    if (!pz.ok) throw new HttpError(409, 'El premio ya no está autorizado (se canceló la oferta de 0 XRP o el NFT cambió de dueño). Retira la receta y créala de nuevo.');
    if (isAdminAccount(account)) { publishAlu(r, 'ADMIN-FREE:' + r.id); console.log('[alchemy-user] publicada sin pago (cuenta admin):', r.id); return res.json({ success: true, aluRecipeId: r.id, aluPublished: true, free: true }); }
    if (req.body.wallet === 'joey') {
        let hash;
        if (req.body.payTx) hash = await verifyAluPayment(account, req.body.payTx);
        else {
            const credit = await findAluCredit(account);
            if (!credit) return res.json({ success: true, wallet: 'joey', needPayment: true, priceXrp: aluCfg().userPrice, txjson: aluPaymentTx(account) });
            hash = await verifyAluPayment(account, credit);          // pago previo sin usar: el pago mismo identifica al creador
        }
        publishAlu(r, hash);
        return res.json({ success: true, aluRecipeId: r.id, aluPublished: true });
    }
    const creditTx = await findAluCredit(account);
    const created = creditTx
        ? await createPayload({ TransactionType: 'SignIn' }, 'Aeterna Ledger: publish Alchemy recipe (earlier payment)', { signer: account })
        : await createPayload(aluPaymentTx(account), `Aeterna Ledger: publish Alchemy recipe (${aluCfg().userPrice} XRP)`, { signer: account });
    pendingAlu.set(created.uuid, { kind: 'publish', id: r.id, account, pay: !creditTx, creditTx, ts: Date.now() });
    res.json({ success: true, ...created, ...(creditTx ? { credit: true } : {}) });
}));
// --- Reclamo con Joey: el ganador ya firmó la oferta de compra de 1 drop; se registra y se entrega por broker
app.post('/api/alchemy/claim/settle', rateLimit(120), wrap(async (req, res) => {
    const { account, recipeId, txHash } = req.body || {};
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    if (!HEX64.test(String(txHash || ''))) throw new HttpError(400, 'Falta el hash de la oferta de compra.');
    const r = AL().recipes[recipeId];
    if (!isUserRecipe(r)) throw new HttpError(404, 'Receta no encontrada.');
    if (account === aluBroker().classicAddress || account === r.owner) throw new HttpError(409, 'Esta cuenta no puede ganar esta receta.');
    res.json({ success: true, claimId: startAlchemyClaim(account, r.id, { buyTx: String(txHash).toUpperCase() }) });
}));
// Entrega de un premio de la comunidad (modo broker). Se llama desde processAlchemyClaim.
async function processUserClaim(c, r, release) {
    const d = AL();
    let tx = null;
    for (let i = 0; i < 12 && !(tx && tx.validated); i++) {
        try { tx = txView(await withClient(async client => (await client.request({ command: 'tx', transaction: c.buyTx })).result)); }
        catch (e) { if (rippledError(e) !== 'txnNotFound') throw e; }
        if (!(tx && tx.validated)) await sleepMs(ALCHEMY_POLL_MS / 2.5);
    }
    if (!(tx && tx.validated)) return release('delivery', 'la oferta de compra no apareció validada');
    if (tx.TransactionType !== 'NFTokenCreateOffer' || tx.Account !== c.account || !tx.meta || tx.meta.TransactionResult !== 'tesSUCCESS'
        || String(tx.NFTokenID || '').toUpperCase() !== r.prize.nftokenId || tx.Owner !== r.owner || ((tx.Flags || 0) & 1)) return release('delivery', 'la transacción no es la oferta de compra del premio');
    let buyIndex = tx.meta.offer_id || null;
    for (const n of tx.meta.AffectedNodes || []) { const cn = n.CreatedNode; if (!buyIndex && cn && cn.LedgerEntryType === 'NFTokenOffer') buyIndex = cn.LedgerIndex; }
    if (!buyIndex) return release('delivery', 'no se encontró la oferta de compra');
    const owned = await ownedNftIds(c.account, true);
    if (r.ingredients.some(n => !owned.has(n))) return release('missing', 'faltan ingredientes en la billetera');
    const pz = await checkPrize(r, true);
    if (!pz.ok) { r.prizeLost = pz.reason !== 'network'; alchemyStore.save(); return release('prize', 'premio no disponible: ' + pz.reason); }
    const broker = aluBroker();
    const out = await withClient(client => submitSigned(client, broker, { TransactionType: 'NFTokenAcceptOffer', Account: broker.classicAddress,
        NFTokenSellOffer: r.prize.sellOffer, NFTokenBuyOffer: String(buyIndex).toUpperCase() }));
    if (out.code !== 'tesSUCCESS') {
        if (/^tec(NO_PERMISSION|OBJECT_NOT_FOUND|NFTOKEN_BUY_SELL_MISMATCH)$/.test(out.code || '')) { r.prizeLost = true; alchemyStore.save(); }
        return release('delivery', 'XRPL: ' + out.code);
    }
    Object.assign(c, { state: 'minted', delivered: true, nftokenId: r.prize.nftokenId, from: r.owner, txHash: out.hash, mintedAt: Date.now() });
    prizeCache.delete(r.id);
    alchemyStore.save();
}

/* ----- Aviso al administrador por notificación push de Xaman (user_token) -----
   Xaman entrega un user_token cada vez que el administrador firma algo en la web (vale 30 días desde la última firma).
   Firmar la notificación = aprobar · Rechazarla en Xaman = rechazar. */
function rememberAdminToken(account, info) {
    const tok = info && info.application && info.application.issued_user_token;
    if (!tok || !isAdminAccount(account)) return;
    const d = AL();
    if (!d.adminPush || d.adminPush.token !== tok || Date.now() - (d.adminPush.ts || 0) > 3600000) { d.adminPush = { token: tok, account, ts: Date.now() }; alchemyStore.save(); }
}
const adminPushActive = () => { const p = AL().adminPush; return !!(p && p.token && Date.now() - (p.ts || 0) < ALU_PUSH_DAYS * 86400000); };
/* Aviso por Telegram (gratis, no depende de Xaman). Variables en Render: TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID.
   Solo se ENVÍA (nunca se leen mensajes ni se aceptan órdenes por Telegram): aprobar/rechazar sigue siendo firmando con Xaman o en el panel. */
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim(), TG_CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim();
const telegramReady = () => !!(TG_TOKEN && TG_CHAT);
async function notifyTelegram(r, test, link) {
    if (!telegramReady()) return { sent: false, reason: 'not-configured' };
    const text = test ? '🧪 Aeterna Ledger: test notification. Telegram alerts work ✅'
        : `⚗️ New Alchemy recipe to review\n\n"${String(r.name || '').slice(0, 80)}"\nby ${r.owner.slice(0, 6)}…${r.owner.slice(-4)}\n\nSign in Xaman = approve · Reject = decline. Or review it in the Admin panel.`;
    const buttons = [];
    if (link) buttons.push([{ text: '✍️ Open in Xaman', url: link }]);
    buttons.push([{ text: '🛠 Admin panel', url: SHARE_SITE_URL }]);
    try {
        const resp = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true, reply_markup: { inline_keyboard: buttons } }), signal: AbortSignal.timeout(8000) });
        const j = await resp.json().catch(() => ({}));
        if (!j.ok) { console.warn('[alchemy-user] Telegram rechazó el aviso:', j.description || resp.status); return { sent: false, reason: String(j.description || resp.status).slice(0, 120) }; }
        return { sent: true };
    } catch (e) { console.warn('[alchemy-user] Telegram no respondió:', e.message); return { sent: false, reason: 'network' }; }
}
/* Aviso por ntfy (gratis, sin cuenta ni teléfono): app "ntfy" en Android/iPhone suscrita a un tema secreto.
   Variable en Render: NTFY_TOPIC (nombre largo y difícil de adivinar: funciona como contraseña). Opcional NTFY_SERVER (por defecto https://ntfy.sh). */
const NTFY_TOPIC = (process.env.NTFY_TOPIC || '').trim(), NTFY_SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').trim().replace(/\/+$/, '');
const ntfyReady = () => /^[A-Za-z0-9_-]{12,64}$/.test(NTFY_TOPIC);
async function notifyNtfy(r, test, link) {
    if (!ntfyReady()) return { sent: false, reason: NTFY_TOPIC ? 'bad-topic' : 'not-configured' };
    const actions = [];
    if (link) actions.push({ action: 'view', label: 'Open in Xaman', url: link, clear: true });
    actions.push({ action: 'view', label: 'Admin panel', url: SHARE_SITE_URL });
    const body = test
        ? { topic: NTFY_TOPIC, title: 'Aeterna Ledger', message: 'Test notification. ntfy alerts work ✅', tags: ['test_tube'], actions }
        : { topic: NTFY_TOPIC, title: 'New Alchemy recipe to review', message: `"${String(r.name || '').slice(0, 80)}" by ${r.owner.slice(0, 6)}…${r.owner.slice(-4)}\nSign in Xaman = approve · Reject = decline`, tags: ['alembic'], priority: 4, click: link || SHARE_SITE_URL, actions };
    try {
        const resp = await fetch(NTFY_SERVER + '/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
        if (!resp.ok) { const t = await resp.text().catch(() => ''); console.warn('[alchemy-user] ntfy rechazó el aviso:', resp.status, t.slice(0, 200)); return { sent: false, reason: 'HTTP ' + resp.status }; }
        return { sent: true };
    } catch (e) { console.warn('[alchemy-user] ntfy no respondió:', e.message); return { sent: false, reason: 'network' }; }
}
async function adminNotify(title, message) {
    const jobs = [];
    if (ntfyReady()) jobs.push(fetch(NTFY_SERVER + '/', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ topic: NTFY_TOPIC, title, message, tags: ['bell'], click: SHARE_SITE_URL, actions: [{ action: 'view', label: 'Admin panel', url: SHARE_SITE_URL }] }) }).catch(e => console.warn('[notify] ntfy:', e.message)));
    if (telegramReady()) jobs.push(fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ chat_id: TG_CHAT, text: title + '\n\n' + message, disable_web_page_preview: true }) }).catch(e => console.warn('[notify] telegram:', e.message)));
    await Promise.all(jobs);
}
async function notifyAdminReview(r, test) {
    let xa;
    if (!adminPushActive()) xa = { pushed: false, reason: 'token' };
    else xa = await notifyXaman(r, test).catch(e => ({ pushed: false, error: e.message }));
    const [telegram, ntfy] = await Promise.all([notifyTelegram(r, test, xa.link || null), notifyNtfy(r, test, xa.link || null)]);
    return { ...xa, telegram, ntfy };
}
async function notifyXaman(r, test) {
    const d = AL();
    const label = test ? 'Aeterna Ledger: test notification (sign or reject, nothing changes)' : `Alchemy: approve "${r.name}" by ${r.owner.slice(0, 6)}…${r.owner.slice(-4)}? Sign = approve · Reject = decline`;
    // Solo campos documentados por Xaman (sin 'signer'): quién firmó se comprueba después en el servidor (isAdminAccount)
    // Dos formas de solicitud: 'SignIn' (por defecto) y un AccountSet vacío que NUNCA se envía al ledger (submit: false).
    // Si Xaman no avisa con una, la prueba intenta la otra y recuerda la que sí llega al teléfono (d.pushKind).
    const mk = kind => xumm.payload.create(kind === 'AccountSet'
        ? { txjson: { TransactionType: 'AccountSet' }, user_token: d.adminPush.token, options: { expire: 1440, submit: false }, custom_meta: { instruction: (label + ' — nothing is sent to the ledger').slice(0, 200) } }
        : { txjson: { TransactionType: 'SignIn' }, user_token: d.adminPush.token, options: { expire: 1440 }, custom_meta: { instruction: label.slice(0, 200) } }, true);
    const firstKind = d.pushKind === 'AccountSet' ? 'AccountSet' : 'SignIn';
    let created = await mk(firstKind);
    const tried = [{ kind: firstKind, pushed: !!(created && created.pushed) }];
    if (test && created && created.uuid && !created.pushed) {
        const other = firstKind === 'SignIn' ? 'AccountSet' : 'SignIn';
        const second = await mk(other).catch(() => null);
        tried.push({ kind: other, pushed: !!(second && second.pushed) });
        if (second && second.uuid && second.pushed) { created = second; d.pushKind = other; alchemyStore.save(); }
    }
    if (!created || !created.uuid) {
        const msg = (created && created.error && (created.error.reference || created.error.message || created.error.code)) || 'sin respuesta';
        console.warn('[alchemy-user] Xaman rechazó la notificación:', JSON.stringify(created && created.error || created));
        throw new Error('Xaman no creó la notificación (' + msg + ').');
    }
    const pushAccount = d.adminPush.account || null, pushTs = d.adminPush.ts ? new Date(d.adminPush.ts).toISOString() : null;
    console.log('[alchemy-user] prueba/aviso Xaman · pushed:', !!created.pushed, '· cuenta:', pushAccount, '· versión:', SERVER_VERSION);
    let tokenInfo = null;
    if (!created.pushed) {                                   // Xaman no envió el aviso: se le pregunta si el permiso guardado sigue activo
        try { tokenInfo = await xumm.verifyUserToken(d.adminPush.token); } catch (e) { tokenInfo = null; }
        console.warn('[alchemy-user] Xaman no entregó la notificación push (pushed: false). Permiso:', JSON.stringify(tokenInfo), '· cuenta:', d.adminPush.account, '· guardado:', new Date(d.adminPush.ts).toISOString());
        if (tokenInfo && tokenInfo.active === false) { d.adminPush = null; alchemyStore.save(); }   // solo se descarta si Xaman confirma que caducó
    }
    if (!test) { d.reviewPush = d.reviewPush || {}; d.reviewPush[created.uuid] = r.id; r.lastPushAt = Date.now(); alchemyStore.save(); }
    return { pushed: !!created.pushed, uuid: created.uuid, link: (created.next && created.next.always) || null,
        token: tokenInfo ? { active: !!tokenInfo.active, expires: tokenInfo.expires || null } : null,
        diag: { version: SERVER_VERSION, account: pushAccount, savedAt: pushTs, verified: tokenInfo ? (tokenInfo.active ? 'active' : 'inactive') : (created.pushed ? 'n/a' : 'unknown'), tried: tried.map(t => t.kind + ':' + (t.pushed ? 'push' : 'no')).join(',') } };
}
function reviewAlu(r, decision, note, by) {
    if (!isUserRecipe(r)) throw new HttpError(404, 'Receta no encontrada.');
    if (r.review !== 'pending') return r;
    r.review = decision === 'approve' ? 'approved' : 'rejected';
    r.reviewNote = String(note || '').slice(0, 200); r.reviewedAt = Date.now(); r.reviewedBy = by || 'admin';
    alchemyStore.save();
    return r;
}
let reviewPollBusy = false;
setInterval(async () => {                    // revisa las notificaciones enviadas al administrador
    if (reviewPollBusy) return;
    const d = alchemyStore.data; if (!d || !d.reviewPush || !Object.keys(d.reviewPush).length) return;
    reviewPollBusy = true;
    try {
        for (const [uuid, rid] of Object.entries(d.reviewPush)) {
            const r = d.recipes && d.recipes[rid];
            if (!r || r.review !== 'pending') { delete d.reviewPush[uuid]; continue; }
            let info = null; try { info = await xumm.payload.get(uuid); } catch (e) { continue; }
            if (!info || !info.meta) continue;
            const m = info.meta;
            if (m.signed) { delete d.reviewPush[uuid]; if (isAdminAccount(info.response.account)) { rememberAdminToken(info.response.account, info); reviewAlu(r, 'approve', '', 'xaman'); } }
            else if (m.expired) { delete d.reviewPush[uuid]; if (Date.now() - (r.lastPushAt || 0) > 20 * 3600000) notifyAdminReview(r).catch(() => {}); }   // sin respuesta: se recuerda al día siguiente
            else if (m.cancelled || m.resolved) { delete d.reviewPush[uuid]; reviewAlu(r, 'reject', '', 'xaman'); }
        }
        alchemyStore.save();
    } finally { reviewPollBusy = false; }
}, parseInt(process.env.ALCHEMY_REVIEW_POLL_MS || '45000', 10)).unref();

// --- Administración
app.post('/api/admin/alchemy/user-config', rateLimit(120), wrap(async (req, res) => {
    needAdmin(req);
    const c = aluCfg();
    if (req.body.approval !== undefined) c.userApproval = !!req.body.approval;
    if (req.body.priceXrp !== undefined) { const p = Number(req.body.priceXrp); if (!Number.isFinite(p) || p < 1 || p > 10000) throw new HttpError(400, 'Precio inválido (1–10000 XRP).'); c.userPrice = Math.round(p * 1e6) / 1e6; }
    alchemyStore.save();
    res.json({ success: true, approval: c.userApproval, priceXrp: c.userPrice });
}));
app.post('/api/admin/alchemy/user/:id/review', rateLimit(120), wrap(async (req, res) => {
    needAdmin(req);
    const r = AL().recipes[req.params.id];
    if (!['approve', 'reject'].includes(req.body.decision)) throw new HttpError(400, 'Decisión inválida.');
    reviewAlu(r, req.body.decision, req.body.note, 'panel');
    res.json({ success: true, review: r.review });
}));
app.post('/api/admin/alchemy/push-test', rateLimit(30), wrap(async (req, res) => {
    needAdmin(req);
    if (!adminPushActive() && !telegramReady() && !ntfyReady()) throw new HttpError(409, 'Aún no hay permiso de notificaciones: firma cualquier acción con Xaman en la web (por ejemplo, entrar como admin) y vuelve a intentarlo.');
    res.json({ success: true, ...(await notifyAdminReview(null, true)) });
}));

/* ---------- 10b. ESTADÍSTICAS DEL ADMIN: países, NFTs creados, ranking de usuarios, pagos ----------
   · País: aproximado, según la ZONA HORARIA del dispositivo (no se usa la IP ni servicios externos). Se guarda solo el código (CL, US…).
   · Transacciones: solo se cuentan las firmadas desde esta web (Xaman: el servidor ve el hash; Joey: la web lo informa)
     y SIEMPRE se comprueban en el ledger (validada, tesSUCCESS, reciente). Nada se cuenta por lo que diga la web. */
const TZ_COUNTRY = (() => { const m = {}, src = {"AD":"Europe/Andorra","AE":"Asia/Dubai","AF":"Asia/Kabul","AG":"America/Antigua","AI":"America/Anguilla","AL":"Europe/Tirane","AM":"Asia/Yerevan","AO":"Africa/Luanda","AQ":"Antarctica/Casey|Antarctica/Davis|Antarctica/DumontDUrville|Antarctica/Mawson|Antarctica/McMurdo|Antarctica/Palmer|Antarctica/Rothera|Antarctica/South_Pole|Antarctica/Syowa|Antarctica/Troll|Antarctica/Vostok","AR":"America/Argentina/Buenos_Aires|America/Argentina/Catamarca|America/Argentina/ComodRivadavia|America/Argentina/Cordoba|America/Argentina/Jujuy|America/Argentina/La_Rioja|America/Argentina/Mendoza|America/Argentina/Rio_Gallegos|America/Argentina/Salta|America/Argentina/San_Juan|America/Argentina/San_Luis|America/Argentina/Tucuman|America/Argentina/Ushuaia|America/Buenos_Aires|America/Catamarca|America/Cordoba|America/Jujuy|America/Mendoza|America/Rosario","AS":"Pacific/Pago_Pago|Pacific/Samoa|US/Samoa","AT":"Europe/Vienna","AU":"Antarctica/Macquarie|Australia/ACT|Australia/Adelaide|Australia/Brisbane|Australia/Broken_Hill|Australia/Canberra|Australia/Currie|Australia/Darwin|Australia/Eucla|Australia/Hobart|Australia/LHI|Australia/Lindeman|Australia/Lord_Howe|Australia/Melbourne|Australia/NSW|Australia/North|Australia/Perth|Australia/Queensland|Australia/South|Australia/Sydney|Australia/Tasmania|Australia/Victoria|Australia/West|Australia/Yancowinna","AW":"America/Aruba","AX":"Europe/Mariehamn","AZ":"Asia/Baku","BA":"Europe/Sarajevo","BB":"America/Barbados","BD":"Asia/Dacca|Asia/Dhaka","BE":"Europe/Brussels","BF":"Africa/Ouagadougou","BG":"Europe/Sofia","BH":"Asia/Bahrain","BI":"Africa/Bujumbura","BJ":"Africa/Porto-Novo","BL":"America/St_Barthelemy","BM":"Atlantic/Bermuda","BN":"Asia/Brunei","BO":"America/La_Paz","BQ":"America/Kralendijk","BR":"America/Araguaina|America/Bahia|America/Belem|America/Boa_Vista|America/Campo_Grande|America/Cuiaba|America/Eirunepe|America/Fortaleza|America/Maceio|America/Manaus|America/Noronha|America/Porto_Acre|America/Porto_Velho|America/Recife|America/Rio_Branco|America/Santarem|America/Sao_Paulo|Brazil/Acre|Brazil/DeNoronha|Brazil/East|Brazil/West","BS":"America/Nassau","BT":"Asia/Thimbu|Asia/Thimphu","BW":"Africa/Gaborone","BY":"Europe/Minsk","BZ":"America/Belize","CA":"America/Atikokan|America/Blanc-Sablon|America/Cambridge_Bay|America/Coral_Harbour|America/Creston|America/Dawson|America/Dawson_Creek|America/Edmonton|America/Fort_Nelson|America/Glace_Bay|America/Goose_Bay|America/Halifax|America/Inuvik|America/Iqaluit|America/Moncton|America/Montreal|America/Nipigon|America/Pangnirtung|America/Rainy_River|America/Rankin_Inlet|America/Regina|America/Resolute|America/St_Johns|America/Swift_Current|America/Thunder_Bay|America/Toronto|America/Vancouver|America/Whitehorse|America/Winnipeg|America/Yellowknife|Canada/Atlantic|Canada/Central|Canada/Eastern|Canada/Mountain|Canada/Newfoundland|Canada/Pacific|Canada/Saskatchewan|Canada/Yukon","CC":"Indian/Cocos","CD":"Africa/Kinshasa|Africa/Lubumbashi","CF":"Africa/Bangui","CG":"Africa/Brazzaville","CH":"Europe/Zurich","CI":"Africa/Abidjan","CK":"Pacific/Rarotonga","CL":"America/Coyhaique|America/Punta_Arenas|America/Santiago|Chile/Continental|Chile/EasterIsland|Pacific/Easter","CM":"Africa/Douala","CN":"Asia/Chongqing|Asia/Chungking|Asia/Harbin|Asia/Kashgar|Asia/Shanghai|Asia/Urumqi|PRC","CO":"America/Bogota","CR":"America/Costa_Rica","CU":"America/Havana|Cuba","CV":"Atlantic/Cape_Verde","CW":"America/Curacao","CX":"Indian/Christmas","CY":"Asia/Famagusta|Asia/Nicosia|Europe/Nicosia","CZ":"Europe/Prague","DE":"Europe/Berlin|Europe/Busingen","DJ":"Africa/Djibouti","DK":"Europe/Copenhagen","DM":"America/Dominica","DO":"America/Santo_Domingo","DZ":"Africa/Algiers","EC":"America/Guayaquil|Pacific/Galapagos","EE":"Europe/Tallinn","EG":"Africa/Cairo|Egypt","EH":"Africa/El_Aaiun","ER":"Africa/Asmara|Africa/Asmera","ES":"Africa/Ceuta|Atlantic/Canary|Europe/Madrid","ET":"Africa/Addis_Ababa","FI":"Europe/Helsinki","FJ":"Pacific/Fiji","FK":"Atlantic/Stanley","FM":"Pacific/Chuuk|Pacific/Kosrae|Pacific/Pohnpei|Pacific/Ponape|Pacific/Truk|Pacific/Yap","FO":"Atlantic/Faeroe|Atlantic/Faroe","FR":"Europe/Paris","GA":"Africa/Libreville","GB":"Europe/Belfast|Europe/London|GB|GB-Eire","GD":"America/Grenada","GE":"Asia/Tbilisi","GF":"America/Cayenne","GG":"Europe/Guernsey","GH":"Africa/Accra","GI":"Europe/Gibraltar","GL":"America/Danmarkshavn|America/Godthab|America/Nuuk|America/Scoresbysund|America/Thule","GM":"Africa/Banjul","GN":"Africa/Conakry","GP":"America/Guadeloupe","GQ":"Africa/Malabo","GR":"Europe/Athens","GS":"Atlantic/South_Georgia","GT":"America/Guatemala","GU":"Pacific/Guam","GW":"Africa/Bissau","GY":"America/Guyana","HK":"Asia/Hong_Kong|Hongkong","HN":"America/Tegucigalpa","HR":"Europe/Zagreb","HT":"America/Port-au-Prince","HU":"Europe/Budapest","ID":"Asia/Jakarta|Asia/Jayapura|Asia/Makassar|Asia/Pontianak|Asia/Ujung_Pandang","IE":"Eire|Europe/Dublin","IL":"Asia/Jerusalem|Asia/Tel_Aviv|Israel","IM":"Europe/Isle_of_Man","IN":"Asia/Calcutta|Asia/Kolkata","IO":"Indian/Chagos","IQ":"Asia/Baghdad","IR":"Asia/Tehran|Iran","IS":"Atlantic/Reykjavik|Iceland","IT":"Europe/Rome","JE":"Europe/Jersey","JM":"America/Jamaica|Jamaica","JO":"Asia/Amman","JP":"Asia/Tokyo|Japan","KE":"Africa/Nairobi","KG":"Asia/Bishkek","KH":"Asia/Phnom_Penh","KI":"Pacific/Enderbury|Pacific/Kanton|Pacific/Kiritimati|Pacific/Tarawa","KM":"Indian/Comoro","KN":"America/St_Kitts","KP":"Asia/Pyongyang","KR":"Asia/Seoul|ROK","KW":"Asia/Kuwait","KY":"America/Cayman","KZ":"Asia/Almaty|Asia/Aqtau|Asia/Aqtobe|Asia/Atyrau|Asia/Oral|Asia/Qostanay|Asia/Qyzylorda","LA":"Asia/Vientiane","LB":"Asia/Beirut","LC":"America/St_Lucia","LI":"Europe/Vaduz","LK":"Asia/Colombo","LR":"Africa/Monrovia","LS":"Africa/Maseru","LT":"Europe/Vilnius","LU":"Europe/Luxembourg","LV":"Europe/Riga","LY":"Africa/Tripoli|Libya","MA":"Africa/Casablanca","MC":"Europe/Monaco","MD":"Europe/Chisinau|Europe/Tiraspol","ME":"Europe/Podgorica","MF":"America/Marigot","MG":"Indian/Antananarivo","MH":"Kwajalein|Pacific/Kwajalein|Pacific/Majuro","MK":"Europe/Skopje","ML":"Africa/Bamako|Africa/Timbuktu","MM":"Asia/Rangoon|Asia/Yangon","MN":"Asia/Choibalsan|Asia/Hovd|Asia/Ulaanbaatar|Asia/Ulan_Bator","MO":"Asia/Macao|Asia/Macau","MP":"Pacific/Saipan","MQ":"America/Martinique","MR":"Africa/Nouakchott","MS":"America/Montserrat","MT":"Europe/Malta","MU":"Indian/Mauritius","MV":"Indian/Maldives","MW":"Africa/Blantyre","MX":"America/Bahia_Banderas|America/Cancun|America/Chihuahua|America/Ciudad_Juarez|America/Ensenada|America/Hermosillo|America/Matamoros|America/Mazatlan|America/Merida|America/Mexico_City|America/Monterrey|America/Ojinaga|America/Santa_Isabel|America/Tijuana|Mexico/BajaNorte|Mexico/BajaSur|Mexico/General","MY":"Asia/Kuala_Lumpur|Asia/Kuching","MZ":"Africa/Maputo","NA":"Africa/Windhoek","NC":"Pacific/Noumea","NE":"Africa/Niamey","NF":"Pacific/Norfolk","NG":"Africa/Lagos","NI":"America/Managua","NL":"Europe/Amsterdam","NO":"Atlantic/Jan_Mayen|Europe/Oslo","NP":"Asia/Kathmandu|Asia/Katmandu","NR":"Pacific/Nauru","NU":"Pacific/Niue","NZ":"NZ|NZ-CHAT|Pacific/Auckland|Pacific/Chatham","OM":"Asia/Muscat","PA":"America/Panama","PE":"America/Lima","PF":"Pacific/Gambier|Pacific/Marquesas|Pacific/Tahiti","PG":"Pacific/Bougainville|Pacific/Port_Moresby","PH":"Asia/Manila","PK":"Asia/Karachi","PL":"Europe/Warsaw|Poland","PM":"America/Miquelon","PN":"Pacific/Pitcairn","PR":"America/Puerto_Rico","PS":"Asia/Gaza|Asia/Hebron","PT":"Atlantic/Azores|Atlantic/Madeira|Europe/Lisbon|Portugal","PW":"Pacific/Palau","PY":"America/Asuncion","QA":"Asia/Qatar","RE":"Indian/Reunion","RO":"Europe/Bucharest","RS":"Europe/Belgrade","RU":"Asia/Anadyr|Asia/Barnaul|Asia/Chita|Asia/Irkutsk|Asia/Kamchatka|Asia/Khandyga|Asia/Krasnoyarsk|Asia/Magadan|Asia/Novokuznetsk|Asia/Novosibirsk|Asia/Omsk|Asia/Sakhalin|Asia/Srednekolymsk|Asia/Tomsk|Asia/Ust-Nera|Asia/Vladivostok|Asia/Yakutsk|Asia/Yekaterinburg|Europe/Astrakhan|Europe/Kaliningrad|Europe/Kirov|Europe/Moscow|Europe/Samara|Europe/Saratov|Europe/Ulyanovsk|Europe/Volgograd|W-SU","RW":"Africa/Kigali","SA":"Asia/Riyadh","SB":"Pacific/Guadalcanal","SC":"Indian/Mahe","SD":"Africa/Khartoum","SE":"Europe/Stockholm","SG":"Asia/Singapore|Singapore","SH":"Atlantic/St_Helena","SI":"Europe/Ljubljana","SJ":"Arctic/Longyearbyen","SK":"Europe/Bratislava","SL":"Africa/Freetown","SM":"Europe/San_Marino","SN":"Africa/Dakar","SO":"Africa/Mogadishu","SR":"America/Paramaribo","SS":"Africa/Juba","ST":"Africa/Sao_Tome","SV":"America/El_Salvador","SX":"America/Lower_Princes","SY":"Asia/Damascus","SZ":"Africa/Mbabane","TC":"America/Grand_Turk","TD":"Africa/Ndjamena","TF":"Indian/Kerguelen","TG":"Africa/Lome","TH":"Asia/Bangkok","TJ":"Asia/Dushanbe","TK":"Pacific/Fakaofo","TL":"Asia/Dili","TM":"Asia/Ashgabat|Asia/Ashkhabad","TN":"Africa/Tunis","TO":"Pacific/Tongatapu","TR":"Asia/Istanbul|Europe/Istanbul|Turkey","TT":"America/Port_of_Spain","TV":"Pacific/Funafuti","TW":"Asia/Taipei|ROC","TZ":"Africa/Dar_es_Salaam","UA":"Europe/Kiev|Europe/Kyiv|Europe/Simferopol|Europe/Uzhgorod|Europe/Zaporozhye","UG":"Africa/Kampala","UM":"Pacific/Midway|Pacific/Wake","US":"America/Adak|America/Anchorage|America/Atka|America/Boise|America/Chicago|America/Denver|America/Detroit|America/Fort_Wayne|America/Indiana/Indianapolis|America/Indiana/Knox|America/Indiana/Marengo|America/Indiana/Petersburg|America/Indiana/Tell_City|America/Indiana/Vevay|America/Indiana/Vincennes|America/Indiana/Winamac|America/Indianapolis|America/Juneau|America/Kentucky/Louisville|America/Kentucky/Monticello|America/Knox_IN|America/Los_Angeles|America/Louisville|America/Menominee|America/Metlakatla|America/New_York|America/Nome|America/North_Dakota/Beulah|America/North_Dakota/Center|America/North_Dakota/New_Salem|America/Phoenix|America/Shiprock|America/Sitka|America/Yakutat|Navajo|Pacific/Honolulu|Pacific/Johnston|US/Alaska|US/Aleutian|US/Arizona|US/Central|US/East-Indiana|US/Eastern|US/Hawaii|US/Indiana-Starke|US/Michigan|US/Mountain|US/Pacific","UY":"America/Montevideo","UZ":"Asia/Samarkand|Asia/Tashkent","VA":"Europe/Vatican","VC":"America/St_Vincent","VE":"America/Caracas","VG":"America/Tortola","VI":"America/St_Thomas|America/Virgin","VN":"Asia/Ho_Chi_Minh|Asia/Saigon","VU":"Pacific/Efate","WF":"Pacific/Wallis","WS":"Pacific/Apia","YE":"Asia/Aden","YT":"Indian/Mayotte","ZA":"Africa/Johannesburg","ZM":"Africa/Lusaka","ZW":"Africa/Harare"}; for (const cc of Object.keys(src)) for (const z of src[cc].split('|')) m[z] = cc; return m; })();
function countryFrom(tz, lang) {
    if (typeof tz === 'string' && TZ_COUNTRY[tz]) return TZ_COUNTRY[tz];
    const m = typeof lang === 'string' && lang.match(/^[a-z]{2,3}-([A-Z]{2})$/);
    return m ? m[1] : null;
}
const statsStore = jsonStore('stats', process.env.STATS_FILE || path.join(__dirname, 'data', 'stats.json'));
const geoStore = jsonStore('geo', process.env.GEO_FILE || path.join(__dirname, 'data', 'geo.json'));
const ST = () => { const d = statsStore.data; if (typeof d.mints !== 'number') d.mints = 0; if (typeof d.showMints !== 'boolean') d.showMints = false; return d; };
const GEO_MAX = 30000;
app.post('/api/analytics/geo', rateLimit(30), wrap(async (req, res) => {
    const { account, tz, lang } = req.body || {};
    if (!isAddr(account)) throw new HttpError(400, 'Cuenta inválida.');
    const cc = countryFrom(String(tz || '').slice(0, 64), String(lang || '').slice(0, 16));
    const g = geoStore.data;
    if (cc && g[account] !== cc && (g[account] || Object.keys(g).length < GEO_MAX)) { g[account] = cc; geoStore.save(); }
    res.json({ success: true });
}));

const ACT_MAX = 50000, ACT_KEY = 'aeterna:activity';
const activity = [];                    // { t, a, k, x, n, s, sx, id, h }
const trackedHashes = new Set();
const ACT_FILE = process.env.ACTIVITY_FILE || path.join(__dirname, 'data', 'activity.jsonl');
storeReady.push((async () => {
    try {
        if (USE_REDIS) { for (const row of (await redis(['LRANGE', ACT_KEY, '0', '-1'])) || []) { try { activity.push(JSON.parse(row)); } catch (e) {} } }
        else { for (const line of fs.readFileSync(ACT_FILE, 'utf8').split('\n').filter(Boolean).slice(-ACT_MAX)) { try { activity.push(JSON.parse(line)); } catch (e) {} } }
        for (const e of activity) if (e.h) trackedHashes.add(e.h);
    } catch (e) { if (USE_REDIS) console.error('[redis] lectura de actividad falló:', e.message); }
})());
function pushActivity(ev) {
    activity.push(ev);
    if (activity.length > ACT_MAX) activity.splice(0, activity.length - ACT_MAX);
    if (USE_REDIS) redisPipeline([['RPUSH', ACT_KEY, JSON.stringify(ev)], ['LTRIM', ACT_KEY, String(-ACT_MAX), '-1']]).catch(e => console.error('[redis] actividad no guardada:', e.message));
    else { try { fs.mkdirSync(path.dirname(ACT_FILE), { recursive: true }); fs.appendFile(ACT_FILE, JSON.stringify(ev) + '\n', () => {}); } catch (e) {} }
    if (ev.k === 'mint' && ev.n > 0) { ST().mints += ev.n; statsStore.save(); }
}
const xrpDrops = a => (typeof a === 'string' && /^\d+$/.test(a)) ? Number(a) : 0;
const memoIs = (tx, type) => (tx.Memos || []).some(m => m && m.Memo && String(m.Memo.MemoType || '').toUpperCase() === type);
// Convierte una transacción validada en eventos de actividad (puede devolver varios: compra + venta)
async function classifyTx(client, tx) {
    const t = tx.date !== undefined ? (tx.date + RIPPLE_EPOCH) * 1000 : Date.now(), h = tx.hash, a = tx.Account, out = [];
    const meta = tx.meta || {};
    switch (tx.TransactionType) {
        case 'NFTokenMint': out.push({ t, a, k: 'mint', n: 1, h }); break;
        case 'Batch': {
            const count = (tx.RawTransactions || []).filter(x => x && x.RawTransaction && x.RawTransaction.TransactionType === 'NFTokenMint').length;
            if (!count) { out.push({ t, a, k: 'other', h }); break; }
            let n = count;
            try {   // Batch "todo o nada": se comprueba cuántos NFTs creó realmente la cuenta en ese ledger
                const L = Number(tx.ledger_index || tx.inLedger);
                const at = async li => Number(((await client.request({ command: 'account_info', account: a, ledger_index: li })).result.account_data || {}).MintedNFTokens || 0);
                if (L > 1) n = Math.max(0, Math.min(count, (await at(L)) - (await at(L - 1))));
            } catch (e) { /* sin historial: se usa el número del lote */ }
            if (n) out.push({ t, a, k: 'mint', n, h });
            break;
        }
        case 'NFTokenAcceptOffer': {
            const offers = (meta.AffectedNodes || []).map(x => x.DeletedNode).filter(x => x && x.LedgerEntryType === 'NFTokenOffer').map(x => x.FinalFields || {});
            const sell = offers.find(o => (o.Flags & 1)), buy = offers.find(o => !(o.Flags & 1));
            const buyer = buy ? buy.Owner : a, seller = sell ? sell.Owner : a, price = xrpDrops(buy ? buy.Amount : sell && sell.Amount);
            const id = (buy || sell || {}).NFTokenID || null;
            if (price > 1) out.push({ t, a: buyer, k: 'buy', x: price, s: seller, sx: sell ? xrpDrops(sell.Amount) : price, id, h });
            else out.push({ t, a: buyer, k: 'receive', s: seller, id, h });
            break;
        }
        case 'Payment': {
            const dest = tx.Destination, amt = xrpDrops(typeof meta.delivered_amount === 'string' ? meta.delivered_amount : tx.Amount);
            if (amt && (dest === TREASURY_ADDRESS || isAdminAccount(dest)) && !isAdminAccount(a)) {
                out.push({ t, a, k: memoIs(tx, FRAME_MEMO_TYPE) ? 'frame' : memoIs(tx, VERIFY_MEMO_TYPE) ? 'verify' : memoIs(tx, ALU_MEMO_TYPE) ? 'alchemy' : 'pay', x: amt, h });
            } else out.push({ t, a, k: 'other', h });
            break;
        }
        case 'NFTokenCreateOffer': out.push({ t, a, k: (Number(tx.Flags) & 1) ? 'list' : 'offer', h, id: tx.NFTokenID || null }); break;
        default: out.push({ t, a, k: 'other', h });
    }
    return out;
}
const STATS_TX_TRIES = Math.max(1, parseInt(process.env.STATS_TX_RETRIES, 10) || 8);
async function trackTx(hash, opts = {}) {
    hash = String(hash || '').toUpperCase();
    if (!HEX64.test(hash) || trackedHashes.has(hash)) return;
    trackedHashes.add(hash);
    try {
        await withClient(async client => {
            let tx = null;
            for (let i = 0; i < STATS_TX_TRIES && !tx; i++) {
                if (i) await sleepMs(4000);
                try { const r = await client.request({ command: 'tx', transaction: hash }); const v = txView(r.result); if (v && v.validated) tx = v; } catch (e) { /* aún no validada */ }
            }
            if (!tx) { trackedHashes.delete(hash); return; }
            if (!tx.meta || tx.meta.TransactionResult !== 'tesSUCCESS') return;
            if (opts.account && tx.Account !== opts.account && tx.TransactionType !== 'NFTokenAcceptOffer') return;
            if (opts.recentMs && tx.date !== undefined && Date.now() - (tx.date + RIPPLE_EPOCH) * 1000 > opts.recentMs) return;   // solo transacciones recién hechas
            for (const ev of await classifyTx(client, tx)) pushActivity(ev);
        });
    } catch (e) { trackedHashes.delete(hash); console.warn('[stats] no se pudo registrar', hash.slice(0, 10), e.message); }
}
// Joey firma y envía desde el navegador: la web informa los hashes y el servidor los comprueba en el ledger
app.post('/api/stats/tx', rateLimit(30), wrap(async (req, res) => {
    const { account } = req.body || {};
    const hashes = (Array.isArray(req.body && req.body.hashes) ? req.body.hashes : []).slice(0, 10).filter(h => HEX64.test(String(h || '')));
    if (!isAddr(account) || !hashes.length) throw new HttpError(400, 'Datos inválidos.');
    for (const h of hashes) trackTx(h, { account, recentMs: 30 * 60000 }).catch(() => {});
    res.json({ success: true });
}));
// Contador público de NFTs creados (solo si el admin lo activa)
app.get('/api/stats/public', rateLimit(120), (req, res) => { const d = ST(); res.json({ success: true, mints: d.showMints ? d.mints : null }); });
app.post('/api/admin/stats/config', rateLimit(60), wrap(async (req, res) => {
    adminFromReq(req);
    const d = ST();
    if (typeof req.body.showMints === 'boolean') d.showMints = req.body.showMints;
    statsStore.save();
    res.json({ success: true, showMints: d.showMints, mints: d.mints });
}));
// Respaldo de metadatos IPFS: si los gateways del navegador aún no encuentran un JSON recién subido, la web lo pide aquí.
// Solo JSON de metadatos (máx. 300 KB), con caché en memoria; nunca imágenes ni videos. Usa únicamente gateways públicos
// GRATUITOS e intercambiables (los mismos de la web): ningún gateway ni API de Pinata. Se consultan en paralelo y gana el primero.
const IPFS_JSON_GATEWAYS = ['https://ipfs.orbitor.dev/ipfs/', 'https://latam.orbitor.dev/ipfs/', 'https://w3s.link/ipfs/',
    'https://4everland.io/ipfs/', 'https://ipfs.filebase.io/ipfs/', 'https://ipfs.io/ipfs/', 'https://dweb.link/ipfs/'];
const ipfsJsonCache = new Map();
async function ipfsJsonFrom(gw, path_, signal) {
    const r = await fetch(gw + path_, { signal, headers: { accept: 'application/json' } });
    if (r.status === 404) { const e = new Error('404'); e.notFound = true; throw e; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    if ((+r.headers.get('content-length') || 0) > 300000) throw new Error('too big');
    const text = await r.text(); if (text.length > 300000) throw new Error('too big');
    const doc = JSON.parse(text);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('not an object');
    return doc;
}
app.get('/api/ipfs-json', rateLimit(120), wrap(async (req, res) => {
    const m = String(req.query.uri || '').trim().match(/^(?:ipfs:\/\/)?(?:ipfs\/)?([A-Za-z0-9]{46,100}(?:\/[\w.\-%]{1,120}){0,4})$/);
    if (!m) throw new HttpError(400, 'URI de IPFS no válida.');
    const path_ = m[1];
    const hit = ipfsJsonCache.get(path_);
    if (hit && Date.now() - hit.t < (hit.doc ? 6 * 3600000 : 60000)) return hit.doc ? res.json({ success: true, doc: hit.doc }) : res.status(404).json({ success: false, error: 'No encontrado.' });
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 12000);
    let notFound = 0;
    try {
        const doc = await Promise.any(IPFS_JSON_GATEWAYS.map(gw => ipfsJsonFrom(gw, path_, ctl.signal).catch(e => { if (e.notFound) notFound++; throw e; })));
        ctl.abort();                                            // corta las consultas que siguen abiertas
        if (ipfsJsonCache.size > 500) ipfsJsonCache.delete(ipfsJsonCache.keys().next().value);
        ipfsJsonCache.set(path_, { t: Date.now(), doc });
        return res.json({ success: true, doc });
    } catch (e) { /* ningún gateway lo entregó */ } finally { clearTimeout(timer); }
    ipfsJsonCache.set(path_, { t: Date.now(), doc: null });
    res.status(notFound >= 2 ? 404 : 502).json({ success: false, error: 'No se pudo leer el archivo en IPFS.' });
}));
// Ajustes de cobros (marco de color e insignia verificada)
app.get('/api/admin/settings', rateLimit(60), wrap(async (req, res) => { adminFromReq(req); res.json({ success: true, ...publicSettings() }); }));
app.post('/api/admin/settings', rateLimit(30), wrap(async (req, res) => {
    adminFromReq(req);
    const b = req.body || {}, d = SET(), changes = [];
    if (b.framePriceXrp !== undefined) { const n = priceIn(b.framePriceXrp, 0.1, 1000); if (n === null) throw new HttpError(400, 'Precio del marco no válido (0.1 a 1000 XRP).'); if (n !== framePriceXrp()) changes.push(`frame ${n} XRP`); d.framePriceXrp = n; }
    if (b.verifyPriceXrp !== undefined) { const n = priceIn(b.verifyPriceXrp, 0.1, 10000); if (n === null) throw new HttpError(400, 'Precio de la insignia no válido (0.1 a 10000 XRP).'); if (n !== verifyPriceXrp()) changes.push(`badge ${n} XRP`); d.verifyPriceXrp = n; }
    if (typeof b.frameEnabled === 'boolean') d.frameEnabled = b.frameEnabled;
    if (typeof b.verifyEnabled === 'boolean') d.verifyEnabled = b.verifyEnabled;
    if (b.verifyMode !== undefined) { if (!['auto', 'review'].includes(b.verifyMode)) throw new HttpError(400, 'Modo no válido.'); d.verifyMode = b.verifyMode; }
    // al pasar a modo automático, las solicitudes que esperaban revisión quedan aprobadas (solo falta su pago)
    let autoApproved = 0;
    if (b.verifyMode === 'auto' && b.approvePending === true) for (const c of Object.values(CL().items)) if (c.verify && c.verify.status === 'pending' && !c.verified) { c.verify = { ...c.verify, status: 'approved', reviewedAt: Date.now(), auto: true }; autoApproved++; }
    if (autoApproved) collStore.save();
    d.updatedAt = Date.now(); settingsStore.save();
    console.log('[admin] ajustes de cobros:', JSON.stringify(publicSettings()), changes.join(', '));
    res.json({ success: true, autoApproved, ...publicSettings() });
}));
// NFTs que tiene cada dirección (se consulta al ledger, con caché de 15 minutos)
const holdCache = new Map();
async function holdingsOf(client, account) {
    const c = holdCache.get(account);
    if (c && Date.now() - c.t < 15 * 60000) return c;
    let n = 0, marker, pages = 0, more = false;
    try {
        do {
            const r = await client.request({ command: 'account_nfts', account, limit: 400, ledger_index: 'validated', ...(marker ? { marker } : {}) });
            n += (r.result.account_nfts || []).length; marker = r.result.marker; pages++;
        } while (marker && pages < 5);
        more = !!marker;
    } catch (e) { if (rippledError(e) !== 'actNotFound') return { n: null, more: false }; }
    const v = { n, more, t: Date.now() };
    holdCache.set(account, v); if (holdCache.size > 5000) holdCache.delete(holdCache.keys().next().value);
    return v;
}
async function holdingsFor(list) {
    const out = {};
    const todo = list.filter(a => { const c = holdCache.get(a); if (c && Date.now() - c.t < 15 * 60000) { out[a] = c; return false; } return true; });
    if (todo.length) await withClient(async client => { for (const a of todo) out[a] = await holdingsOf(client, a); });
    return out;
}
app.post('/api/admin/stats/holdings', rateLimit(30), wrap(async (req, res) => {
    adminFromReq(req);
    const list = (Array.isArray(req.body && req.body.addresses) ? req.body.addresses : []).filter(isAddr).slice(0, 60);
    const h = await holdingsFor(list);
    res.json({ success: true, holdings: Object.fromEntries(Object.entries(h).map(([a, v]) => [a, v.n === null ? null : (v.more ? v.n + '+' : v.n)])) });
}));
/* Visitas (con o sin billetera) y vistas de NFT: se suman en memoria y se guardan cada 5 minutos (muy pocas escrituras en Redis).
   Solo se guardan contadores por día y país / por NFT: ningún dato personal. */
const visitStore = jsonStore('visits', process.env.VISITS_FILE || path.join(__dirname, 'data', 'visits.json'));
const viewStore = jsonStore('views', process.env.VIEWS_FILE || path.join(__dirname, 'data', 'views.json'));
const STATS_FLUSH_MS = Math.max(50, parseInt(process.env.STATS_FLUSH_MS, 10) || 300000);
const lazySavers = new Map();
function saveLater(store) { if (lazySavers.has(store)) return; const tm = setTimeout(() => { lazySavers.delete(store); store.save(); }, STATS_FLUSH_MS); lazySavers.set(store, tm); }
const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
function dayBucket(store, init) {
    const D = store.data; if (!D.days) D.days = {};
    const k = dayKey();
    if (!D.days[k]) {                                       // día nuevo: se borran los días muy antiguos y el detalle por NFT de más de 90 días
        D.days[k] = init();
        const old = dayKey(Date.now() - 400 * 86400000), detail = dayKey(Date.now() - 90 * 86400000);
        for (const d of Object.keys(D.days)) { if (d < old) delete D.days[d]; else if (d < detail && D.days[d].ids) delete D.days[d].ids; }
    }
    return D.days[k];
}
app.post('/api/stats/visit', rateLimit(20), wrap(async (req, res) => {
    const { tz, lang, w, n } = req.body || {};
    const cc = countryFrom(String(tz || '').slice(0, 64), String(lang || '').slice(0, 16)) || '??';
    const day = dayBucket(visitStore, () => ({}));
    if (day[cc] || Object.keys(day).length < 250) {
        const r = day[cc] = day[cc] || [0, 0, 0];             // [visitas, visitantes nuevos, visitas sin billetera]
        r[0]++; if (n === true) r[1]++; if (w !== true) r[2]++;
        saveLater(visitStore);
    }
    res.json({ success: true });
}));
app.post('/api/stats/view', rateLimit(60), wrap(async (req, res) => {
    const id = String((req.body && req.body.id) || '').toUpperCase();
    if (!HEX64.test(id)) throw new HttpError(400, 'NFTokenID inválido.');
    const day = dayBucket(viewStore, () => ({ t: 0, ids: {} }));
    day.t++;
    if (day.ids && (day.ids[id] || Object.keys(day.ids).length < 3000)) day.ids[id] = (day.ids[id] || 0) + 1;
    saveLater(viewStore);
    res.json({ success: true });
}));
function nftCollectionKey(id) {
    try { const p = xrpl.parseNFTokenID(id); return { key: p.Issuer + ':' + p.Taxon, issuer: p.Issuer, taxon: p.Taxon }; } catch (e) { return null; }
}
function registeredCollection(issuer, taxon) {
    for (const [cid, it] of Object.entries(CL().items)) if (it.issuer === issuer && !it.hidden && (it.taxons || []).map(Number).includes(Number(taxon))) return { id: cid, name: it.name };
    return null;
}
function retentionStats() {
    const byA = new Map();
    for (const e of connections) { let l = byA.get(e.a); if (!l) byA.set(e.a, l = []); l.push(e.t); }
    const now = Date.now(), out = {};
    for (const N of [7, 30]) {
        let cohort = 0, back = 0;
        for (const l of byA.values()) {
            const f = l[0]; if (now - f < N * 86400000) continue;
            cohort++; if (l.some(t => t > f + 12 * 3600000 && t <= f + N * 86400000)) back++;
        }
        out['d' + N] = { cohort, back };
    }
    return out;
}
function buildStats(days) {
    const since = Date.now() - days * 86400000, geo = geoStore.data;
    const users = new Map();
    const U = a => { let u = users.get(a); if (!u) { u = { a, c: geo[a] || null, conn: 0, tx: 0, mints: 0, buys: 0, spent: 0, fees: 0, sold: 0, sales: 0, first: Infinity, last: 0 }; users.set(a, u); } return u; };
    const firstSeen = new Map();
    for (const e of connections) if (!firstSeen.has(e.a)) firstSeen.set(e.a, e.t);
    const countries = {};
    const C = cc => (countries[cc || '??'] = countries[cc || '??'] || { c: cc || '??', users: new Set(), conn: 0, newUsers: 0 });
    let connCount = 0;
    for (const e of connections) {
        if (e.t < since) continue;
        connCount++;
        const u = U(e.a); u.conn++; u.first = Math.min(u.first, e.t); u.last = Math.max(u.last, e.t);
        const c = C(geo[e.a]); c.conn++; c.users.add(e.a);
    }
    for (const [a, t] of firstSeen) if (t >= since) C(geo[a]).newUsers++;
    const tot = { mints: 0, buys: 0, volume: 0, feesFrame: 0, feesAlchemy: 0, payments: 0, marketFees: 0, offers: 0, txs: 0 };
    const daily = {};
    for (const e of activity) {
        if (e.t < since) continue;
        tot.txs++;
        const u = U(e.a); u.tx++; u.first = Math.min(u.first, e.t); u.last = Math.max(u.last, e.t);
        const dk = new Date(e.t).toISOString().slice(0, 10); const d = daily[dk] = daily[dk] || { mints: 0, volume: 0 };
        if (e.k === 'mint') { u.mints += e.n || 0; tot.mints += e.n || 0; d.mints += e.n || 0; }
        else if (e.k === 'buy') {
            u.buys++; u.spent += e.x || 0; tot.buys++; tot.volume += e.x || 0; d.volume += e.x || 0;
            tot.marketFees += Math.max(0, (e.x || 0) - (e.sx || e.x || 0));
            if (e.s) { const s = U(e.s); s.sales++; s.sold += e.sx || e.x || 0; }
        }
        else if (e.k === 'frame') { u.fees += e.x || 0; tot.feesFrame += e.x || 0; }
        else if (e.k === 'alchemy') { u.fees += e.x || 0; tot.feesAlchemy += e.x || 0; }
        else if (e.k === 'verify') { u.fees += e.x || 0; tot.feesVerify = (tot.feesVerify || 0) + (e.x || 0); }
        else if (e.k === 'pay') { u.fees += e.x || 0; tot.payments += e.x || 0; }
        else if (e.k === 'offer') tot.offers++;
        else if (e.k === 'list') tot.listings = (tot.listings || 0) + 1;
    }
    const ranking = [...users.values()].map(u => ({ ...u, admin: isAdminAccount(u.a) || u.a === TREASURY_ADDRESS, paid: u.spent + u.fees, score: u.conn + (u.tx + u.sales) * 3,
        first: u.first === Infinity ? null : u.first, last: u.last || null }))
        .sort((x, y) => y.score - x.score || y.paid - x.paid);
    // Visitas por país
    const sinceKey = dayKey(since), visits = { total: 0, newVisitors: 0, noWallet: 0 };
    for (const [dk, day] of Object.entries(visitStore.data.days || {})) {
        if (dk < sinceKey) continue;
        for (const [cc, r] of Object.entries(day)) { const c = C(cc === '??' ? null : cc); c.visits = (c.visits || 0) + r[0]; c.newVisitors = (c.newVisitors || 0) + r[1]; c.noWallet = (c.noWallet || 0) + r[2]; visits.total += r[0]; visits.newVisitors += r[1]; visits.noWallet += r[2]; }
    }
    // Embudo: vistas → puestos a la venta → vendidos
    const viewCount = {}; let views = 0;
    for (const [dk, day] of Object.entries(viewStore.data.days || {})) { if (dk < sinceKey) continue; views += day.t || 0; for (const [id, n] of Object.entries(day.ids || {})) viewCount[id] = (viewCount[id] || 0) + n; }
    const listed = new Set(), sold = new Set(), colls = {};
    for (const e of activity) {
        if (e.t < since || !e.id) continue;
        if (e.k === 'list') listed.add(e.id);
        if (e.k === 'buy') {
            sold.add(e.id);
            const ck = nftCollectionKey(e.id); if (!ck) continue;
            const c = colls[ck.key] = colls[ck.key] || { key: ck.key, issuer: ck.issuer, taxon: ck.taxon, volume: 0, sales: 0, buyers: new Set(), sample: e.id };
            c.volume += e.x || 0; c.sales++; c.buyers.add(e.a);
        }
    }
    const viewedIds = Object.keys(viewCount);
    const funnel = { views, viewed: viewedIds.length, listed: listed.size, sold: sold.size, viewedListed: viewedIds.filter(id => listed.has(id)).length, viewedSold: viewedIds.filter(id => sold.has(id)).length };
    const topViewed = Object.entries(viewCount).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id, n]) => ({ id, views: n, listed: listed.has(id), sold: sold.has(id) }));
    const collections = Object.values(colls).sort((a, b) => b.volume - a.volume || b.sales - a.sales).slice(0, 10)
        .map(c => { const reg = registeredCollection(c.issuer, c.taxon); return { key: c.key, issuer: c.issuer, taxon: c.taxon, volume: c.volume, sales: c.sales, buyers: c.buyers.size, sample: c.sample, name: reg ? reg.name : null, collId: reg ? reg.id : null }; });
    let returning = 0, fresh = 0;
    for (const u of users.values()) { if (!u.conn) continue; const f = firstSeen.get(u.a); if (f !== undefined && f < since) returning++; else fresh++; }
    return { ranking, tot, connCount, daily, visits, funnel, topViewed, collections, audience: { ...retentionStats(), returning, fresh },
        countries: Object.values(countries).map(c => ({ c: c.c, users: c.users.size, conn: c.conn, newUsers: c.newUsers, visits: c.visits || 0, newVisitors: c.newVisitors || 0, noWallet: c.noWallet || 0 })).sort((x, y) => y.users - x.users || y.visits - x.visits || y.conn - x.conn) };
}
const dropsToXrp = d => (Number(d || 0) / 1e6).toFixed(6).replace(/\.?0+$/, '');
app.get('/api/admin/stats', rateLimit(60), wrap(async (req, res) => {
    adminFromReq(req);
    const days = Math.min(3650, Math.max(1, parseInt(req.query.days, 10) || 30));
    const s = buildStats(days), d = ST();
    if (req.query.format === 'csv') {
        const top = s.ranking.slice(0, 100).map(u => u.a), held = await holdingsFor(top).catch(() => ({}));
        const rows = ['rank,wallet_address,country,admin,connections,transactions,nfts_minted,nfts_bought,xrp_spent_on_nfts,xrp_fees_paid,xrp_total_paid,nfts_sold,xrp_from_sales,nfts_held,first_seen_utc,last_seen_utc',
            ...s.ranking.map((u, i) => [i + 1, u.a, u.c || '', u.admin ? 'yes' : 'no', u.conn, u.tx, u.mints, u.buys, dropsToXrp(u.spent), dropsToXrp(u.fees), dropsToXrp(u.paid), u.sales, dropsToXrp(u.sold),
                held[u.a] && held[u.a].n !== null ? held[u.a].n + (held[u.a].more ? '+' : '') : '', u.first ? new Date(u.first).toISOString() : '', u.last ? new Date(u.last).toISOString() : ''].join(','))];
        res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="aeterna-users-${days}d.csv"` });
        return res.send(rows.join('\n') + '\n');
    }
    // Nombres e imágenes (metadatos del NFT, con caché) para los más vistos y las colecciones sin perfil
    const named = async (id) => { try { return await shareData('n', id); } catch (e) { return null; } };
    await Promise.race([sleepMs(6000), Promise.all([
        ...s.topViewed.map(async v => { const m = await named(v.id); if (m) { v.name = String(m.title || '').split(' · ')[0]; v.image = m.image || null; } }),
        ...s.collections.filter(c => !c.name).slice(0, 6).map(async c => { const m = await named(c.sample); const parts = m ? String(m.title || '').split(' · ') : []; if (parts[1]) c.metaName = parts[1]; })])]);
    res.json({ success: true, days, mintsAllTime: d.mints, showMints: d.showMints, totals: s.tot, connections: s.connCount,
        visits: s.visits, funnel: s.funnel, topViewed: s.topViewed, collections: s.collections, audience: s.audience,
        users: s.ranking.length, countries: s.countries, daily: s.daily, ranking: s.ranking.slice(0, 100), geoKnown: Object.keys(geoStore.data).length });
}));

/* ---------- 10c. HISTORIAL DE UN NFT (trazabilidad) ----------
   nft_history solo existe en servidores Clio; los nodos normales (rippled) responden "unknownCmd".
   El servidor lo pide a nodos Clio públicos (sin problemas de CORS del navegador) y guarda el resultado 2 minutos. */
const CLIO_RPC = (process.env.CLIO_RPC || 'https://honeycluster.io/,https://s2.ripple.com:51234/,https://s1.ripple.com:51234/,https://xrplcluster.com/')
    .split(',').map(x => x.trim()).filter(x => /^https:\/\//.test(x));
const histCache = new Map();
async function clioCall(url, method, params) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params: [params] }), signal: AbortSignal.timeout(12000) });
    if (!res.ok) { const e = new Error('HTTP ' + res.status); e.skip = true; throw e; }
    const j = await res.json().catch(() => null), r = j && j.result;
    if (!r) { const e = new Error('respuesta vacía'); e.skip = true; throw e; }
    if (r.status === 'error' || r.error) { const e = new Error(r.error_message || r.error); e.code = r.error; e.skip = ['unknownCmd', 'notSupported', 'tooBusy', 'slowDown', 'noNetwork', 'lgrIdxsInvalid', 'lgrIdxMalformed', 'internal', 'noCurrent', 'noClosed', 'failedToForward'].includes(r.error); throw e; }
    return r;
}
async function nftHistoryFrom(url, id) {
    const out = []; let marker, pages = 0;
    do {
        const r = await clioCall(url, 'nft_history', { nft_id: id, forward: true, limit: 100, ...(marker ? { marker } : {}) });
        for (const t of r.transactions || []) out.push({ tx: t.tx || t.tx_json || null, meta: t.meta || null, hash: t.hash || (t.tx && t.tx.hash) || (t.tx_json && t.tx_json.hash) || null, ledger_index: t.ledger_index || null, close_time_iso: t.close_time_iso || null });
        marker = r.marker; pages++;
    } while (marker && pages < 10);
    return out;
}
app.get('/api/nft-history/:id', rateLimit(60), wrap(async (req, res) => {
    const id = String(req.params.id || '').toUpperCase();
    if (!HEX64.test(id)) throw new HttpError(400, 'NFTokenID inválido.');
    const c = histCache.get(id);
    if (c && Date.now() - c.t < 120000) return res.json({ success: true, cached: true, source: c.source, transactions: c.tx });
    let lastErr = null;
    for (const url of CLIO_RPC) {
        try {
            const tx = await nftHistoryFrom(url, id);
            const source = new URL(url).hostname;
            histCache.set(id, { t: Date.now(), tx, source });
            if (histCache.size > 2000) histCache.delete(histCache.keys().next().value);
            return res.json({ success: true, source, transactions: tx });
        } catch (e) {
            lastErr = e;
            if (e.code === 'objectNotFound' || e.code === 'nftNotFound') return res.json({ success: true, source: new URL(url).hostname, transactions: [] });
            if (!e.skip && !/abort|timeout|fetch failed/i.test(e.message)) break;
        }
    }
    console.warn('[history] ningún nodo Clio respondió nft_history:', lastErr && lastErr.message);
    throw new HttpError(503, 'El historial no está disponible en este momento.');
}));

/* ---------- 11. ENLACES PARA COMPARTIR con vista previa (Open Graph) ----------
   /s/n/<NFTokenID> · /s/c/<colección> · /s/r/<receta>: devuelven una página mínima con la imagen, el título y la descripción
   que X, WhatsApp, Telegram, Facebook… muestran al pegar el enlace, y redirigen a la persona a la web (#nft= / #collection= / #recipe=).
   Nunca se aceptan textos ni imágenes desde el enlace: todo sale del ledger o del registro del servidor (sin vistas previas falsas). */
const SHARE_SITE_URL = process.env.SHARE_SITE_URL || 'https://aeternaledger.com/';
const SHARE_ASSETS = (process.env.SHARE_ASSETS_URL || 'https://aeternaledger.com').replace(/\/+$/, '');
const SHARE_GATEWAYS = (process.env.SHARE_IPFS_GATEWAYS || 'https://ipfs.orbitor.dev/ipfs/,https://w3s.link/ipfs/').split(',').map(x => x.trim()).filter(Boolean);
const shareCache = new Map();
setInterval(() => { const now = Date.now(); for (const [k, v] of shareCache) if (now > v.exp) shareCache.delete(k); }, 10 * 60 * 1000).unref();
const escHtml = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (v, n) => { const s = String(v || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };
const asIpfs = u => { u = String(u || '').trim(); if (/^(baf[a-z0-9]{40,}|Qm[1-9A-HJ-NP-Za-km-z]{44})(\/.*)?$/.test(u)) return 'ipfs://' + u; return u; };
const shareImg = u => { u = asIpfs(u); if (u.startsWith('ipfs://')) return SHARE_GATEWAYS[0] + u.slice(7).replace(/^ipfs\//, ''); return /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : ''; };
async function fetchJsonQuick(url, ms) {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
    try { const r = await fetch(url, { signal: ac.signal, headers: { Accept: 'application/json' } }); if (!r.ok) return null; const txt = await r.text(); return txt.length > 300000 ? null : JSON.parse(txt); }
    catch (e) { return null; } finally { clearTimeout(t); }
}
async function nftShareData(id) {
    let uri = '';
    try { const r = await withClient(client => client.request({ command: 'nft_info', nft_id: id })); uri = r.result && r.result.uri ? Buffer.from(String(r.result.uri), 'hex').toString('utf8') : ''; } catch (e) { /* nodo sin nft_info */ }
    uri = asIpfs(uri);
    let meta = null;
    if (uri.startsWith('ipfs://')) { for (const g of SHARE_GATEWAYS) { meta = await fetchJsonQuick(g + uri.slice(7), 3500); if (meta) break; } }
    else if (/^https:\/\//i.test(uri)) meta = await fetchJsonQuick(uri, 3500);
    const m = meta && typeof meta === 'object' ? meta : {};
    const coll = m.collection && typeof m.collection === 'object' ? m.collection.name : (typeof m.collection === 'string' ? m.collection : '');
    const name = clip(m.name || m.title || ('NFT ' + id.slice(0, 8) + '…' + id.slice(-6)), 90);
    return { title: coll ? `${name} · ${clip(coll, 50)}` : name, desc: clip(m.description || 'A unique XLS-20 NFT on the XRP Ledger · Aeterna Ledger', 200),
        image: shareImg(m.image || m.image_url || ''), large: true };
}
async function shareData(kind, id) {
    const key = kind + ':' + id, c = shareCache.get(key);
    if (c && Date.now() < c.exp) return c.v;
    let v = null;
    if (kind === 'n') v = await nftShareData(id);
    else if (kind === 'c') {
        const it = CL().items[id];
        if (it && !it.hidden) v = { title: `${clip(it.name, 80)} · Collection`, desc: clip(it.description || `NFT collection on the XRP Ledger by ${it.issuer.slice(0, 6)}…${it.issuer.slice(-4)} · Aeterna Ledger`, 200),
            image: shareImg(it.banner) || shareImg(it.logo), large: true };
    } else if (kind === 'r') {
        const d = AL(), r = d.recipes[id];
        if (d.cfg.enabled && r && (r.active || claimFor(r.id))) v = { title: `⚗ ${clip(r.name, 80)} · Alchemy`, desc: clip(r.teaser || 'Gather every ingredient and unlock a secret NFT on the XRP Ledger.', 200), image: `${SHARE_ASSETS}/alchemy-share.jpg`, large: true, fixed: true };
    }
    if (!v) v = { title: 'Aeterna Ledger · Open NFT Marketplace on XRP Ledger', desc: 'Collections & unique on-chain assets · Native XLS-20', image: '', large: true };
    shareCache.set(key, { v, exp: Date.now() + (v.image || v.fixed ? 30 : 5) * 60 * 1000 });
    return v;
}
app.get('/s/:k/:id', rateLimit(240), wrap(async (req, res) => {
    const k = req.params.k, raw = String(req.params.id || '');
    const id = k === 'n' ? raw.toUpperCase() : raw;
    const ok = (k === 'n' && HEX64.test(id)) || (k === 'c' && /^[\w-]{1,40}$/.test(id)) || (k === 'r' && /^[a-f0-9]{6,24}$/.test(id));
    const target = ok ? `${SHARE_SITE_URL}#${k === 'n' ? 'nft' : k === 'c' ? 'collection' : 'recipe'}=${encodeURIComponent(id)}` : SHARE_SITE_URL;
    const v = ok ? await shareData(k, id) : await shareData('x', 'x');
    const img = v.image || `${SHARE_ASSETS}/share-card.jpg`, self = `${(String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim())}://${req.get('host')}${req.originalUrl}`;
    res.set('Cache-Control', 'public, max-age=600');
    res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(v.title)}</title><meta name="description" content="${escHtml(v.desc)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Aeterna Ledger"><meta property="og:url" content="${escHtml(self)}">
<meta property="og:title" content="${escHtml(v.title)}"><meta property="og:description" content="${escHtml(v.desc)}"><meta property="og:image" content="${escHtml(img)}">
${v.image && !v.fixed ? '' : '<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">'}
<meta name="twitter:card" content="${v.large ? 'summary_large_image' : 'summary'}"><meta name="twitter:title" content="${escHtml(v.title)}"><meta name="twitter:description" content="${escHtml(v.desc)}"><meta name="twitter:image" content="${escHtml(img)}">
<link rel="canonical" href="${escHtml(target)}"><meta http-equiv="refresh" content="0;url=${escHtml(target)}"><meta name="theme-color" content="#070A0F">
</head><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#070A0F;color:#e2e8f0;font-family:system-ui,sans-serif">
<a href="${escHtml(target)}" style="color:#D4AF37">${escHtml(v.title)} — Aeterna Ledger</a><script>location.replace(${JSON.stringify(target).replace(/</g, '\\u003c')});</script></body></html>`);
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
        let verifyApplied = false, verifyError = null;
        const pv = pendingVerifyPay.get(req.params.uuid);
        if (pv) {                                               // pago de la insignia "Verificada"
            pendingVerifyPay.delete(req.params.uuid);
            try {
                if (pv.account !== account) throw new HttpError(400, 'La cuenta firmante no coincide.');
                const c = verifyPayTarget(pv.id, account), h = await checkVerifyPayment(account, info.response.txid, c.id);
                applyVerifyPaid(c, h); verifyApplied = true;
            } catch (e) { verifyError = e.message; }
        }
        let claimId = null, claimError = null;
        const pc = pendingClaim.get(req.params.uuid);
        if (pc) {                                               // reclamo de Alchemy (firma verificada)
            pendingClaim.delete(req.params.uuid);
            if (pc.account !== account) claimError = 'La cuenta firmante no coincide.';
            else { try { claimId = startAlchemyClaim(pc.account, pc.recipeId, pc.kind === 'user' ? { buyTx: String(info.response.txid || '').toUpperCase() } : undefined); } catch (e) { claimError = e.message; } }
        }
        let alu = {};
        const pa = pendingAlu.get(req.params.uuid);
        if (pa) {                                               // receta de la comunidad (firma verificada del creador)
            pendingAlu.delete(req.params.uuid);
            try { alu = await applyPendingAlu(pa, account, info); } catch (e) { alu = { aluError: e.message }; }
        }
        try { rememberAdminToken(account, info); } catch (e) { /* sin aviso push */ }
        if (info.response.txid && !(info.payload && info.payload.tx_type === 'SignIn')) trackTx(info.response.txid, { account }).catch(() => {});   // estadísticas (se comprueba en el ledger)
        return res.json({ signed: true, expired: false, account, txHash: info.response.txid || null, isAdmin: isAdminAccount(account), adminApplied, adminToken, claimId, claimError, collectionId, collectionError, collectionDeleted, verifyApplied, verifyError, ...alu });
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

Promise.all(storeReady).catch(() => {}).then(() => app.listen(PORT, () => console.log(`Servidor de Aeterna Ledger escuchando en el puerto ${PORT} · XRPL: ${XRPL_WS} · almacenamiento: ${USE_REDIS ? 'Upstash Redis (permanente)' : 'archivos locales (temporales en Render gratis)'}`)));