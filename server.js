"use strict";

/* =========================================================
   SERVIDOR — site estático + multiplayer (WebSocket) + API (MongoDB)
   GTA Online Mobile

   Novidades desta versão (senha dos jogadores em texto puro, de propósito; só a do ADM é hash):
   • Token de sessão assinado (HMAC) — a senha não viaja mais a cada save.
   • Admin definido SÓ no banco (campo isAdmin na conta), nunca pelo cliente, nunca por nome/ID. Veja tools/set-admin.js.
   • Validação de tudo que o cliente manda: dinheiro, XP, inventário,
     dano, posição, chat, itens no chão.
   • Rate limit: login, cadastro, saves e mensagens do WebSocket.
   • Arquivos estáticos só da pasta public/ (path traversal corrigido),
     gzip, ETag/304, Range e cabeçalhos de segurança.
   • CORS fechado por padrão; WebSocket com checagem de Origin.
   • IP do cliente: conta a partir do FIM do X-Forwarded-For (o começo é forjável). Variável
     TRUSTED_PROXY_HOPS = quantos proxies seus ficam na frente (Render = 1; Cloudflare + Render = 2).
   • Skins da loja são cobradas de verdade (o servidor cobra o que o cliente não descontou).
   ========================================================= */

const http = require("http");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { MongoClient } = require("mongodb");
const { hashPassword, verifyHash } = require("./lib/passwords");
const createPhone = require("./lib/phone");

/* ---------------------------------------------------------
   CONFIG (tudo ajustável por variável de ambiente)
   --------------------------------------------------------- */
const envNum = (k, d) => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const envList = k =>
  String(process.env[k] || "").split(",").map(s => s.trim()).filter(Boolean);

const PORT = envNum("PORT", 8787);
const ROOT = __dirname;
const PUBLIC_DIR = fs.existsSync(path.join(ROOT, "public")) ? path.join(ROOT, "public") : ROOT;
const SERVING_ROOT_DIR = PUBLIC_DIR === ROOT;           // layout antigo (tudo na raiz)
const LEGACY_ASSETS_DIR = path.join(ROOT, "assets");    // /assets também pode ficar fora de public/

const MONGODB_URI = process.env.MONGODB_URI || process.env.vc1 || process.env.vcl;

const TRUST_PROXY = process.env.TRUST_PROXY !== "0";    // atrás do Render/Cloudflare: usa X-Forwarded-For
const TRUSTED_PROXY_HOPS_ENV = process.env.TRUSTED_PROXY_HOPS !== undefined && process.env.TRUSTED_PROXY_HOPS !== "" && Number.isFinite(Number(process.env.TRUSTED_PROXY_HOPS))
  ? Math.max(0, Math.floor(Number(process.env.TRUSTED_PROXY_HOPS))) : null;   // null = automático (veja clientIp)
const ALLOWED_ORIGINS = new Set(envList("ALLOWED_ORIGINS")); // origens extras p/ CORS e WebSocket
// Admin NÃO vem mais de variável de ambiente, de nome de login nem de ID: só vale o campo isAdmin === true
// gravado na conta, no banco (veja tools/set-admin.js). Antes, "Boss"/"BOSS" viravam admin de "boss" e o ID 1 era admin por padrão.
if (process.env.ADMIN_USERS || process.env.ADMIN_PLAYER_IDS) {
  console.warn("[Segurança] ADMIN_USERS / ADMIN_PLAYER_IDS não são mais usados. Marque o admin no banco: node tools/set-admin.js <login>");
}
const MIN_PASSWORD = 6;
// Política da Content-Security-Policy: "report-only" (só avisa no console do navegador) | "enforce" | "off"
const CSP_MODE = String(process.env.CSP_MODE || "report-only").toLowerCase();

let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  SESSION_SECRET = crypto.randomBytes(32).toString("hex");
  console.warn("[Segurança] SESSION_SECRET não definido: sessões valem só até o servidor reiniciar. Defina a env var para sessões estáveis.");
}
const TOKEN_TTL_MS = envNum("TOKEN_TTL_HOURS", 12) * 3600 * 1000;

const MAX_BODY = 64 * 1024;
const MAX_MSG_BYTES = 4000;
const MAX_WORLD_BYTES = 24000;
const MAX_PLAYERS_TOTAL = envNum("MAX_PLAYERS", 28);   // plano free do Render aguenta bem menos que 100
const MAX_WS_PER_IP = envNum("MAX_WS_PER_IP", 6);
// Banimento por tentar virar ADM adulterando o cliente. "0" = só registra no log (modo teste), não bane.
const ANTICHEAT_BAN = process.env.ANTICHEAT_BAN !== "0";
const bannedUsers = new Map();      // username -> motivo (vale na hora, mesmo antes do banco gravar)
const BAN_MESSAGE = "Esta conta foi banida por tentar adulterar o jogo (acesso de administrador).";
const UNJOINED_TIMEOUT_MS = 10 * 60 * 1000;

// Economia: "orçamento" que o jogador pode GANHAR entre saves (balde de fichas).
const MONEY_BURST = envNum("MONEY_BURST", 5000);        // ganho instantâneo máximo
const MONEY_PER_SEC = envNum("MONEY_PER_SEC", 8);       // recarga ($/s) — 480/min
const XP_BURST = envNum("XP_BURST", 600);
const XP_PER_SEC = envNum("XP_PER_SEC", 1.5);
const MAX_MONEY = 1e9;
const LEGACY_BANK_MIGRATION_MAX = 100000;               // saldo antigo do localStorage, aceito 1x

/* ---------------------------------------------------------
   MONGODB
   --------------------------------------------------------- */
let usersCollection = null;
let countersCollection = null;
let vixCollection = null;          // movimentações da moeda VIX (depósitos e saques)
let messagesCollection = null;     // mensagens do celular
let transfersCollection = null;    // transferências entre jogadores (dinheiro do banco e VIX)
let mongoReady = false;

if (MONGODB_URI) {
  const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
  client
    .connect()
    .then(async () => {
      const db = client.db("vcl");
      usersCollection = db.collection("Usuários");
      countersCollection = db.collection("counters");
      vixCollection = db.collection("vixTx");
      messagesCollection = db.collection("messages");
      transfersCollection = db.collection("transfers");
      await messagesCollection.createIndex({ conv: 1, at: -1 }).catch(() => {});
      await messagesCollection.createIndex({ to: 1, read: 1 }).catch(() => {});
      await transfersCollection.createIndex({ identifier: 1 }, { unique: true }).catch(() => {});
      await transfersCollection.createIndex({ from: 1, at: -1 }).catch(() => {});
      await transfersCollection.createIndex({ to: 1, at: -1 }).catch(() => {});
      await usersCollection.createIndex({ playerId: 1 }).catch(() => {});
      await vixCollection.createIndex({ identifier: 1 }, { unique: true, partialFilterExpression: { identifier: { $type: "string" } } }).catch(() => {});
      await vixCollection.createIndex({ userId: 1, createdAt: -1 }).catch(() => {});
      await usersCollection.createIndex({ username: 1 }, { unique: true }).catch(() => {});
      // "Boss" e "boss" são a mesma pessoa: índice único no login em minúsculas (contas antigas sem o campo ficam de fora do índice)
      await usersCollection.createIndex({ usernameLower: 1 }, { unique: true, partialFilterExpression: { usernameLower: { $type: "string" } } })
        .catch(err => console.warn("[MongoDB] índice usernameLower não criado:", err && err.message));
      mongoReady = true;
      console.log("[MongoDB] Conectado com sucesso ao banco de dados!");
    })
    .catch(err => {
      mongoReady = false;
      console.error("[MongoDB] ERRO AO CONECTAR:", err && err.message ? err.message : err);
      console.error("[MongoDB] Verifique: 1) a env var tem o valor certo; 2) em Atlas > Network Access o IP está liberado; 3) usuário/senha do Atlas.");
    });
} else {
  console.warn("[MongoDB] AVISO: nenhuma env var de conexão (esperado: MONGODB_URI, vc1 ou vcl).");
}

/* ---------------------------------------------------------
   UTILITÁRIOS
   --------------------------------------------------------- */
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const isNum = v => typeof v === "number" && Number.isFinite(v);
const cleanLog = s => String(s).replace(/[\r\n\u0000-\u001f]/g, "?").slice(0, 60);

/* IP do cliente atrás de proxy.
   Cada proxy seu ACRESCENTA, no FIM do X-Forwarded-For, o IP que ele viu. O COMEÇO da lista o próprio
   cliente escreve como quiser — por isso pegar o primeiro valor (como era antes) deixava qualquer um forjar
   o IP e burlar os limites de login, cadastro e conexões por IP.
   Aqui contamos a partir do FIM, pulando só os proxies em que você confia (TRUSTED_PROXY_HOPS):
     • só o Render na frente  → 1
     • Cloudflare + Render    → 2   (se não definir a variável, o servidor usa 2 quando vê o cabeçalho cf-ray)
   Conferir: ao receber as primeiras requisições o servidor loga "[Rede] X-Forwarded-For=... → IP usado: ...". */
let _xffLogged = 0;
function clientIp(req) {
  const direct = (req.socket && req.socket.remoteAddress) || "?";
  if (!TRUST_PROXY) return direct;
  const parts = String(req.headers["x-forwarded-for"] || "").split(",").map(x => x.trim()).filter(Boolean);
  if (!parts.length) return direct;
  const hops = TRUSTED_PROXY_HOPS_ENV != null ? TRUSTED_PROXY_HOPS_ENV : (req.headers["cf-ray"] ? 2 : 1);
  if (hops < 1) return direct;
  const ip = parts[Math.max(0, parts.length - hops)];
  const good = /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip : direct;      // lixo no cabeçalho não vira chave de limite
  if (_xffLogged < 3) {
    _xffLogged++;
    console.log("[Rede] X-Forwarded-For=\"" + cleanLog(parts.join(", ")) + "\" → IP usado: " + good + " (proxies confiáveis: " + hops +
      "). Se todos os jogadores aparecerem com o mesmo IP, ajuste TRUSTED_PROXY_HOPS.");
  }
  return good;
}

// Comparação em tempo constante (a senha segue em texto puro no banco).
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Janela deslizante: conta eventos por chave. */
function makeLimiter(windowMs) {
  const map = new Map();
  const prune = (arr, now) => {
    while (arr.length && now - arr[0] > windowMs) arr.shift();
    return arr;
  };
  return {
    count(key) {
      const arr = map.get(key);
      return arr ? prune(arr, Date.now()).length : 0;
    },
    retrySec(key) {
      const arr = map.get(key);
      if (!arr || !arr.length) return 1;
      return Math.max(1, Math.ceil((windowMs - (Date.now() - arr[0])) / 1000));
    },
    add(key) {
      const now = Date.now();
      const arr = prune(map.get(key) || [], now);
      arr.push(now);
      map.set(key, arr);
    },
    reset(key) { map.delete(key); },
    sweep() {
      const now = Date.now();
      for (const [k, arr] of map) if (!prune(arr, now).length) map.delete(k);
    }
  };
}
const loginFails = makeLimiter(10 * 60 * 1000);
const registerHits = makeLimiter(60 * 60 * 1000);
const saveHits = makeLimiter(2000);
setInterval(() => { loginFails.sweep(); registerHits.sweep(); saveHits.sweep(); econBuckets.sweep(); }, 5 * 60 * 1000).unref();

/** Balde de fichas: recarrega com o tempo, devolve quanto foi concedido. */
function refill(b, cap, perSec, now) {
  b.t = Math.min(cap, b.t + ((now - b.ts) / 1000) * perSec);
  b.ts = now;
}
function takeFrom(b, amount) {
  const granted = Math.max(0, Math.min(amount, Math.floor(b.t)));
  b.t -= granted;
  return granted;
}
/** Balde simples p/ mensagens do WebSocket: devolve true se pode. */
function allow(b, cap, perSec, cost = 1) {
  const now = Date.now();
  refill(b, cap, perSec, now);
  if (b.t < cost) return false;
  b.t -= cost;
  return true;
}
const newBucket = cap => ({ t: cap, ts: Date.now() });

const econBuckets = (() => {
  const map = new Map();
  return {
    get(username) {
      let e = map.get(username);
      if (!e) { e = { money: newBucket(MONEY_BURST), xp: newBucket(XP_BURST), seen: Date.now() }; map.set(username, e); }
      e.seen = Date.now();
      return e;
    },
    sweep() {
      const now = Date.now();
      for (const [k, e] of map) if (now - e.seen > 30 * 60 * 1000) map.delete(k);
    }
  };
})();

/* ---------------------------------------------------------
   SESSÃO (token assinado, sem estado)
   --------------------------------------------------------- */
function signToken(user) {
  const payload = Buffer.from(
    JSON.stringify({ u: user.username, id: user.playerId, exp: Date.now() + TOKEN_TTL_MS })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return payload + "." + sig;
}

function verifyToken(tok) {
  if (typeof tok !== "string" || tok.length > 500) return null;
  const i = tok.indexOf(".");
  if (i < 1) return null;
  const payload = tok.slice(0, i);
  const sig = Buffer.from(tok.slice(i + 1));
  const exp = Buffer.from(crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url"));
  if (sig.length !== exp.length || !crypto.timingSafeEqual(sig, exp)) return null;
  let p;
  try { p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch (_) { return null; }
  if (!p || typeof p.u !== "string" || !(p.exp > Date.now())) return null;
  return p;
}

function isAdminUser(doc) {
  return !!doc && doc.isAdmin === true;     // só o campo do banco; o cliente nunca consegue gravar isto
}

/* Confere a senha. Conta com pwHashed === true guarda hash (só o ADM); as outras seguem em texto puro.
   Se um ADM ainda tem a senha antiga em texto puro e acertou, devolve upgrade: true (o login converte em hash). */
const DUMMY_PASSWORD = crypto.randomBytes(16).toString("hex");
async function checkPassword(user, password) {
  const stored = String(user.password == null ? "" : user.password);
  if (user.pwHashed === true) return { ok: await verifyHash(stored, password), upgrade: false };
  const ok = safeEqual(stored, password);
  return { ok, upgrade: ok && isAdminUser(user) };
}

/* Fila por conta: dois saves da mesma conta nunca rodam ao mesmo tempo (ler → validar → gravar). */
const _userLocks = new Map();
function withLock(key, fn) {
  const prev = _userLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  _userLocks.set(key, tail);
  tail.then(() => { if (_userLocks.get(key) === tail) _userLocks.delete(key); });
  return run;
}

/* ---------------------------------------------------------
   REGRAS DO JOGO (espelham o cliente)
   --------------------------------------------------------- */
const MAX_LEVEL = 50;
const MAX_XP = 50 * MAX_LEVEL * (MAX_LEVEL - 1);
const MISSION_KEYS = ["dilo1", "dilo2", "minerIntro"];
const JOB_KEYS = ["miner"];

/* Proteção contra perda de progresso: só aceita SALVAR de quem já LEU o progresso nesta execução do servidor.
   Se o cliente falhou ao carregar (rede ruim) e começou com valores padrão, o save dele é recusado (409)
   em vez de apagar a conta. O cliente novo lê de novo e tenta salvar outra vez. */
const stateServed = new Map();   // username -> quando o progresso foi entregue

/* ----- loja de roupas: as skins são os .fbx que estão em public/assets/personagem/skins/ -----
   Só arquivos .fbx dessa pasta (subpastas como "cabelo" são ignoradas).
   "skin (3).fbx", "skin 3.fbx" e "skin3.fbx" viram a skin "3"; outros nomes viram um id a partir do nome.
   Preço: SKIN_PRICE_OVERRIDE por id; o resto usa SKIN_PRICE_DEFAULT. */
const SKIN_PRICE_OVERRIDE = { "1": 400, "2": 900, "3": 1600, "5": 2800 };
const SKIN_PRICE_DEFAULT = 1000;
let skinList = [];          // [{ id, file, price }]
let skinScanAt = 0;
function skinIdFromFile(name) {
  const m = /^skin\s*\(?\s*(\d{1,3})\s*\)?\.fbx$/i.exec(name);
  if (m) return String(+m[1]);
  const slug = name.replace(/\.fbx$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return slug || null;
}
/** nomes de arquivo → lista de skins ordenada (só .fbx; ids repetidos são ignorados) */
function buildSkinList(names) {
  const seen = new Set(), out = [];
  for (const name of names) {
    if (typeof name !== "string" || name.startsWith(".") || !/\.fbx$/i.test(name)) continue;
    const id = skinIdFromFile(name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, file: name, price: SKIN_PRICE_OVERRIDE[id] || SKIN_PRICE_DEFAULT });
  }
  out.sort((x, y) => (/^\d+$/.test(x.id) ? 0 : 1) - (/^\d+$/.test(y.id) ? 0 : 1) || (+x.id - +y.id) || x.id.localeCompare(y.id));
  return out;
}

/* ----- as skins agora moram no CDN (repositório de assets), não mais no disco do servidor -----
   O endereço abaixo é copiado de src/01-core.js pelo build.js (node build.js). Se a pasta local
   public/assets/personagem/skins/ existir com .fbx, ela ainda tem prioridade (compatibilidade). */
const ASSET_CDN_BASE = process.env.ASSET_CDN_BASE || "https://cdn.jsdelivr.net/gh/LoupaUchiraMayuzumy/coco@v6";
if (/\/gh\//.test(ASSET_CDN_BASE) && !/@[0-9a-f]{40}(?:\/|$)/i.test(ASSET_CDN_BASE)) {
  console.warn("[Segurança] ASSET_CDN_BASE aponta para uma TAG (@vN), que o dono do repositório pode mover. Fixe no hash completo do commit (@<40 caracteres>) para ninguém poder trocar os arquivos depois.");
}
let remoteSkinFiles = [];      // .fbx achados em <CDN>/personagem/skins/
let remoteSkinsAt = 0, remoteSkinsBusy = false;
/* Fontes para listar o repositório de assets (tenta em ordem até uma devolver .fbx em personagem/skins/):
   1) jsDelivr (API nova)  2) jsDelivr (API antiga)  3) API do GitHub (árvore do repositório, sem cache de CDN).
   ASSET_SKINS_API (testes / espelho) substitui todas. GITHUB_TOKEN é opcional (sobe o limite da API do GitHub). */
function skinsApiUrls() {
  if (process.env.ASSET_SKINS_API) return [process.env.ASSET_SKINS_API];
  const m = /\/gh\/([^/]+)\/([^/@]+)@([^/]+)/.exec(ASSET_CDN_BASE);
  if (!m) return [];
  const [, owner, repo, ref] = m;
  return [
    "https://data.jsdelivr.com/v1/packages/gh/" + owner + "/" + repo + "@" + ref + "?structure=flat",
    "https://data.jsdelivr.com/v1/package/gh/" + owner + "/" + repo + "@" + ref + "/flat",
    "https://api.github.com/repos/" + owner + "/" + repo + "/git/trees/" + encodeURIComponent(ref) + "?recursive=1"
  ];
}
/** Pega os caminhos de arquivo de qualquer um dos formatos (jsDelivr: files[].name · GitHub: tree[].path) */
function pathsFromListing(j) {
  const out = [];
  if (j && Array.isArray(j.files)) for (const f of j.files) if (f && typeof f.name === "string") out.push(f.name);
  if (j && Array.isArray(j.tree)) for (const f of j.tree) if (f && f.type === "blob" && typeof f.path === "string") out.push(f.path);
  return out;
}
async function fetchListing(url) {
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const headers = { Accept: "application/json", "User-Agent": "gta-online-mobile-server" };
    if (process.env.GITHUB_TOKEN && /^https:\/\/api\.github\.com\//.test(url)) headers.Authorization = "Bearer " + process.env.GITHUB_TOKEN;
    const r = await fetch(url, { signal: ctrl.signal, headers });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    if (j && j.truncated) console.warn("[Skins] a listagem veio truncada (repositório muito grande): pode faltar skin");
    return pathsFromListing(j);
  } finally { clearTimeout(timer); }
}
async function refreshRemoteSkins() {
  const urls = skinsApiUrls();
  if (!urls.length || remoteSkinsBusy) return;
  remoteSkinsBusy = true; remoteSkinsAt = Date.now();
  try {
    let sawAssetsPrefix = false, answered = false;
    for (const url of urls) {
      try {
        const paths = await fetchListing(url);
        answered = true;
        const names = [];
        for (const p of paths) {
          if (/^\/?assets\/personagem\/skins\/[^/]+\.fbx$/i.test(p)) sawAssetsPrefix = true;
          const m = /^\/?personagem\/skins\/([^/]+\.fbx)$/i.exec(p);   // só a pasta, sem subpastas (cabelos/)
          if (m) names.push(m[1]);
        }
        if (names.length) {
          remoteSkinFiles = names;
          console.log("[Skins] " + names.length + " .fbx encontrados no CDN (" + new URL(url).hostname + ")");
          return;
        }
      } catch (err) {
        console.warn("[Skins] não consegui listar em " + (function () { try { return new URL(url).hostname; } catch (_) { return url; } })() + ":", err && err.message);
      }
    }
    if (sawAssetsPrefix) console.warn("[Skins] as skins estão em assets/personagem/skins/ no repositório, mas o jogo pede <CDN>/personagem/skins/. Mova o CONTEÚDO de assets/ para a raiz do repositório (ou ajuste ASSET_CDN_BASE) e crie uma tag nova.");
    else if (answered) console.warn("[Skins] o repositório respondeu mas não tem .fbx em personagem/skins/ nessa tag/commit");
    else console.warn("[Skins] nenhuma fonte respondeu; tento de novo em 1 minuto");
  } finally {
    remoteSkinsBusy = false;
    scanSkins();
  }
}
function scanSkins() {
  skinScanAt = Date.now();
  const dirs = [path.join(PUBLIC_DIR, "assets", "personagem", "skins"), path.join(ROOT, "assets", "personagem", "skins")];
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    const out = buildSkinList(entries.filter(e => e.isFile()).map(e => e.name));   // só arquivos, sem entrar em subpastas
    if (out.length) { skinList = out; return; }
  }
  skinList = buildSkinList(remoteSkinFiles);
  // sem pasta local: mantém a lista do CDN atualizada (10 min; se ainda está vazia, tenta de novo a cada 1 min)
  const age = Date.now() - remoteSkinsAt;
  if (!remoteSkinsBusy && age > (remoteSkinFiles.length ? 10 * 60 * 1000 : 60 * 1000)) refreshRemoteSkins();
}
function skinPriceOf(id) {
  const k = String(id);
  const it = skinList.find(x => x.id === k);
  if (it) return it.price;
  return (!skinList.length && /^\d{1,3}$/.test(k)) ? (SKIN_PRICE_OVERRIDE[k] || SKIN_PRICE_DEFAULT) : null;   // pasta vazia/ausente: aceita só ids numéricos
}
scanSkins();
setInterval(scanSkins, 60000).unref();
const SKIN_TONES = [0xf5dcc4, 0xf0d0b0, 0xe0b892, 0xd4a574, 0xc48a5a, 0x8d5524, 0x4a2c1a];
const SKIN_TONE_DEFAULT = 0xe0b892;
function cleanSkins(doc) {
  const out = { owned: [], equipped: "default", tone: SKIN_TONE_DEFAULT };
  if (!doc || typeof doc !== "object") return out;
  if (Array.isArray(doc.owned)) for (const id of doc.owned.slice(0, 16)) { const k = String(id); if (skinPriceOf(k) != null && !out.owned.includes(k)) out.owned.push(k); }
  if (typeof doc.tone === "number" && SKIN_TONES.includes(doc.tone >>> 0)) out.tone = doc.tone >>> 0;
  if (typeof doc.equipped === "string" && (doc.equipped === "default" || out.owned.includes(doc.equipped))) out.equipped = doc.equipped;
  return out;
}
const INV_SLOTS = 15;
const AMMO_STACK_MAX = { pistol: 6 * 30, ak47: 30 * 30 };
const WEAPON_MAX_DURABILITY = { pistol: 250, ak47: 1000 };
const PLAYER_MAX_ARMOR = 100;

// id -> regras de campos permitidos no slot do inventário
const ITEM_RULES = {
  pistol: { shots: WEAPON_MAX_DURABILITY.pistol },
  ak47: { shots: WEAPON_MAX_DURABILITY.ak47 },
  grenade: { count: 30 },
  vest: { armor: PLAYER_MAX_ARMOR },
  ammo_pistol: { count: AMMO_STACK_MAX.pistol },
  ammo_ak47: { count: AMMO_STACK_MAX.ak47 },
  energy: { count: 30 },
  snack: { count: 30 },
  soda: { count: 30 },
  // vendidos pela gangue Verde (antes os ids d1/d2/d3 não estavam aqui e o servidor apagava a compra ao salvar)
  maconha: { count: 30 },
  cocaina: { count: 30 },
  mdma: { count: 30 }
};

function levelFromXp(xp) {
  let L = 1;
  while (L < MAX_LEVEL && xp >= 50 * (L + 1) * L) L++;
  return L;
}

function cleanMissionsDone(src) {
  const out = {};
  if (src && typeof src === "object") for (const k of MISSION_KEYS) if (src[k] === true) out[k] = true;
  return out;
}

/** Inventário vindo do cliente → versão limpa (ids/campos/limites válidos). */
function sanitizeInventory(inv, who) {
  if (!Array.isArray(inv)) return null;
  const out = [];
  let dropped = 0;
  for (let i = 0; i < Math.min(inv.length, INV_SLOTS); i++) {
    const it = inv[i];
    if (!it || typeof it !== "object") { out.push(null); continue; }
    const rule = typeof it.id === "string" && Object.prototype.hasOwnProperty.call(ITEM_RULES, it.id) ? ITEM_RULES[it.id] : null;
    if (!rule) { out.push(null); dropped++; continue; }
    const e = { id: it.id };
    if (rule.shots != null) e.shots = isNum(it.shots) ? clamp(Math.floor(it.shots), 0, rule.shots) : 0;
    if (rule.armor != null) e.armor = isNum(it.armor) ? clamp(it.armor, 0, rule.armor) : rule.armor;
    if (rule.count != null && it.count != null) e.count = isNum(it.count) ? clamp(Math.floor(it.count), 1, rule.count) : 1;
    if (it.mission === true) e.mission = true;          // item entregue por missão
    out.push(e);
  }
  while (out.length < INV_SLOTS) out.push(null);
  if (dropped) console.warn("[Validação] itens inválidos removidos do inventário de", cleanLog(who), "x" + dropped);
  return out;
}

function publicPlayer(doc) {
  if (!doc) return null;
  const xp = typeof doc.xp === "number" ? doc.xp : 0;
  return {
    playerId: doc.playerId,
    id: doc.playerId,
    username: doc.username,
    admin: isAdminUser(doc),
    money: typeof doc.money === "number" ? doc.money : 100,
    bank: typeof doc.bank === "number" ? doc.bank : null,   // null = conta antiga, ainda sem saldo no servidor
    bankRev: Number.isInteger(doc.bankRev) ? doc.bankRev : 0,   // muda a cada depósito/saque no balcão
    vix: isNum(doc.vix) ? Math.max(0, Math.floor(doc.vix)) : 0,   // moeda VIX (dinheiro real): só o servidor altera
    ammo: doc.ammo || { pistol: 0, ak47: 0 },
    inventory: Array.isArray(doc.inventory) ? doc.inventory : [],
    playerVest: !!doc.playerVest,
    playerArmor: typeof doc.playerArmor === "number" ? doc.playerArmor : 0,
    xp,
    level: levelFromXp(xp),
    missionsDone: cleanMissionsDone(doc.missionsDone),
    job: JOB_KEYS.includes(doc.job) ? doc.job : null,
    skins: cleanSkins(doc.skins)
  };
}

/** Valida o save do cliente e devolve o $set final (já com limites aplicados). */
function buildPlayerUpdate(user, body, admin) {
  const update = { updatedAt: new Date() };
  const who = user.username;

  /* ----- dinheiro na mão -----
     O saldo do BANCO é só do servidor (depósito, saque e transferência passam por /phone/*): o que o cliente
     manda em "bank" não é gravado — senão um save antigo apagaria (ou duplicaria) uma transferência.
     Única exceção: a migração, uma vez, do saldo que antes ficava só no aparelho. */
  const prevMoney = isNum(user.money) ? user.money : 100;
  const bankKnown = isNum(user.bank);
  const prevBank = bankKnown ? user.bank : 0;
  const curRev = Number.isInteger(user.bankRev) ? user.bankRev : 0;

  let money = isNum(body.money) ? clamp(Math.floor(body.money), 0, MAX_MONEY) : prevMoney;
  let bank = prevBank;
  let migratedBank = 0;
  if (!bankKnown && isNum(body.bank)) {
    bank = migratedBank = clamp(Math.floor(body.bank), 0, LEGACY_BANK_MIGRATION_MAX);
    update.bank = bank;
  }

  // save que saiu antes de um depósito/saque (ou jogo antigo em cache tentando depositar): não mexe no dinheiro
  const staleRev = Number.isInteger(body.bankRev) && body.bankRev !== curRev;
  const oldClientBankOp = body.bankRev === undefined && bankKnown && isNum(body.bank) &&
    money !== prevMoney && money - prevMoney === prevBank - Math.floor(body.bank);
  if (staleRev || oldClientBankOp) money = prevMoney;

  if (!admin) {
    const inc = money - prevMoney;
    if (inc > 0) {
      const b = econBuckets.get(who).money;
      refill(b, MONEY_BURST, MONEY_PER_SEC, Date.now());
      const granted = takeFrom(b, inc);
      if (inc > granted) {
        console.warn("[Anti-cheat] ganho de dinheiro limitado:", cleanLog(who), "pediu +" + inc, "concedido +" + granted);
        money -= inc - granted;
      }
    }
  }
  update.money = money;

  /* ----- XP / nível ----- */
  if (isNum(body.xp)) {
    const prevXp = isNum(user.xp) ? user.xp : 0;
    let xp = clamp(Math.floor(body.xp), 0, MAX_XP);
    if (!admin && xp > prevXp) {
      const b = econBuckets.get(who).xp;
      refill(b, XP_BURST, XP_PER_SEC, Date.now());
      const granted = takeFrom(b, xp - prevXp);
      if (prevXp + granted < xp) console.warn("[Anti-cheat] ganho de XP limitado:", cleanLog(who));
      xp = prevXp + granted;
    }
    update.xp = xp;
    update.level = levelFromXp(xp);
  }

  /* ----- inventário / munição / colete ----- */
  const inv = sanitizeInventory(body.inventory, who);
  if (inv) update.inventory = inv;
  if (body.ammo && typeof body.ammo === "object") {
    update.ammo = {
      pistol: isNum(body.ammo.pistol) ? clamp(Math.floor(body.ammo.pistol), 0, AMMO_STACK_MAX.pistol * INV_SLOTS) : 0,
      ak47: isNum(body.ammo.ak47) ? clamp(Math.floor(body.ammo.ak47), 0, AMMO_STACK_MAX.ak47 * INV_SLOTS) : 0
    };
  }
  if (typeof body.playerVest === "boolean") update.playerVest = body.playerVest;
  if (isNum(body.playerArmor)) update.playerArmor = clamp(body.playerArmor, 0, PLAYER_MAX_ARMOR);

  /* ----- skins da loja de roupas -----
     Antes: cada skin nova só exigia "saldo >= preço" e NADA era cobrado — dava pra pegar todas de graça
     (uma por save, ou várias de uma vez). Agora:
       1) as skins novas de um save precisam caber JUNTAS no patrimônio anterior;
       2) o preço tem que ter saído do saldo neste mesmo save (o cliente desconta e manda skin+saldo juntos);
          o que faltar é COBRADO pelo servidor (tolerância de 50%: ganho que chegou junto com a compra).
     Contas antigas (sem skinsAudited): no 1º save só vale a regra antiga, sem cobrar — skins que o jogador
     já tinha comprado só no aparelho (antes de existir o salvamento no servidor) não podem ser cobradas de novo. */
  if (body.skins && typeof body.skins === "object") {
    const prevSk = cleanSkins(user.skins);
    const nextSk = cleanSkins(body.skins);
    const prevWealth = prevMoney + prevBank + migratedBank;
    const migrating = user.skinsAudited !== true;
    const owned = prevSk.owned.slice();
    let budget = prevWealth, cost = 0;
    for (const id of nextSk.owned) {
      if (owned.includes(id)) continue;
      const price = skinPriceOf(id);
      if (admin) { owned.push(id); continue; }
      if (budget < price) { console.warn("[Anti-cheat] skin recusada:", cleanLog(who), "id", id); continue; }
      owned.push(id);
      if (!migrating) { budget -= price; cost += price; }
    }
    if (cost > 0) {
      const paid = clamp(prevMoney + prevBank - (money + bank), 0, cost);      // quanto o cliente já descontou neste save
      const short = cost - paid;
      if (short > cost * 0.5) {
        const fromMoney = Math.min(money, short);
        money -= fromMoney;
        const fromBank = Math.min(bank, short - fromMoney);
        bank -= fromBank;
        console.warn("[Anti-cheat] skin sem pagamento: cobrado +" + short, cleanLog(who));
        update.money = money;
        if (fromBank > 0) {
          if (update.bank !== undefined) update.bank = bank;       // migração: o campo ainda não existia
          else update.$bankCharge = fromBank;                      // desconta com $inc (não atropela transferência)
        }
      }
    }
    if (migrating) update.skinsAudited = true;
    update.skins = { owned, equipped: owned.includes(nextSk.equipped) ? nextSk.equipped : "default", tone: nextSk.tone };
  }

  /* ----- emprego / missões (só marca como feita, nunca desfaz) ----- */
  if (body.job === null || body.job === "") update.job = null;
  else if (typeof body.job === "string" && JOB_KEYS.includes(body.job)) update.job = body.job;
  if (body.missionsDone && typeof body.missionsDone === "object") {
    // Jogador comum: só marca como feita, nunca desfaz. Admin (debug): o que o cliente manda vale
    // por inteiro — senão "resetar missão" / "ir pra missão 2" no debug era desfeito pelo servidor.
    const done = admin ? {} : cleanMissionsDone(user.missionsDone);
    Object.assign(done, cleanMissionsDone(body.missionsDone));
    update.missionsDone = done;
  }
  return update;
}

/* ---------------------------------------------------------
   HTTP: respostas, CORS, corpo
   --------------------------------------------------------- */
function corsHeaders(req) {
  const o = req.headers.origin;
  if (!o || !ALLOWED_ORIGINS.has(o)) return {};   // mesma origem não precisa de CORS
  return {
    "Access-Control-Allow-Origin": o,
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  };
}

function securityHeaders() {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()"
  };
}

function sendJson(req, res, status, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...securityHeaders(),
    ...corsHeaders(req),
    ...(extra || {})
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        const j = JSON.parse(raw);
        if (!j || typeof j !== "object" || Array.isArray(j)) return reject(new Error("invalid json"));
        resolve(j);
      } catch (_) {
        reject(new Error("invalid json"));
      }
    });
    req.on("error", reject);
  });
}

function formatPlayerId(n) {
  const num = Math.max(1, Math.floor(Number(n) || 1));
  return String(num).padStart(10, "0");
}

async function nextPlayerId() {
  const r = await countersCollection.findOneAndUpdate(
    { _id: "playerId" },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" }
  );
  const seq = (r && r.seq) || 1;
  return formatPlayerId(seq);
}

/* ---------------------------------------------------------
   API
   --------------------------------------------------------- */
const RESERVED_NAMES = new Set(["adm", "admin", "administrador", "administrator", "sistema", "system", "servidor", "server", "moderador", "mod", "gm", "staff", "suporte", "dono", "owner"]);
// "A d.m_i-n" e "ADMIN" caem no mesmo nome reservado
const nameSkeleton = s => String(s).normalize("NFKC").toLowerCase().replace(/[\s._\-]+/g, "");
const isReservedName = s => RESERVED_NAMES.has(nameSkeleton(s));

async function handleApi(req, res, urlPath) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders(), ...corsHeaders(req) });
    res.end();
    return true;
  }

  if (!mongoReady || !usersCollection) {
    sendJson(req, res, 503, { detail: "Banco de dados ainda não conectou. Tente de novo em instantes." });
    return true;
  }

  const ip = clientIp(req);

  /* ---------- POST /auth/register ---------- */
  if (req.method === "POST" && urlPath === "/auth/register") {
    let body;
    try { body = await readBody(req); } catch (_) {
      sendJson(req, res, 400, { detail: "JSON inválido." });
      return true;
    }
    if (hasAdminClaim(body)) {                       // ainda não existe conta (nada a banir): recusa e registra
      console.warn("[Anti-cheat] cadastro com campo de admin, ip=" + cleanLog(ip));
      sendJson(req, res, 400, { detail: "Requisição inválida." });
      return true;
    }
    if (typeof body.username !== "string" || typeof body.password !== "string") {
      sendJson(req, res, 400, { detail: "Dados inválidos." });
      return true;
    }
    const username = body.username.normalize("NFKC").trim();
    const password = body.password;

    if (registerHits.count(ip) >= 5) {
      sendJson(req, res, 429, { detail: "Muitas contas criadas deste aparelho/rede. Tente mais tarde." }, { "Retry-After": String(registerHits.retrySec(ip)) });
      return true;
    }
    if (username.length < 3) { sendJson(req, res, 400, { detail: "Login precisa ter pelo menos 3 caracteres." }); return true; }
    if (username.length > 32) { sendJson(req, res, 400, { detail: "Login pode ter no máximo 32 caracteres." }); return true; }
    // Só alfabeto latino (com acentos): letras de outros alfabetos que imitam as latinas (ex.: "а" cirílico) enganam os outros jogadores
    if (!/^[\p{Script=Latin}0-9_.\- ]+$/u.test(username) || /\s{2,}/.test(username)) {
      sendJson(req, res, 400, { detail: "Login só pode ter letras (A-Z, com acentos), números, espaço, _ . e -." });
      return true;
    }
    if (isReservedName(username)) {
      sendJson(req, res, 400, { detail: "Este login é reservado. Escolha outro." });
      return true;
    }
    if (password.length < MIN_PASSWORD) { sendJson(req, res, 400, { detail: "Senha precisa ter pelo menos " + MIN_PASSWORD + " caracteres." }); return true; }
    if (password.length > 64) { sendJson(req, res, 400, { detail: "Senha pode ter no máximo 64 caracteres." }); return true; }

    registerHits.add(ip);
    // collation strength 2 = sem diferenciar maiúscula/minúscula (pega também contas antigas, sem usernameLower)
    const existing = await usersCollection.findOne({ username }, { projection: { _id: 1 }, collation: { locale: "en", strength: 2 } });
    if (existing) {
      sendJson(req, res, 409, { detail: "Este login já está em uso. Escolha outro." });
      return true;
    }
    const playerId = await nextPlayerId();
    const doc = {
      username,
      usernameLower: username.toLowerCase(),
      password, // texto puro (decisão do projeto) — só a senha do ADM vira hash (no login dele)
      playerId,
      money: 100,
      bank: 0,
      vix: 0,
      ammo: { pistol: 0, ak47: 0 },
      inventory: [],
      playerVest: false,
      playerArmor: 0,
      xp: 0,
      level: 1,
      missionsDone: {},
      job: null,
      skins: { owned: [], equipped: "default", tone: SKIN_TONE_DEFAULT },
      skinsAudited: true,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    try {
      await usersCollection.insertOne(doc);
    } catch (err) {
      if (err && err.code === 11000) {
        sendJson(req, res, 409, { detail: "Este login já está em uso. Escolha outro." });
        return true;
      }
      console.error("[API] register insert:", err);
      sendJson(req, res, 500, { detail: "Erro ao criar conta." });
      return true;
    }
    console.log("[API] register", cleanLog(username), playerId);
    sendJson(req, res, 201, {
      playerId, id: playerId, username,
      admin: isAdminUser(doc),
      token: signToken(doc)
    });
    return true;
  }

  /* ---------- POST /auth/login ---------- */
  if (req.method === "POST" && urlPath === "/auth/login") {
    let body;
    try { body = await readBody(req); } catch (_) {
      sendJson(req, res, 400, { detail: "JSON inválido." });
      return true;
    }
    if (typeof body.username !== "string" || typeof body.password !== "string") {
      sendJson(req, res, 400, { detail: "Dados inválidos." });   // bloqueia objetos tipo {"$ne":""}
      return true;
    }
    const username = body.username.trim();
    const password = body.password;
    if (!username || !password) { sendJson(req, res, 400, { detail: "Preencha login e senha." }); return true; }
    if (username.length > 64 || password.length > 128) { sendJson(req, res, 401, { detail: "Login ou senha incorretos." }); return true; }

    const kPair = "p:" + ip + "|" + username.toLowerCase();
    const kIp = "i:" + ip;
    const kUser = "u:" + username.toLowerCase();
    if (loginFails.count(kPair) >= 6 || loginFails.count(kIp) >= 40 || loginFails.count(kUser) >= 25) {
      const wait = Math.max(loginFails.retrySec(kPair), 30);
      sendJson(req, res, 429, { detail: "Muitas tentativas. Aguarde alguns minutos e tente de novo." }, { "Retry-After": String(wait) });
      return true;
    }

    const user = await usersCollection.findOne({ username });
    let pw = { ok: false, upgrade: false };
    if (user) pw = await checkPassword(user, password);
    else safeEqual(DUMMY_PASSWORD, password);          // mesmo trabalho com login inexistente (não revela pelo tempo)
    if (!user || !pw.ok) {
      loginFails.add(kPair); loginFails.add(kIp); loginFails.add(kUser);
      sendJson(req, res, 401, { detail: "Login ou senha incorretos." });
      return true;
    }
    if (isBanned(user)) {                       // só depois de acertar a senha (não revela quem está banido)
      sendJson(req, res, 403, { detail: BAN_MESSAGE, banned: true });
      return true;
    }
    loginFails.reset(kPair);
    if (pw.upgrade) {                           // ADM com senha ainda em texto puro: converte em hash agora
      try {
        await usersCollection.updateOne({ _id: user._id }, { $set: { password: await hashPassword(password), pwHashed: true } });
        console.log("[Segurança] senha do ADM", cleanLog(username), "convertida em hash (scrypt)");
      } catch (e) { console.error("[Segurança] não consegui gravar o hash do ADM:", e && e.message); }
    }
    if (isAdminUser(user)) console.log("[ADMIN] login", cleanLog(username), "ip=" + cleanLog(ip));
    console.log("[API] login", cleanLog(username), user.playerId);
    sendJson(req, res, 200, {
      playerId: user.playerId,
      id: user.playerId,
      username: user.username,
      admin: isAdminUser(user),
      token: signToken(user)
    });
    return true;
  }

  /* ---------- GET | POST /player/:username (exige token) ---------- */
  const playerMatch = urlPath.match(/^\/player\/([^/]+)$/);
  if (playerMatch) {
    const username = playerMatch[1];
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
    const sess = m ? verifyToken(m[1]) : null;
    if (!sess || sess.u !== username) {
      sendJson(req, res, 401, { detail: "Sessão inválida ou expirada." });
      return true;
    }
    const user = await usersCollection.findOne({ username: sess.u });
    if (!user) {
      sendJson(req, res, 401, { detail: "Sessão inválida." });
      return true;
    }
    if (isBanned(user)) {
      sendJson(req, res, 403, { detail: BAN_MESSAGE, banned: true });
      return true;
    }

    if (req.method === "GET") {
      stateServed.set(sess.u, Date.now());
      sendJson(req, res, 200, publicPlayer(user));
      return true;
    }

    if (req.method === "POST") {
      if (!stateServed.has(sess.u)) {
        sendJson(req, res, 409, { detail: "Carregue o progresso antes de salvar.", code: "state_not_loaded" });
        return true;
      }
      if (saveHits.count(sess.u) >= 8) {
        sendJson(req, res, 429, { detail: "Salvando rápido demais." }, { "Retry-After": "2" });
        return true;
      }
      saveHits.add(sess.u);
      let body;
      try { body = await readBody(req); } catch (_) {
        sendJson(req, res, 400, { detail: "JSON inválido." });
        return true;
      }
      if (!isAdminUser(user) && hasAdminClaim(body)) {         // save autenticado com campo de admin = adulteração
        await banAccount(user.username, "admin_claim", "save", ip);
        sendJson(req, res, 403, { detail: BAN_MESSAGE, banned: true });
        return true;
      }
      await withLock(sess.u, async () => {      // lê → valida → grava sem outro save da mesma conta no meio
        const cur = await usersCollection.findOne({ _id: user._id });
        if (!cur || isBanned(cur)) { sendJson(req, res, 403, { detail: BAN_MESSAGE, banned: true }); return; }
        const update = buildPlayerUpdate(cur, body, isAdminUser(cur));
        const bankCharge = update.$bankCharge; delete update.$bankCharge;
        await usersCollection.updateOne({ _id: user._id }, bankCharge ? { $set: update, $inc: { bank: -bankCharge } } : { $set: update });
        if (update.skins) {   // avisa quem está perto: trocou / comprou skin
          for (const [cid, c] of clients) {
            if (c.username !== user.username) continue;
            c.skin = update.skins.equipped; c.tone = update.skins.tone;
            broadcast({ type: "skin", id: cid, skin: c.skin, tone: c.tone }, cid);
          }
        }
        const fresh = await usersCollection.findOne({ _id: user._id });
        sendJson(req, res, 200, publicPlayer(fresh));
      });
      return true;
    }
  }

  return false;
}

/* ---------------------------------------------------------
   ARQUIVOS ESTÁTICOS
   --------------------------------------------------------- */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".fbx": "application/octet-stream",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".opus": "audio/ogg; codecs=opus",
  ".flac": "audio/flac",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8"
};
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".svg", ".txt", ".gltf"]);
// .fbx/.glb: sempre revalida (ETag → 304 barato). Assim, trocar um modelo pelo arquivo novo funciona na hora.
const NO_CACHE = new Set([".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".fbx", ".glb"]);

// Layout antigo (tudo na raiz, sem public/): só estes arquivos e a pasta assets/ são servidos.
const FLAT_ALLOW = new Set(["index.html", "game.js", "sw.js", "manifest.json", "styles.css", "css/styles.css", "js/game.js"]);
const ALIASES = { "js/game.js": "game.js", "css/styles.css": "styles.css" };

function inside(base, full) {
  const rel = path.relative(base, full);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveStatic(urlPath) {
  let rel = urlPath.replace(/^\/+/, "");
  if (rel === "") rel = "index.html";
  if (rel.includes("\0") || rel.includes("\\")) return null;
  const segs = rel.split("/");
  if (segs.some(s => s === ".." || s.startsWith("."))) return null;           // dotfiles e traversal
  if (segs.some(s => s === "node_modules" || s === "src")) return null;
  const lower = rel.toLowerCase();
  if (SERVING_ROOT_DIR && !FLAT_ALLOW.has(lower) && !lower.startsWith("assets/")) return null;
  const ext = path.extname(lower);
  if (!MIME[ext]) return null;                                                 // só tipos conhecidos

  const candidates = [path.join(PUBLIC_DIR, rel)];
  if (SERVING_ROOT_DIR && ALIASES[lower]) candidates.push(path.join(ROOT, ALIASES[lower]));
  if (!SERVING_ROOT_DIR && lower.startsWith("assets/")) candidates.push(path.join(ROOT, rel)); // assets/ fora de public/
  for (const c of candidates) {
    const full = path.normalize(c);
    const base = full.startsWith(LEGACY_ASSETS_DIR + path.sep) ? ROOT : PUBLIC_DIR;
    if (!inside(base, full)) continue;
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch (_) {}
  }
  return null;
}

const gzCache = new Map(); // arquivo -> { mtimeMs, size, buf }

/* Content-Security-Policy da página principal. Os <script> inline do index.html entram pelo hash (sha256), então
   não precisa de 'unsafe-inline' em script. O jogo só fala com o próprio servidor e com o jsdelivr (three.js e assets).
   style-src tem 'unsafe-inline' porque a interface monta painéis com style="..." em HTML.
   CSP_MODE: "report-only" (padrão: só avisa no console, não quebra nada) → confira o console → "enforce". */
const cspCache = new Map();
function cspHeaderFor(filePath, st) {
  if (CSP_MODE === "off") return null;
  let c = cspCache.get(filePath);
  if (!c || c.mtimeMs !== st.mtimeMs) {
    const hashes = [];
    try {
      fs.readFileSync(filePath, "utf8").replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (all, attrs, body) => {
        if (!/\bsrc\s*=/i.test(attrs) && body.trim()) hashes.push("'sha256-" + crypto.createHash("sha256").update(body).digest("base64") + "'");
        return all;
      });
    } catch (_) {}
    const cdn = "https://cdn.jsdelivr.net";
    const policy = [
      "default-src 'self'",
      "script-src 'self' " + cdn + " " + hashes.join(" "),
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: " + cdn,
      "media-src 'self' data: blob: " + cdn,
      "font-src 'self' data: " + cdn,
      "connect-src 'self' ws: wss: " + cdn + " https://data.jsdelivr.com",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'"
    ].join("; ");
    c = { mtimeMs: st.mtimeMs, policy };
    cspCache.set(filePath, c);
  }
  return [CSP_MODE === "enforce" ? "Content-Security-Policy" : "Content-Security-Policy-Report-Only", c.policy];
}

function sendFile(req, res, filePath) {
  let st;
  try { st = fs.statSync(filePath); } catch (_) { return send404(req, res); }
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const etag = 'W/"' + st.size.toString(16) + "-" + Math.floor(st.mtimeMs).toString(16) + '"';
  const headers = {
    "Content-Type": type,
    "ETag": etag,
    "Last-Modified": st.mtime.toUTCString(),
    "Cache-Control": NO_CACHE.has(ext) ? "no-cache" : "public, max-age=86400",
    "Accept-Ranges": "bytes",
    ...securityHeaders()
  };
  if (path.basename(filePath) === "sw.js") headers["Service-Worker-Allowed"] = "/";
  if (ext === ".html") { const csp = cspHeaderFor(filePath, st); if (csp) headers[csp[0]] = csp[1]; }

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  const wantsGzip = COMPRESSIBLE.has(ext) && st.size > 512 && st.size < 8 * 1024 * 1024 &&
    /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""));
  if (wantsGzip) {
    let c = gzCache.get(filePath);
    if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
      c = { mtimeMs: st.mtimeMs, size: st.size, buf: zlib.gzipSync(fs.readFileSync(filePath), { level: 6 }) };
      gzCache.set(filePath, c);
    }
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    headers["Content-Length"] = c.buf.length;
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : c.buf);
    return;
  }

  // Range (Safari exige p/ áudio/vídeo)
  const rm = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
  if (rm && (rm[1] || rm[2])) {
    let start, end;
    if (rm[1] === "") { start = Math.max(0, st.size - Number(rm[2])); end = st.size - 1; }
    else { start = Number(rm[1]); end = rm[2] === "" ? st.size - 1 : Math.min(Number(rm[2]), st.size - 1); }
    if (start > end || start >= st.size) {
      res.writeHead(416, { "Content-Range": "bytes */" + st.size });
      res.end();
      return;
    }
    headers["Content-Range"] = "bytes " + start + "-" + end + "/" + st.size;
    headers["Content-Length"] = end - start + 1;
    res.writeHead(206, headers);
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  headers["Content-Length"] = st.size;
  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(filePath).on("error", () => res.destroy()).pipe(res);
}

function send404(req, res) {
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...securityHeaders() });
  res.end("404 Not Found");
}

/* ---------------------------------------------------------
   DOAÇÕES (SyncPay · Pix)  — docs: https://docs.syncpayments.com.br
   A chave PRIVADA fica só aqui no servidor (variável de ambiente).
   Nunca vai para o navegador, para o game.js nem para o git.
     SYNCPAY_CLIENT_ID       chave pública
     SYNCPAY_CLIENT_SECRET   chave privada
     SYNCPAY_WEBHOOK_TOKEN   token do webhook (aparece uma única vez ao criar o webhook)
     SYNCPAY_BASE_URL        (opcional) padrão https://api.syncpayments.com.br
     DONATE_MIN / DONATE_MAX limites em reais (padrão 1 e 500)
   Como o pagamento é confirmado: a SyncPay avisa POST /donate/webhook.
   A API de consulta aceita no MÁXIMO 5 chamadas por transação, então ela só
   serve de contingência (até 3 consultas espaçadas) e nunca em loop.
   --------------------------------------------------------- */
const SYNCPAY_BASE_URL = (process.env.SYNCPAY_BASE_URL || "https://api.syncpayments.com.br").replace(/\/+$/, "");
const SYNCPAY_CLIENT_ID = process.env.SYNCPAY_CLIENT_ID || "";
const SYNCPAY_CLIENT_SECRET = process.env.SYNCPAY_CLIENT_SECRET || "";
const SYNCPAY_WEBHOOK_TOKEN = process.env.SYNCPAY_WEBHOOK_TOKEN || "";
// Credencial de SAQUE (cash-out): a SyncPay a emite à parte da de recebimento. Sem ela, usa a de recebimento.
const SYNCPAY_CASHOUT_CLIENT_ID = process.env.SYNCPAY_CASHOUT_CLIENT_ID || "";
const SYNCPAY_CASHOUT_CLIENT_SECRET = process.env.SYNCPAY_CASHOUT_CLIENT_SECRET || "";
const DONATE_ENABLED = !!(SYNCPAY_CLIENT_ID && SYNCPAY_CLIENT_SECRET);
const DONATE_MIN = envNum("DONATE_MIN", 1);
const DONATE_MAX = envNum("DONATE_MAX", 500);
const donateHits = makeLimiter(10 * 60 * 1000);   // 8 Pix gerados por IP a cada 10 min
const donations = new Map();                      // identifier -> { amount, status, created, checks, lastCheck }
setInterval(() => {
  donateHits.sweep();
  const old = Date.now() - 2 * 3600 * 1000;
  for (const [k, v] of donations) if (v.created < old) donations.delete(k);
}, 5 * 60 * 1000).unref();
if (!DONATE_ENABLED) console.warn("[Doação] SYNCPAY_CLIENT_ID / SYNCPAY_CLIENT_SECRET não definidos: doações desativadas.");
else if (!SYNCPAY_WEBHOOK_TOKEN) console.warn("[Doação] SYNCPAY_WEBHOOK_TOKEN não definido: o pagamento só será confirmado pela consulta de contingência (lenta).");

/* ---- Adaptador SyncPay: se a API deles mudar, só esta parte precisa mexer ---- */
const SYNCPAY_PATHS = {
  auth: "/api/partner/v1/auth-token",
  cashIn: "/api/partner/v1/cash-in",
  status: id => "/api/partner/v1/transaction/" + encodeURIComponent(id)
};

async function syncpayCall(method, apiPath, body, token) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(SYNCPAY_BASE_URL + apiPath, {
      method,
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
    let data = null;
    try { data = await r.json(); } catch (_) {}
    return { ok: r.ok, status: r.status, data: data || {} };
  } finally {
    clearTimeout(timer);
  }
}

// Token dura 1 h; só pede outro quando vence (e nunca dois ao mesmo tempo).
// Há dois tokens independentes: o de recebimento (cash-in) e o de saque (cash-out), que na SyncPay é outra credencial.
function makeSyncpayTokenGetter(getCreds) {
  let token = null, exp = 0, pending = null;
  const get = async () => {
    if (token && Date.now() < exp - 60000) return token;
    if (!pending) {
      pending = (async () => {
        const c = getCreds();
        const r = await syncpayCall("POST", SYNCPAY_PATHS.auth, { client_id: c.id, client_secret: c.secret });
        const tok = r.data && r.data.access_token;
        if (!r.ok || !tok) throw new Error("syncpay auth falhou (HTTP " + r.status + ")");
        token = tok;
        exp = Date.now() + (Number(r.data.expires_in) || 3600) * 1000;
        return tok;
      })().finally(() => { pending = null; });
    }
    return pending;
  };
  get.reset = () => { token = null; exp = 0; };
  return get;
}
const syncpayGetToken = makeSyncpayTokenGetter(() => ({ id: SYNCPAY_CLIENT_ID, secret: SYNCPAY_CLIENT_SECRET }));

/** Cria o Pix. `payer` = { name, document, email, phone } (a SyncPay exige os quatro). */
async function syncpayCreatePix(amount, payer, description) {
  const token = await syncpayGetToken();
  const r = await syncpayCall("POST", SYNCPAY_PATHS.cashIn, {
    amount,
    description: description || "Doação — GTA Online Mobile",
    client: payer
  }, token);
  if (r.status === 401) syncpayGetCashOutToken.reset();       // força novo token na próxima
  const code = r.data && r.data.pix_code;
  const id = r.data && r.data.identifier;
  if (!r.ok || !code || !id) {
    const e = new Error("syncpay cash-in falhou");
    e.http = r.status;
    console.error("[Doação] cash-in recusado: HTTP " + r.status + " — " + String((r.data && (r.data.message || r.data.error)) || "sem detalhe").slice(0, 200));
    throw e;
  }
  return { id: String(id), code: String(code) };
}

async function syncpayFetchStatus(id) {
  const token = await syncpayGetToken();
  const r = await syncpayCall("GET", SYNCPAY_PATHS.status(id), null, token);
  if (r.status === 401) syncpayGetToken.reset();
  if (!r.ok) return null;                           // 429 = limite de 5 consultas: o webhook resolve
  return String((r.data && r.data.data && r.data.data.status) || "").toLowerCase() || null;
}

const onlyDigits = v => String(v == null ? "" : v).replace(/\D/g, "");
function validCpf(c) {
  if (!/^\d{11}$/.test(c) || /^(\d)\1{10}$/.test(c)) return false;
  for (const n of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Number(c[i]) * (n + 1 - i);
    if (((sum * 10) % 11) % 10 !== Number(c[n])) return false;
  }
  return true;
}
function parsePayer(b) {
  const name = String(b.name || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const document = onlyDigits(b.document);
  const email = String(b.email || "").trim().slice(0, 120);
  const phone = onlyDigits(b.phone).replace(/^55(?=\d{10,11}$)/, "");
  if (name.length < 3) return { error: "Informe seu nome." };
  if (!validCpf(document)) return { error: "CPF inválido." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "E-mail inválido." };
  if (!/^\d{10,11}$/.test(phone)) return { error: "Telefone inválido (com DDD)." };
  return { payer: { name, document, email, phone } };
}

async function handleDonate(req, res, urlPath) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders(), ...corsHeaders(req) });
    res.end();
    return;
  }
  const ip = clientIp(req);

  /* POST /donate/create  { amount, name, document, email, phone }  ->  { id, code, amount } */
  if (req.method === "POST" && urlPath === "/donate/create") {
    if (!DONATE_ENABLED) { sendJson(req, res, 503, { detail: "Doações indisponíveis no momento." }); return; }
    let body;
    try { body = await readBody(req); } catch (_) { sendJson(req, res, 400, { detail: "JSON inválido." }); return; }
    const amount = Math.round(Number(body.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount < DONATE_MIN || amount > DONATE_MAX) {
      sendJson(req, res, 400, { detail: "Valor deve ficar entre R$ " + DONATE_MIN + " e R$ " + DONATE_MAX + "." });
      return;
    }
    const p = parsePayer(body);
    if (p.error) { sendJson(req, res, 400, { detail: p.error }); return; }
    if (donateHits.count(ip) >= 8) {
      sendJson(req, res, 429, { detail: "Muitas tentativas. Aguarde um pouco." }, { "Retry-After": String(donateHits.retrySec(ip)) });
      return;
    }
    donateHits.add(ip);
    try {
      const pix = await syncpayCreatePix(amount, p.payer);   // dados do pagador não são salvos nem logados
      donations.set(pix.id, { amount, status: "pending", created: Date.now(), checks: 0, lastCheck: 0 });
      sendJson(req, res, 201, { id: pix.id, code: pix.code, amount });
    } catch (err) {
      const msg = err && err.http === 422 ? "A SyncPay recusou os dados. Confira CPF, e-mail e telefone."
                                          : "Não consegui gerar o Pix agora. Tente de novo em instantes.";
      sendJson(req, res, 502, { detail: msg });
    }
    return;
  }

  /* POST /donate/webhook  (chamado pela SyncPay; Authorization: Bearer <token do webhook>) */
  if (req.method === "POST" && urlPath === "/donate/webhook") {
    const auth = String(req.headers["authorization"] || "");
    if (!SYNCPAY_WEBHOOK_TOKEN || !safeEqual(auth, "Bearer " + SYNCPAY_WEBHOOK_TOKEN)) {
      sendJson(req, res, 401, { detail: "Não autorizado." });
      return;
    }
    let body;
    try { body = await readBody(req); } catch (_) { sendJson(req, res, 400, { detail: "JSON inválido." }); return; }
    sendJson(req, res, 200, { ok: true });          // responde já: a SyncPay só espera 5 s
    const id = String(body.id || body.identifier || "");
    const d = donations.get(id);
    if (!d) {                                       // não é doação: pode ser um depósito de VIX
      try { await vixOnWebhook(id, String(body.status || "").toLowerCase()); } catch (e) { console.error("[VIX] webhook:", e && e.message); }
      return;
    }
    let st = String(body.status || "").toLowerCase();
    if (!st && d.checks < 3) {                      // formato "old": vem só o id → confere 1 vez
      d.checks++; d.lastCheck = Date.now();
      try { st = (await syncpayFetchStatus(id)) || ""; } catch (_) {}
    }
    if (st) d.status = st;
    return;
  }

  /* GET /donate/status/<id>  ->  { paid: true|false }   (lê da memória; quase nunca chama a SyncPay) */
  if (req.method === "GET" && urlPath.startsWith("/donate/status/")) {
    const id = urlPath.slice("/donate/status/".length);
    if (!DONATE_ENABLED || !/^[\w.-]{6,80}$/.test(id)) { sendJson(req, res, 400, { detail: "Pedido inválido." }); return; }
    if (donateHits.count("st:" + ip) >= 400) { sendJson(req, res, 429, { detail: "Devagar." }); return; }
    donateHits.add("st:" + ip);
    const d = donations.get(id);
    if (!d) { sendJson(req, res, 200, { paid: false }); return; }
    // Contingência (se o webhook não chegou): 1ª conferência após 5 min, depois a cada 5 min, no máximo 3.
    const now = Date.now();
    if (d.status !== "completed" && d.checks < 3 && now - d.created > 5 * 60000 && now - d.lastCheck > 5 * 60000) {
      d.checks++; d.lastCheck = now;
      try { const st = await syncpayFetchStatus(id); if (st) d.status = st; } catch (_) {}
    }
    sendJson(req, res, 200, { paid: d.status === "completed" });
    return;
  }

  sendJson(req, res, 405, { detail: "Método não permitido." });
}

/* ---------------------------------------------------------
   MOEDA VIX  (dinheiro real: 1 VIX = R$ 1,00)
   • Todo jogador começa com 0. VIX só entra por depósito (Pix pago) e só sai por saque (Pix) — nunca se ganha jogando.
   • O saldo (`vix` na conta) é SÓ do servidor: o save do cliente não o aceita (buildPlayerUpdate ignora o campo).
   • Taxa de R$ 1 em cada depósito e em cada saque, sempre descontada do valor:
       depósito de R$ X  → paga R$ X, recebe X − 1 VIX
       saque de X VIX    → debita X VIX, recebe R$ X − 1 por Pix
   • Depósito: o VIX só é creditado quando a SyncPay confirma o pagamento (webhook/consulta), e UMA vez só
     (a movimentação em `vixTx` é "reivindicada" de forma atômica antes de creditar).
   • Saque: o saldo é debitado de forma atômica (nunca fica negativo). Por padrão o pedido fica "pending" para você pagar
     (node tools/vix-withdrawals.js). Com VIX_AUTO_PAYOUT=1 o servidor envia o Pix pela SyncPay; se a SyncPay recusar,
     o VIX volta pra conta na hora.
   Variáveis: VIX_FEE (R$, padrão 1) · VIX_MIN_DEPOSIT (2) · VIX_MAX_DEPOSIT (500) · VIX_MIN_WITHDRAW (2) · VIX_MAX_WITHDRAW (500)
              · VIX_AUTO_PAYOUT (0/1)
   --------------------------------------------------------- */
const VIX_FEE = Math.max(0, Math.floor(envNum("VIX_FEE", 1)));
const VIX_MIN_DEPOSIT = Math.max(VIX_FEE + 1, Math.floor(envNum("VIX_MIN_DEPOSIT", 2)));
const VIX_MAX_DEPOSIT = Math.max(VIX_MIN_DEPOSIT, Math.floor(envNum("VIX_MAX_DEPOSIT", 500)));
const VIX_MIN_WITHDRAW = Math.max(VIX_FEE + 1, Math.floor(envNum("VIX_MIN_WITHDRAW", 2)));
const VIX_MAX_WITHDRAW = Math.max(VIX_MIN_WITHDRAW, Math.floor(envNum("VIX_MAX_WITHDRAW", 500)));
const VIX_AUTO_PAYOUT = process.env.VIX_AUTO_PAYOUT === "1";
// Saque do VIX: DESLIGADO por padrão. Para religar, defina VIX_WITHDRAW_ENABLED=1 (e reinicie).
const VIX_WITHDRAW_ENABLED = process.env.VIX_WITHDRAW_ENABLED === "1";
const vixHits = makeLimiter(10 * 60 * 1000);
setInterval(() => vixHits.sweep(), 5 * 60 * 1000).unref();
const VIX_SWEEP_SEC = Math.max(1, envNum("VIX_SWEEP_SECONDS", 120));            // de quanto em quanto tempo o servidor confere Pix pendentes
const VIX_SWEEP_MIN_AGE_SEC = Math.max(0, envNum("VIX_SWEEP_MIN_AGE_SECONDS", 180)); // espera o webhook antes de consultar a SyncPay
const VIX_KEY_TYPES = { cpf: "CPF", email: "EMAIL", phone: "PHONE", random: "EVP" };   // nome no jogo → tipo na SyncPay
SYNCPAY_PATHS.cashOut = "/api/partner/v1/cash-out";   // ⚠ SUPOSIÇÃO: a doc pública (syncpay.apidog.io) não traz o endpoint de saque. Confirme com a SyncPay antes de ligar VIX_AUTO_PAYOUT

/** Envia o Pix do saque. Devolve o identificador da SyncPay. Se a API mudar, só este adaptador precisa mexer. */
const syncpayGetCashOutToken = makeSyncpayTokenGetter(() => (
  SYNCPAY_CASHOUT_CLIENT_ID && SYNCPAY_CASHOUT_CLIENT_SECRET
    ? { id: SYNCPAY_CASHOUT_CLIENT_ID, secret: SYNCPAY_CASHOUT_CLIENT_SECRET }
    : { id: SYNCPAY_CLIENT_ID, secret: SYNCPAY_CLIENT_SECRET }
));
if (VIX_AUTO_PAYOUT && !(SYNCPAY_CASHOUT_CLIENT_ID && SYNCPAY_CASHOUT_CLIENT_SECRET)) console.warn("[VIX] SYNCPAY_CASHOUT_CLIENT_ID / SYNCPAY_CASHOUT_CLIENT_SECRET não definidos: o saque automático usará a credencial de recebimento (a SyncPay costuma recusar com 403).");

async function syncpayCashOut(amount, keyType, key, document) {
  const token = await syncpayGetCashOutToken();
  const r = await syncpayCall("POST", SYNCPAY_PATHS.cashOut, {
    amount,
    description: "Saque VIX — GTA Online Mobile",
    pix_key_type: VIX_KEY_TYPES[keyType],
    pix_key: key,
    document: { type: "cpf", number: document }
  }, token);
  if (r.status === 401) syncpayGetCashOutToken.reset();
  if (!r.ok) {
    const e = new Error("syncpay cash-out falhou");
    e.http = r.status;
    console.error("[VIX] cash-out recusado: HTTP " + r.status + " — " + String((r.data && (r.data.message || r.data.error)) || "sem detalhe").slice(0, 200));
    throw e;
  }
  return String((r.data && (r.data.identifier || r.data.id || (r.data.data && r.data.data.identifier))) || "");
}

/** Credita (uma única vez) o depósito cujo Pix foi pago. Devolve true se creditou agora. */
async function vixCreditDeposit(identifier) {
  if (!vixCollection || !usersCollection) return false;
  const tx = await vixCollection.findOneAndUpdate(
    { identifier, type: "deposit", credited: { $ne: true } },
    { $set: { credited: true, status: "completed", paidAt: new Date() } },
    { returnDocument: "before" }
  );
  if (!tx) return false;                       // já creditado (ou não é depósito nosso)
  try {
    await usersCollection.updateOne({ _id: tx.userId }, { $inc: { vix: tx.credit } });
  } catch (e) {                                // não conseguiu creditar: devolve a movimentação pra tentar de novo
    await vixCollection.updateOne({ identifier }, { $set: { credited: false, status: "pending" } }).catch(() => {});
    throw e;
  }
  console.log("[VIX] depósito creditado: " + cleanLog(tx.username) + " +" + tx.credit + " VIX (R$ " + tx.amount + ")");
  return true;
}

/** A SyncPay avisou sobre um Pix que não é doação. Só age se for um depósito VIX nosso. */
async function vixOnWebhook(id, status) {
  if (!vixCollection) return;
  const tx = await vixCollection.findOne({ identifier: id, type: "deposit" });
  if (!tx) { console.log("[VIX] webhook de Pix que não é depósito VIX nem doação (id " + cleanLog(id) + ", status " + cleanLog(status || "?") + ")"); return; }
  console.log("[VIX] webhook recebido: depósito " + cleanLog(id) + " status " + cleanLog(status || "(sem status)") + (tx.credited ? " (já creditado)" : ""));
  if (tx.credited) {
    if (/refund|chargeback|revers|cancel/i.test(status || "")) {      // Pix devolvido DEPOIS de creditar: não mexe no saldo sozinho, mas avisa
      await vixCollection.updateOne({ identifier: id }, { $set: { status, flag: "refunded_after_credit", flaggedAt: new Date() } });
      console.error("[VIX] ⚠ ATENÇÃO: depósito " + cleanLog(id) + " de " + cleanLog(tx.username) + " (R$ " + tx.amount + ") foi " + cleanLog(status) + " DEPOIS de creditado. Confira o saldo/saques dessa conta.");
    }
    return;
  }
  let st = status;
  if (!st) {                                   // formato "old": só o id → confere uma vez na SyncPay
    try { st = (await syncpayFetchStatus(id)) || ""; } catch (_) {}
  }
  if (st === "completed") await vixCreditDeposit(id);
  else if (st) await vixCollection.updateOne({ identifier: id }, { $set: { status: st } });
}

/** Rede de segurança: confere na SyncPay os depósitos ainda pendentes (webhook que não chegou, janela do jogo fechada).
    A SyncPay aceita no máx. 5 consultas por transação, então cada depósito é conferido no máximo 4 vezes, espaçadas. */
let vixSweeping = false;
async function vixReconcile() {
  if (vixSweeping || !DONATE_ENABLED || !vixCollection) return 0;
  vixSweeping = true;
  let credited = 0;
  try {
    const now = Date.now(), gap = VIX_SWEEP_MIN_AGE_SEC * 1000;
    const cur = await vixCollection.find({ type: "deposit", credited: { $ne: true } });
    const list = (await cur.toArray()).filter(t =>
      now - new Date(t.createdAt).getTime() < 48 * 3600 * 1000 &&
      now - new Date(t.createdAt).getTime() >= gap &&
      (t.checks || 0) < 4 && now - (t.lastCheck || 0) >= gap);
    for (const t of list.slice(0, 20)) {
      await vixCollection.updateOne({ identifier: t.identifier }, { $set: { checks: (t.checks || 0) + 1, lastCheck: Date.now() } });
      try {
        const st = await syncpayFetchStatus(t.identifier);
        if (st === "completed" && await vixCreditDeposit(t.identifier)) credited++;
        else if (st) await vixCollection.updateOne({ identifier: t.identifier }, { $set: { status: st } });
      } catch (e) { console.warn("[VIX] conferência falhou (" + cleanLog(t.identifier) + "): " + (e && e.message)); }
    }
  } catch (e) { console.warn("[VIX] varredura:", e && e.message); }
  finally { vixSweeping = false; }
  return credited;
}
setInterval(() => { vixReconcile(); }, VIX_SWEEP_SEC * 1000).unref();

/** Usuário logado (Bearer) — devolve { user } ou responde o erro e devolve null. */
async function vixAuth(req, res) {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
  const sess = m ? verifyToken(m[1]) : null;
  if (!sess || !usersCollection || !vixCollection) {
    sendJson(req, res, sess ? 503 : 401, { detail: sess ? "Serviço indisponível no momento." : "Sessão inválida ou expirada." });
    return null;
  }
  const user = await usersCollection.findOne({ username: sess.u });
  if (!user) { sendJson(req, res, 401, { detail: "Sessão inválida." }); return null; }
  if (isBanned(user)) { sendJson(req, res, 403, { detail: BAN_MESSAGE, banned: true }); return null; }
  return user;
}

const vixBalanceOf = u => (u && isNum(u.vix) ? Math.max(0, Math.floor(u.vix)) : 0);
const vixInt = v => { const n = Number(v); return Number.isInteger(n) ? n : NaN; };

async function handleVix(req, res, urlPath) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Cache-Control": "no-store", ...securityHeaders(), ...corsHeaders(req) });
    res.end();
    return;
  }
  const ip = clientIp(req);

  /* GET /vix/info -> regras (o cliente só as usa para mostrar a prévia; quem manda é o servidor) */
  if (req.method === "GET" && urlPath === "/vix/info") {
    sendJson(req, res, 200, {
      fee: VIX_FEE,
      minDeposit: VIX_MIN_DEPOSIT, maxDeposit: VIX_MAX_DEPOSIT,
      minWithdraw: VIX_MIN_WITHDRAW, maxWithdraw: VIX_MAX_WITHDRAW,
      depositEnabled: DONATE_ENABLED, withdrawEnabled: VIX_WITHDRAW_ENABLED && !!usersCollection, autoPayout: VIX_AUTO_PAYOUT && DONATE_ENABLED
    });
    return;
  }

  /* POST /vix/deposit { amount, name, document, email, phone } -> { id, code, amount, fee, vix } */
  if (req.method === "POST" && urlPath === "/vix/deposit") {
    if (!DONATE_ENABLED) { sendJson(req, res, 503, { detail: "Depósito indisponível no momento." }); return; }
    const user = await vixAuth(req, res); if (!user) return;
    let body;
    try { body = await readBody(req); } catch (_) { sendJson(req, res, 400, { detail: "JSON inválido." }); return; }
    const amount = vixInt(body.amount);
    if (!Number.isFinite(amount) || amount < VIX_MIN_DEPOSIT || amount > VIX_MAX_DEPOSIT) {
      sendJson(req, res, 400, { detail: "Depósito de R$ " + VIX_MIN_DEPOSIT + " a R$ " + VIX_MAX_DEPOSIT + " (valores inteiros)." });
      return;
    }
    const p = parsePayer(body);
    if (p.error) { sendJson(req, res, 400, { detail: p.error }); return; }
    if (vixHits.count("d:" + user.username) >= 8 || vixHits.count("d:" + ip) >= 12) {
      sendJson(req, res, 429, { detail: "Muitas tentativas. Aguarde um pouco." }, { "Retry-After": String(vixHits.retrySec("d:" + user.username)) });
      return;
    }
    vixHits.add("d:" + user.username); vixHits.add("d:" + ip);
    let pix;
    try {
      pix = await syncpayCreatePix(amount, p.payer, "VIX — GTA Online Mobile");   // dados do pagador não são salvos nem logados
    } catch (err) {
      const msg = err && err.http === 422 ? "A SyncPay recusou os dados. Confira CPF, e-mail e telefone."
                                          : "Não consegui gerar o Pix agora. Tente de novo em instantes.";
      sendJson(req, res, 502, { detail: msg });
      return;
    }
    const credit = amount - VIX_FEE;
    try { await vixCollection.insertOne({
      identifier: pix.id, type: "deposit", userId: user._id, username: user.username,
      amount, fee: VIX_FEE, credit, status: "pending", credited: false,
      checks: 0, lastCheck: 0, createdAt: new Date()
    }); } catch (e) {
      console.error("[VIX] Pix " + pix.id + " gerado mas o registro falhou (não será creditado sozinho): " + (e && e.message));
      sendJson(req, res, 500, { detail: "Erro ao registrar o depósito. Tente de novo." });
      return;
    }
    sendJson(req, res, 201, { id: pix.id, code: pix.code, amount, fee: VIX_FEE, vix: credit });
    return;
  }

  /* GET /vix/status/<id>  (só o dono) -> { paid, vix } */
  if (req.method === "GET" && urlPath.startsWith("/vix/status/")) {
    const id = urlPath.slice("/vix/status/".length);
    if (!/^[\w.-]{6,80}$/.test(id)) { sendJson(req, res, 400, { detail: "Pedido inválido." }); return; }
    const user = await vixAuth(req, res); if (!user) return;
    if (vixHits.count("s:" + user.username) >= 400) { sendJson(req, res, 429, { detail: "Devagar." }); return; }
    vixHits.add("s:" + user.username);
    const tx = await vixCollection.findOne({ identifier: id, type: "deposit" });
    if (!tx || String(tx.userId) !== String(user._id)) { sendJson(req, res, 200, { paid: false, vix: vixBalanceOf(user) }); return; }
    // Contingência (webhook não chegou): 1ª conferência após 5 min, depois a cada 5 min, no máximo 3.
    const now = Date.now();
    if (!tx.credited && (tx.checks || 0) < 3 && now - new Date(tx.createdAt).getTime() > 5 * 60000 && now - (tx.lastCheck || 0) > 5 * 60000) {
      await vixCollection.updateOne({ identifier: id }, { $set: { checks: (tx.checks || 0) + 1, lastCheck: now } });
      try { const st = await syncpayFetchStatus(id); if (st === "completed") await vixCreditDeposit(id); } catch (_) {}
    }
    const fresh = await vixCollection.findOne({ identifier: id });
    const u2 = await usersCollection.findOne({ _id: user._id });
    sendJson(req, res, 200, { paid: !!(fresh && fresh.credited), vix: vixBalanceOf(u2) });
    return;
  }

  /* POST /vix/withdraw { vix, keyType, key, document } -> { status, vix, payout } */
  if (req.method === "POST" && urlPath === "/vix/withdraw") {
    if (!VIX_WITHDRAW_ENABLED) { sendJson(req, res, 403, { detail: "Saque indisponível no momento." }); return; }
    const user = await vixAuth(req, res); if (!user) return;
    let body;
    try { body = await readBody(req); } catch (_) { sendJson(req, res, 400, { detail: "JSON inválido." }); return; }
    const amount = vixInt(body.vix);
    if (!Number.isFinite(amount) || amount < VIX_MIN_WITHDRAW || amount > VIX_MAX_WITHDRAW) {
      sendJson(req, res, 400, { detail: "Saque de " + VIX_MIN_WITHDRAW + " a " + VIX_MAX_WITHDRAW + " VIX (valores inteiros)." });
      return;
    }
    const keyType = typeof body.keyType === "string" && Object.prototype.hasOwnProperty.call(VIX_KEY_TYPES, body.keyType) ? body.keyType : null;
    if (!keyType) { sendJson(req, res, 400, { detail: "Escolha o tipo da chave Pix." }); return; }
    let key = String(body.key == null ? "" : body.key).trim().slice(0, 100);
    if (keyType === "cpf") key = onlyDigits(key);
    else if (keyType === "phone") key = "+55" + onlyDigits(key).replace(/^55(?=\d{10,11}$)/, "");
    else if (keyType === "email") key = key.toLowerCase();
    const keyOk = keyType === "cpf" ? validCpf(key)
      : keyType === "email" ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key)
      : keyType === "phone" ? /^\+55\d{10,11}$/.test(key)
      : /^[0-9a-fA-F-]{32,36}$/.test(key);
    if (!keyOk) { sendJson(req, res, 400, { detail: "Chave Pix inválida para o tipo escolhido." }); return; }
    const document = onlyDigits(body.document);
    if (!validCpf(document)) { sendJson(req, res, 400, { detail: "CPF do titular inválido." }); return; }
    if (vixHits.count("w:" + user.username) >= 5) {
      sendJson(req, res, 429, { detail: "Muitos saques seguidos. Aguarde um pouco." }, { "Retry-After": String(vixHits.retrySec("w:" + user.username)) });
      return;
    }
    vixHits.add("w:" + user.username);

    await withLock(user.username, async () => {
      // débito atômico: só acontece se houver saldo (nunca fica negativo, nem com dois pedidos ao mesmo tempo)
      const debited = await usersCollection.findOneAndUpdate(
        { _id: user._id, vix: { $gte: amount } },
        { $inc: { vix: -amount } },
        { returnDocument: "after" }
      );
      if (!debited) { sendJson(req, res, 400, { detail: "Saldo de VIX insuficiente." }); return; }
      const payout = amount - VIX_FEE;
      const txId = "w-" + crypto.randomBytes(8).toString("hex");
      const tx = {
        identifier: txId, type: "withdraw", userId: user._id, username: user.username,
        amount, fee: VIX_FEE, payout, keyType, key, document, status: "pending", createdAt: new Date()
      };
      try { await vixCollection.insertOne(tx); }
      catch (e) {                                      // sem registro não há saque: devolve o VIX
        await usersCollection.updateOne({ _id: user._id }, { $inc: { vix: amount } }).catch(() => {});
        throw e;
      }
      let status = "pending";
      if (VIX_AUTO_PAYOUT && DONATE_ENABLED) {
        try {
          const ref = await syncpayCashOut(payout, keyType, key, document);
          status = "processing";
          await vixCollection.updateOne({ identifier: txId }, { $set: { status, payoutRef: ref, sentAt: new Date() } });
        } catch (e) {
          // Só devolve o VIX se a SyncPay RECUSOU claramente (erro 4xx). Se foi falha de rede, tempo esgotado ou erro 5xx,
          // o Pix pode ter saído: devolver o VIX agora poderia pagar duas vezes. Fica em "review" para você conferir.
          const refused = e && e.http >= 400 && e.http < 500 && e.http !== 408;
          if (refused) {
            await usersCollection.updateOne({ _id: user._id }, { $inc: { vix: amount } });
            await vixCollection.updateOne({ identifier: txId }, { $set: { status: "failed", failedAt: new Date() } });
            sendJson(req, res, 502, { detail: "Não consegui enviar o Pix agora. Seu VIX foi devolvido.", vix: vixBalanceOf(debited) + amount });
            return;
          }
          status = "pending";
          await vixCollection.updateOne({ identifier: txId }, { $set: { status: "review", note: "envio sem resposta clara da SyncPay: conferir no painel antes de pagar ou devolver" } }).catch(() => {});
          console.error("[VIX] saque " + txId + " em REVISÃO: a SyncPay não respondeu com clareza (" + cleanLog(e && e.message) + "). Confira no painel da SyncPay se o Pix saiu.");
        }
      }
      console.log("[VIX] saque " + status + ": " + cleanLog(user.username) + " " + amount + " VIX → R$ " + payout + " (" + txId + ")");
      sendJson(req, res, 201, { status, vix: vixBalanceOf(debited), payout, id: txId });
    });
    return;
  }

  sendJson(req, res, 405, { detail: "Método não permitido." });
}

/* ---------------------------------------------------------
   CELULAR (contatos, mensagens, banco, transferências) — lib/phone.js
   --------------------------------------------------------- */
const handlePhone = createPhone({
  db: () => ({ users: usersCollection, messages: messagesCollection, transfers: transfersCollection }),
  sendJson, readBody, withLock, makeLimiter, cleanLog,
  authUser: async (req, res) => {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
    const sess = m ? verifyToken(m[1]) : null;
    if (!sess) { sendJson(req, res, 401, { detail: "Sessão inválida ou expirada." }); return null; }
    if (!mongoReady || !messagesCollection || !transfersCollection) { sendJson(req, res, 503, { detail: "Serviço indisponível no momento." }); return null; }
    const user = await usersCollection.findOne({ username: sess.u });
    if (!user) { sendJson(req, res, 401, { detail: "Sessão inválida." }); return null; }
    if (isBanned(user)) { sendJson(req, res, 403, { detail: BAN_MESSAGE, banned: true }); return null; }
    return user;
  },
  onlineNames: () => [...new Set([...clients.values()].map(c => c.username))],
  onlineByName: name => [...clients.values()].some(c => c.username === name),
  pushTo: (name, obj) => { for (const c of clients.values()) if (c.username === name) safeSend(c.ws, obj); },
  // dinheiro na mão informado na hora do depósito/saque: mesmas regras (e mesmo limite de ganho) de um save
  validateMoney: (user, money) => buildPlayerUpdate(user, { money }, isAdminUser(user)).money
});

/* ---------------------------------------------------------
   SERVIDOR HTTP
   --------------------------------------------------------- */
const server = http.createServer(async (req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || "/").split("?")[0].split("#")[0]);
  } catch (_) {
    res.writeHead(400, securityHeaders());
    res.end("Bad Request");
    return;
  }

  if (urlPath === "/api/skins") {            // lista de skins disponíveis (arquivos da pasta)
    if (Date.now() - skinScanAt > 15000) scanSkins();
    sendJson(req, res, 200, { skins: skinList });
    return;
  }

  if (urlPath.startsWith("/vix/")) {          // moeda VIX: depósito e saque via Pix
    try { await handleVix(req, res, urlPath); } catch (err) {
      console.error("[VIX]", err);
      if (!res.headersSent) sendJson(req, res, 500, { detail: "Erro interno." });
    }
    return;
  }

  if (urlPath.startsWith("/phone/")) {        // celular
    try { await handlePhone(req, res, urlPath); } catch (err) {
      console.error("[Celular]", err);
      if (!res.headersSent) sendJson(req, res, 500, { detail: "Erro interno." });
    }
    return;
  }

  if (urlPath.startsWith("/donate/")) {       // doação via Pix (SyncPay)
    try { await handleDonate(req, res, urlPath); } catch (err) {
      console.error("[Doação]", err);
      if (!res.headersSent) sendJson(req, res, 500, { detail: "Erro interno." });
    }
    return;
  }

  if (urlPath === "/healthz") {
    sendJson(req, res, 200, { ok: true, db: mongoReady });     // sem contagem de jogadores: não entrega dado à toa
    return;
  }

  if (urlPath.startsWith("/auth/") || urlPath.startsWith("/player/")) {
    try {
      if (await handleApi(req, res, urlPath)) return;
    } catch (err) {
      console.error("[API]", err);
      if (!res.headersSent) sendJson(req, res, 500, { detail: "Erro interno." });
      return;
    }
    sendJson(req, res, 405, { detail: "Método não permitido." });
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", ...securityHeaders() });
    res.end("Method Not Allowed");
    return;
  }

  let file = resolveStatic(urlPath);
  if (!file && !path.extname(urlPath)) file = resolveStatic("/index.html");   // rota sem extensão -> app
  if (!file) return send404(req, res);
  sendFile(req, res, file);
});
server.keepAliveTimeout = 65000;   // acima do timeout dos proxies (Render/Cloudflare)

/* ---------------------------------------------------------
   MULTIPLAYER (WebSocket)
   --------------------------------------------------------- */
const clients = new Map();          // id -> { ws, name, username, admin, x, z, weapon, hp, dead }
const ipConns = new Map();          // ip -> nº de conexões abertas
let hostId = null;

const WEAPONS_OK = new Set(["hand", "pistol", "ak47", "grenade", "bomb"]);
const DTYPE_CAP = { gun: 140, melee: 110, shove: 0, explosion: 80, nuke: 100000 };
const HIT_RANGE = { gun: 250, melee: 12, shove: 12, explosion: 60, nuke: 1e9 };
const WORLD_LIMIT = 1000;
const NPC_INDEX_MAX = 200;
const ITEM_DROP_IDS = new Set(Object.keys(ITEM_RULES));
const DROP_ID_RE = /^[\w\-:.]{1,64}$/;
const VEH_ID_RE = /^[a-z]\d{0,3}$/;
// Chave do veículo no estado do jogador: "v:p3" = veículo do mundo (scooter alugada, carro dos Verdes...),
// "s3" = modelo de carro nº 3, "g" = carro dos Verdes. (Antes só aceitava sem o "v:", e o servidor
// descartava a scooter de quem estava dirigindo — os outros jogadores nunca viam o veículo.)
const VEH_KEY_RE = /^(?:v:[a-z]\d{0,3}|[a-z]\d{0,3})$/;

/* ----- estado do mundo vindo do dono: validado antes de repassar -----
   Antes o servidor repassava QUALQUER JSON do dono do mundo (o primeiro a conectar) pra todo mundo.
   Agora só passa o formato que o jogo usa: n = [x, z, giro, estado 0-4, vida] por NPC; c = [id, x, z, giro, vida, destruído, fogo] por carro.
   As posições também ficam guardadas aqui para conferir a distância de quem bate em NPC / carro. */
const WORLD_COORD = 3000;
const worldNpcPos = [];            // idx -> [x, z]
const worldCarPos = new Map();     // netId -> [x, z]
const VEH_HIT_RANGE = 270;         // alcance máximo de tiro (250) + folga de latência
const HIT_LAG_SLACK = 20;          // NPCs andam entre um pacote do dono e outro (~0,4 s)
const cl = (v, lo, hi) => (isNum(v) ? clamp(v, lo, hi) : null);
function cleanWorld(m) {
  if (!Array.isArray(m.n) || !Array.isArray(m.c) || m.n.length > NPC_INDEX_MAX || m.c.length > 80) return null;
  const n = m.n.map(a => {
    if (!Array.isArray(a) || a.length < 5 || a.length > 8) return null;
    const x = cl(a[0], -WORLD_COORD, WORLD_COORD), z = cl(a[1], -WORLD_COORD, WORLD_COORD), ry = cl(a[2], -100, 100), hp = cl(a[4], -1000, 100000);
    const st = Number.isInteger(a[3]) && a[3] >= 0 && a[3] <= 4 ? a[3] : null;
    return (x == null || z == null || ry == null || hp == null || st == null) ? null : [x, z, ry, st, Math.round(hp)];
  });
  const c = [];
  for (const a of m.c) {
    if (!Array.isArray(a) || a.length < 7 || a.length > 10 || typeof a[0] !== "string" || !VEH_ID_RE.test(a[0])) continue;
    const x = cl(a[1], -WORLD_COORD, WORLD_COORD), z = cl(a[2], -WORLD_COORD, WORLD_COORD), yaw = cl(a[3], -100, 100), hp = cl(a[4], -1000, 100000);
    if (x == null || z == null || yaw == null || hp == null) continue;
    c.push([a[0], x, z, yaw, Math.round(hp), a[5] ? 1 : 0, a[6] ? 1 : 0]);
  }
  return { n, c };
}

/* ----- itens no chão: o servidor sabe onde cada um está, então só deixa pegar quem está perto ----- */
const worldDrops = new Map();      // dropId -> { x, z, t }
const MAX_WORLD_DROPS = 400;
const DROP_TTL_MS = 4 * 60 * 1000; // o cliente apaga o item com 3 min
const DROP_PICK_RANGE = 12;        // o jogo pega a 1,3 m; folga p/ latência
const DROP_PLACE_RANGE = 15;       // o item só pode ser largado perto de quem o largou
setInterval(() => {
  const old = Date.now() - DROP_TTL_MS;
  for (const [k, d] of worldDrops) if (d.t < old) worldDrops.delete(k);
}, 60 * 1000).unref();

function originAllowed(origin, req) {
  if (!origin) return true;                       // clientes que não são navegador (precisam de token mesmo assim)
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    return new URL(origin).host === String(req.headers.host || "");
  } catch (_) {
    return false;
  }
}

function cleanName(s, fallback) {
  const n = String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 16);
  return n || fallback;
}

function nameFor(base, id, admin, fallbackName) {
  let name = cleanName(base, fallbackName);
  if (!admin && isReservedName(name)) name = fallbackName;
  for (const [cid, c] of clients) {
    if (cid !== id && c.name.toLowerCase() === name.toLowerCase()) {
      name = (name.slice(0, 13) + "·" + id.slice(0, 2));
      break;
    }
  }
  return name;
}

const wss = new WebSocketServer({
  server,
  maxPayload: MAX_WORLD_BYTES,
  verifyClient: (info, done) => {
    if (!originAllowed(info.origin, info.req)) return done(false, 403, "Forbidden");
    const ip = clientIp(info.req);
    if ((ipConns.get(ip) || 0) >= MAX_WS_PER_IP || wss.clients.size >= MAX_PLAYERS_TOTAL * 2) {
      return done(false, 429, "Too Many Connections");
    }
    done(true);
  }
});

function electHost() {
  const first = clients.keys().next().value || null;
  if (first !== hostId) {
    hostId = first;
    broadcast({ type: "host", id: hostId }, null);
    console.log("[WS] dono do mundo:", hostId ? hostId.slice(0, 8) : "ninguém");
  }
}

function safeSend(ws, obj) {
  if (!ws || ws.readyState !== ws.OPEN) return;
  try { ws.send(JSON.stringify(obj)); } catch (_) {}
}

function broadcast(obj, exceptId) {
  const data = JSON.stringify(obj);
  for (const [id, c] of clients) {
    if (exceptId && id === exceptId) continue;
    if (c.ws.readyState === c.ws.OPEN) {
      try { c.ws.send(data); } catch (_) {}
    }
  }
}

/** Só repassa estado de jogadores próximos (corta tráfego O(n²) no plano free). */
/* ---------------------------------------------------------
   BANIMENTO POR TENTATIVA DE VIRAR ADM
   ---------------------------------------------------------
   Só dispara com SINAIS QUE UM CLIENTE ORIGINAL NUNCA PRODUZ (o painel de debug, a bomba e o dano
   "nuke" só existem para quem o servidor já marcou como admin):
     • mensagem/save que traz um campo de admin (adm, admin, isAdmin, is_admin);
     • arma "bomb" no estado do jogador;
     • dano do tipo "nuke".
   Regras de segurança do próprio sistema:
     • só vale para requisição AUTENTICADA (token válido) — senão qualquer um baniria a conta dos outros;
     • admins nunca são banidos;
     • token inválido/expirado NÃO é motivo (acontece de verdade quando o servidor reinicia);
     • o banimento fica no banco (banned/bannedAt/banReason). Para DESBANIR: no MongoDB, na conta,
       defina banned = false (e reinicie o servidor se ele ainda estiver rodando desde o banimento). */
const ADMIN_CLAIM_KEYS = ["adm", "admin", "isAdmin", "is_admin"];
function hasAdminClaim(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const k of ADMIN_CLAIM_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    const v = obj[k];
    if (v === false || v === 0 || v == null || v === "" || v === "false" || v === "0") continue;
    return true;
  }
  return false;
}
const isBanned = u => !!u && (u.banned === true || bannedUsers.has(String(u.username)));

async function banAccount(username, reason, detail, ip) {
  if (!username) return false;
  const uname = String(username);
  try {                                                              // admins (campo isAdmin no banco) nunca são banidos
    const d = await usersCollection.findOne({ username: uname }, { projection: { isAdmin: 1 } });
    if (d && d.isAdmin === true) return false;
  } catch (_) {}
  if (!ANTICHEAT_BAN) { console.warn("[Anti-cheat] (modo teste, ANTICHEAT_BAN=0) baniria", cleanLog(uname), reason, cleanLog(detail || "")); return false; }
  if (bannedUsers.has(uname)) return true;
  bannedUsers.set(uname, reason);
  console.warn("[BAN]", cleanLog(uname), "motivo=" + reason, "detalhe=" + cleanLog(detail || ""), "ip=" + cleanLog(ip || "?"));
  for (const [cid, c] of clients) {                                  // derruba na hora
    if (c.username !== uname) continue;
    safeSend(c.ws, { type: "banned", reason, detail: BAN_MESSAGE });
    try { c.ws.close(4403, "banned"); } catch (_) {}
    clients.delete(cid);
    broadcast({ type: "player_leave", id: cid }, null);
  }
  electHost();
  try {
    await usersCollection.updateOne({ username: uname }, { $set: { banned: true, bannedAt: new Date(), banReason: reason, banDetail: cleanLog(detail || "") } });
  } catch (e) { console.error("[BAN] não consegui gravar no banco:", e && e.message); }
  return true;
}
/** Chamado quando um jogador JÁ LOGADO (não-admin) faz algo que só um cliente adulterado faria. */
function tamper(c, reason, detail) {
  if (!c || c.admin) return;
  banAccount(c.username, reason, detail, c.ip).catch(() => {});
}

const STATE_RELAY_RANGE = 160;
/* Efeitos sonoros: repassa só pra quem está dentro de `range` metros da fonte. */
const SFX_IDS = new Set(["food", "effort", "effort1", "effort2", "punch1", "punch2", "scream", "reload"]);   // effort1/2: os dois sons de esforço alternados
const SFX_RANGE = 90;       // quem está mais longe que isso não ouve
const SIREN_RANGE = 170;
function broadcastNearRange(obj, exceptId, fromX, fromZ, range) {
  const data = JSON.stringify(obj);
  for (const [id, c] of clients) {
    if (exceptId && id === exceptId) continue;
    if (c.ws.readyState !== c.ws.OPEN) continue;
    if (c.x != null && c.z != null && Number.isFinite(fromX) && Number.isFinite(fromZ)) {
      const dx = c.x - fromX, dz = c.z - fromZ;
      if (dx * dx + dz * dz > range * range) continue;
    }
    try { c.ws.send(data); } catch (_) {}
  }
}

function broadcastStateNear(obj, exceptId, fromX, fromZ) {
  const data = JSON.stringify(obj);
  const hasFrom = Number.isFinite(fromX) && Number.isFinite(fromZ);
  for (const [id, c] of clients) {
    if (exceptId && id === exceptId) continue;
    if (c.ws.readyState !== c.ws.OPEN) continue;
    if (hasFrom && c.x != null && c.z != null) {
      const dx = c.x - fromX, dz = c.z - fromZ;
      if (dx * dx + dz * dz > STATE_RELAY_RANGE * STATE_RELAY_RANGE) continue;
    }
    try { c.ws.send(data); } catch (_) {}
  }
}

function dist2d(ax, az, bx, bz) {
  return Math.hypot(ax - bx, az - bz);
}

wss.on("connection", (ws, req) => {
  const id = crypto.randomUUID();
  const ip = clientIp(req);
  ipConns.set(ip, (ipConns.get(ip) || 0) + 1);

  let joined = false;
  let helloPending = false;
  const connectedAt = Date.now();

  // limites por conexão
  const B = {
    flood: newBucket(300),
    state: newBucket(6),
    hit: newBucket(8),
    npc: newBucket(80),
    sfx: newBucket(24),
    veh: newBucket(20),
    drop: newBucket(6),
    pick: newBucket(10),
    chat: newBucket(3),
    world: newBucket(6)
  };

  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.connectedAt = connectedAt;
  ws.joinedFlag = () => joined;

  async function doHello(m) {
    const c0 = clients.get(id);
    if (joined && c0) {                       // já logado: só troca o apelido
      if (!c0.admin && hasAdminClaim(m)) { tamper(c0, "admin_claim", "hello"); return; }
      c0.name = nameFor(m.name, id, c0.admin, c0.username);
      return;
    }
    const sess = verifyToken(m.token);
    let user = null;
    if (sess && mongoReady) {
      try {
        user = await usersCollection.findOne(
          { username: sess.u },
          { projection: { username: 1, playerId: 1, isAdmin: 1, banned: 1 } }
        );
      } catch (_) {}
    }
    if (!user) {
      safeSend(ws, { type: "auth_error", detail: "Sessão inválida ou expirada." });
      ws.close(4401, "auth");
      return;
    }
    if (isBanned(user)) {
      safeSend(ws, { type: "banned", reason: "banned", detail: BAN_MESSAGE });
      ws.close(4403, "banned");
      return;
    }
    if (!isAdminUser(user) && hasAdminClaim(m)) {        // sessão válida + campo de admin no hello = adulteração
      await banAccount(user.username, "admin_claim", "hello", ip);
      safeSend(ws, { type: "banned", reason: "admin_claim", detail: BAN_MESSAGE });
      ws.close(4403, "banned");
      return;
    }
    if (clients.size >= MAX_PLAYERS_TOTAL) {
      safeSend(ws, { type: "full" });
      ws.close(4429, "full");
      return;
    }
    // Uma conexão por conta: derruba a mais antiga (recarregou a página / outro aparelho)
    for (const [cid, c] of clients) {
      if (c.username === user.username) {
        safeSend(c.ws, { type: "kicked", detail: "Esta conta entrou em outro lugar." });
        c.ws.close(4000, "replaced");
        clients.delete(cid);
        broadcast({ type: "player_leave", id: cid }, null);
      }
    }
    joined = true;
    const admin = isAdminUser(user);
    const name = nameFor(m.name, id, admin, user.username);
    const _sk = cleanSkins(user.skins);
    clients.set(id, { ws, ip, name, username: user.username, admin, x: null, z: null, weapon: "hand", hp: 100, dead: false, skin: _sk.equipped, tone: _sk.tone });
    electHost();
    if (!hostId) hostId = id;
    safeSend(ws, {
      type: "welcome",
      id,
      host: hostId,
      admin,
      players: Array.from(clients.entries())
        .filter(([cid]) => cid !== id)
        .map(([cid, c]) => ({ id: cid, name: c.name, adm: c.admin, skin: c.skin, tone: c.tone }))
    });
    broadcast({ type: "player_join", id, name, adm: admin, skin: _sk.equipped, tone: _sk.tone }, id);
    console.log("[WS] join", cleanLog(name), id.slice(0, 8), "total=" + clients.size);
  }

  ws.on("message", (raw, isBinary) => {
    if (isBinary) return;
    if (!allow(B.flood, 300, 200)) { ws.terminate(); return; }          // flood
    if (raw.length > MAX_WORLD_BYTES) return;
    let m;
    try { m = JSON.parse(raw); } catch (_) { return; }
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    if (m.type !== "world" && raw.length > MAX_MSG_BYTES) return;

    if (m.type === "hello") {
      if (helloPending) return;
      helloPending = true;
      doHello(m).catch(() => {}).finally(() => { helloPending = false; });
      return;
    }
    if (!joined) return;
    const c = clients.get(id);
    if (!c) return;
    if (!c.admin && hasAdminClaim(m)) { tamper(c, "admin_claim", m.type); return; }   // campo de admin vindo do cliente

    switch (m.type) {
      case "state": {
        // 12/s de pico basta (cliente já manda ~10 em movimento e ~2 parado)
        if (!allow(B.state, 6, 12)) return;
        if (!isNum(m.x) || !isNum(m.y) || !isNum(m.z)) return;
        const x = clamp(m.x, -WORLD_LIMIT, WORLD_LIMIT);
        const z = clamp(m.z, -WORLD_LIMIT, WORLD_LIMIT);
        const y = clamp(m.y, -100, 300);
        if (m.weapon === "bomb" && !c.admin) { tamper(c, "bomb_weapon", "state"); return; }   // a bomba só existe no debug de admin
        const weapon = typeof m.weapon === "string" && WEAPONS_OK.has(m.weapon) && (m.weapon !== "bomb" || c.admin) ? m.weapon : "hand";
        const hp = isNum(m.hp) ? clamp(m.hp, 0, 100) : 100;
        c.x = x; c.z = z; c.weapon = weapon; c.hp = hp; c.dead = !!m.dead;
        broadcastStateNear(
          {
            type: "state",
            id,
            name: c.name,
            x, y, z,
            ry: isNum(m.ry) ? m.ry : 0,
            anim: typeof m.anim === "string" ? m.anim.slice(0, 32) : "",
            animTs: isNum(m.animTs) ? clamp(m.animTs, 0, 10) : 1,
            weapon,
            hp,
            dead: c.dead,
            adm: c.admin,                                // quem diz que é ADM é o servidor
            skin: c.skin || "default",                   // skin e cor de pele vêm da conta (servidor), não do cliente
            tone: c.tone,
            veh: typeof m.veh === "string" && (m.veh === "" || VEH_KEY_RE.test(m.veh)) ? m.veh : "",
            seat: m.seat === 2 ? 2 : (m.seat === 1 ? 1 : 0),   // 1 = sentado na scooter; 2 = sentado e empinando (grau)
            roll: m.roll === 1 ? 1 : 0,                         // 1 = rolando (Stand To Roll): imune à mira automática
            aim: typeof m.aim === "string" && m.aim.length <= 40 && /^[A-Za-z0-9-]*$/.test(m.aim) ? m.aim : "",   // id do jogador travado na mira automática
            wanted: isNum(m.wanted) ? clamp(m.wanted, 0, 5) : 0
          },
          id,
          x, z
        );
        break;
      }
      // Estado do mundo (NPCs + carros): só o dono do mundo pode mandar.
      case "world": {
        if (id !== hostId) return;
        // cliente manda ~5/s de NPCs; margem para 8/s
        if (!allow(B.world, 6, 8)) return;
        const w = cleanWorld(m);
        if (!w) return;                                    // formato inválido: não repassa
        worldNpcPos.length = 0;
        w.n.forEach((a, i) => { worldNpcPos[i] = a ? [a[0], a[1]] : null; });
        worldCarPos.clear();
        for (const a of w.c) worldCarPos.set(a[0], [a[1], a[2]]);
        broadcast({ type: "world", n: w.n, c: w.c }, id);
        break;
      }
      case "veh_hit": {
        if (!allow(B.veh, 20, 15)) return;
        if (typeof m.id !== "string" || !VEH_ID_RE.test(m.id)) return;
        const dmg = isNum(m.dmg) ? clamp(m.dmg, 0, c.admin ? 100000 : 150) : 0;
        if (dmg <= 0) return;
        if (!c.admin && worldCarPos.size) {                 // carro tem que existir e estar ao alcance de quem bateu
          const cp = worldCarPos.get(m.id);
          if (!cp) return;
          if (c.x != null && c.z != null && dist2d(c.x, c.z, cp[0], cp[1]) > VEH_HIT_RANGE) return;
        }
        broadcast({ type: "veh_hit", id: m.id, dmg }, id);
        break;
      }
      case "sfx": {
        if (!allow(B.sfx, 24, 12)) return;
        const sid = typeof m.s === "string" ? m.s : "";
        const siren = sid === "siren_on" || sid === "siren_off";
        if (!siren && !SFX_IDS.has(sid)) return;          // só ids conhecidos
        if (c.dead && !siren) return;
        let sx = isNum(m.x) ? m.x : c.x, sz = isNum(m.z) ? m.z : c.z;
        // a fonte tem que estar perto do jogador (ex.: atendente da loja); senão usa a posição dele
        if (c.x != null && c.z != null && (!isNum(sx) || !isNum(sz) || dist2d(sx, sz, c.x, c.z) > 60)) { sx = c.x; sz = c.z; }
        const out = { type: "sfx", id, s: sid, x: isNum(sx) ? sx : null, z: isNum(sz) ? sz : null,
                      p: isNum(m.p) ? clamp(m.p, 0.45, 1.6) : 1, l: isNum(m.l) ? clamp(m.l, 0, 20000) : 0 };
        if (sid === "siren_off") broadcast(out, id);      // todo mundo para a sirene dele
        else broadcastNearRange(out, id, sx, sz, siren ? SIREN_RANGE : SFX_RANGE);
        break;
      }
      case "chat": {
        if (!allow(B.chat, 3, 1.4)) return;
        const text = String(m.text == null ? "" : m.text).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 140);
        if (!text) return;
        broadcast({ type: "chat", name: c.name, text, adm: c.admin }, null);   // nome vem do servidor
        break;
      }
      case "hit": {
        if (!allow(B.hit, 8, 10) && !c.admin) return;
        if (c.dead) return;
        if (typeof m.targetId !== "string" || m.targetId.length > 40 || m.targetId === id) return;
        const target = clients.get(m.targetId);
        if (!target || target.dead) return;
        const dtype = typeof m.dtype === "string" && Object.prototype.hasOwnProperty.call(DTYPE_CAP, m.dtype) ? m.dtype : null;
        if (!dtype) return;
        if (dtype === "nuke" && !c.admin) { tamper(c, "nuke_damage", m.type); return; }
        if (dtype === "gun" && c.weapon !== "pistol" && c.weapon !== "ak47" && !c.admin) return;
        if (!c.admin && c.x != null && target.x != null &&
            dist2d(c.x, c.z, target.x, target.z) > HIT_RANGE[dtype]) return;
        const dmg = isNum(m.dmg) ? clamp(m.dmg, 0, c.admin ? 100000 : DTYPE_CAP[dtype]) : 0;
        safeSend(target.ws, {
          type: "hit",
          fromId: id,
          dmg: dtype === "shove" ? 0 : dmg,
          dtype,
          step: Number.isInteger(m.step) ? clamp(m.step, -1, 10) : -1,
          fromX: isNum(m.fromX) ? m.fromX : 0,
          fromZ: isNum(m.fromZ) ? m.fromZ : 0
        });
        break;
      }
      case "npc_hit": {
        if (!allow(B.npc, 80, 40) && !c.admin) return;
        if (!Number.isInteger(m.idx) || m.idx < 0 || m.idx >= NPC_INDEX_MAX) return;
        const dtype = typeof m.dtype === "string" && Object.prototype.hasOwnProperty.call(DTYPE_CAP, m.dtype) ? m.dtype : "gun";
        if (dtype === "nuke" && !c.admin) { tamper(c, "nuke_damage", m.type); return; }
        const dmg = isNum(m.dmg) ? clamp(m.dmg, 0, c.admin ? 100000 : Math.max(DTYPE_CAP[dtype], 100)) : 0;
        if (!c.admin) {                                     // NPC longe demais de quem bateu: ignora
          const np = worldNpcPos[m.idx];
          if (np && c.x != null && c.z != null && dist2d(c.x, c.z, np[0], np[1]) > HIT_RANGE[dtype] + HIT_LAG_SLACK) return;
        }
        broadcast(
          {
            type: "npc_hit",
            idx: m.idx,
            dmg,
            dtype,
            fromX: isNum(m.fromX) ? m.fromX : 0,
            fromZ: isNum(m.fromZ) ? m.fromZ : 0
          },
          id
        );
        break;
      }
      case "item_drop": {
        if (!allow(B.drop, 6, 3)) return;
        if (typeof m.dropId !== "string" || !DROP_ID_RE.test(m.dropId)) return;
        if (typeof m.id !== "string" || !ITEM_DROP_IDS.has(m.id)) return;
        if (!isNum(m.x) || !isNum(m.z)) return;
        if (worldDrops.has(m.dropId)) return;               // mesmo dropId de novo: ignora
        const dx = clamp(m.x, -WORLD_LIMIT, WORLD_LIMIT), dz = clamp(m.z, -WORLD_LIMIT, WORLD_LIMIT);
        if (!c.admin && c.x != null && c.z != null && dist2d(c.x, c.z, dx, dz) > DROP_PLACE_RANGE) return;   // só larga perto de si
        if (worldDrops.size >= MAX_WORLD_DROPS) worldDrops.delete(worldDrops.keys().next().value);
        worldDrops.set(m.dropId, { x: dx, z: dz, t: Date.now() });
        broadcast(
          {
            type: "item_drop",
            dropId: m.dropId,
            id: m.id,
            count: isNum(m.count) ? clamp(Math.floor(m.count), 1, 30) : 1,
            x: dx,
            z: dz
          },
          id
        );
        break;
      }
      case "item_pickup": {
        if (!allow(B.pick, 10, 5)) return;
        if (typeof m.dropId !== "string" || !DROP_ID_RE.test(m.dropId)) return;
        const dd = worldDrops.get(m.dropId);
        if (!dd) return;                                    // só existe item que alguém largou de verdade
        if (!c.admin && c.x != null && c.z != null && dist2d(c.x, c.z, dd.x, dd.z) > DROP_PICK_RANGE) return;
        worldDrops.delete(m.dropId);
        broadcast({ type: "item_pickup", dropId: m.dropId }, id);
        break;
      }
    }
  });

  ws.on("close", () => {
    const n = (ipConns.get(ip) || 1) - 1;
    if (n <= 0) ipConns.delete(ip); else ipConns.set(ip, n);
    const c = clients.get(id);
    if (c && c.ws === ws) {
      clients.delete(id);
      broadcast({ type: "player_leave", id }, null);
      electHost();
      console.log("[WS] leave", cleanLog(c.name), id.slice(0, 8), "total=" + clients.size);
    }
  });
  ws.on("error", () => {});
});

// Heartbeat: derruba conexões fantasmas e conexões que nunca fizeram login.
const HEARTBEAT_MS = 30000;   // tolera conexão móvel ruim (antes 20 s)
const heartbeatInterval = setInterval(() => {
  const now = Date.now();
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    if (!ws.joinedFlag() && now - ws.connectedAt > UNJOINED_TIMEOUT_MS) { ws.close(4408, "idle"); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, HEARTBEAT_MS);
wss.on("close", () => clearInterval(heartbeatInterval));

/* ---------------------------------------------------------
   INÍCIO / ENCERRAMENTO
   --------------------------------------------------------- */
process.on("unhandledRejection", err => console.error("[unhandledRejection]", err));
process.on("uncaughtException", err => console.error("[uncaughtException]", err));

server.listen(PORT, () => {
  console.log("[Servidor] HTTP + WebSocket na porta " + PORT);
  console.log("[Servidor] Servindo arquivos de: " + PUBLIC_DIR + (SERVING_ROOT_DIR ? " (layout antigo: sem pasta public/)" : ""));
  console.log("[Servidor] API: POST /auth/register · POST /auth/login · GET|POST /player/:user (Bearer token)");
});

function shutdown() {
  console.log("[Servidor] encerrando…");
  clearInterval(heartbeatInterval);
  for (const ws of wss.clients) { try { ws.close(1001, "restart"); } catch (_) {} }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
