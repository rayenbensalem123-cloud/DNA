import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { getDB, saveDB, updateDB, verifyPassword, hashPassword, initializeDB, getSessionSecret, BAREME_ROLES, BAREME_LEAGUES } from './store.js';

// Best-effort email sending via the configured Gmail account (nodemailer SMTP).
// Never blocks a request — failures are swallowed so the app stays usable.
async function sendNotificationEmail(to, subject, text) {
  if (!to) return;
  try {
    const db = getDB();
    const g = (db.settings || {}).gmail || {};
    if (!g.email || !g.appPassword) return; // Gmail not configured
    const nodemailer = await import('nodemailer');
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com', port: 465, secure: true,
      auth: { user: g.email, pass: g.appPassword },
    });
    await transporter.sendMail({ from: `"Bureau d'ordre DNA" <${g.email}>`, to, subject, text });
  } catch (e) {
    console.error('Email notification failed:', e.message || e);
  }
}

const PORT = process.env.PORT || 3001;
const CLIENT_DIST = path.join(process.cwd(), 'client', 'dist');
const UPLOAD_DIR = path.join(process.cwd(), 'server', 'data', 'uploads');
const TOKEN_TTL = 1000 * 60 * 60 * 8; // 8h
// In-memory rate-limit buckets for chat posts (per server instance).
const CHAT_BUCKETS = new Map();
// Gmail INBOX cache (~45s) so polling the unread badge does not hit IMAP every time.
const GMAIL_CACHE = { at: 0, data: null };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.gz': 'application/gzip',
  '.txt': 'text/plain; charset=utf-8',
};

// Headers added to every response (API, files and the web app itself).
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; child-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https://r2.thesportsdb.com; connect-src 'self' https://*.vercel-storage.com https://vercel.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
};

function send(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, limitMB = 0.25) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return;
      size += c.length;
      if (size > limitMB * 1024 * 1024) { tooBig = true; chunks.length = 0; const e = new Error('Payload too large'); e.status = 413; reject(e); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (tooBig) return; try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { resolve({}); } });
    req.on('error', reject);
  });
}

function publicUser(u) { return { id: u.id, username: u.username, name: u.name, email: u.email || '', role: effectiveRole(u.role), commission: u.commission || null, createdAt: u.createdAt, permissions: userPerms(u), readOnly: !!u.readOnly }; }

// ---- Access by comité ---------------------------------------------------------------
// Two kinds of accounts: Administration (role "admin": sees and does everything) and comité accounts
// (role "agent", older "lecture" accounts behave the same). A comité account can send a letter to any
// comité, but only reads the letters its own comité received, and only changes a letter while it is in
// its comité. It cannot see what other comités receive or handle.
const effectiveRole = (role) => (['admin', 'supervisor', 'daf', 'chef', 'agent'].includes(role) ? role : 'agent');
function receivedBy(letter, committee) {
  return letter.commission === committee || (Array.isArray(letter.commissionHisto) && letter.commissionHisto.some((h) => h.committee === committee));
}
function canSeeLetter(user, letter) {
  if (isBureauLike(user)) return true;
  // The admin can grant a comité account the right to see every comité's mail.
  if (can(user, 'view_all')) return true;
  return user.commission
    ? (receivedBy(letter, user.commission) || letter.departCommission === user.commission || letter.createdByCommission === user.commission || letter.createdBy === user.id)
    : letter.createdBy === user.id;
}
function holdsLetter(user, letter) {
  if (isBureauLike(user)) return true;
  return user.commission ? letter.commission === user.commission : letter.createdBy === user.id;
}
// Right after sending, the sender may still attach the scanned files to the letter it just created.
function justSent(user, letter) {
  return letter.createdBy === user.id && Date.now() - Date.parse(letter.createdAt || 0) < 15 * 60 * 1000;
}
const canAttach = (user, letter) => !isReadOnly(user) && (holdsLetter(user, letter) || justSent(user, letter)) && (isBureauLike(user) || can(user, 'files'));
const NOT_IN_COMMITTEE = 'Cette lettre n’est plus dans votre comité : vous pouvez la consulter mais plus la modifier.';

// ---- Short-lived signed file links ----
// The browser (iframe/img) cannot send the Authorization header, so files are
// opened through a signed, expiring URL. The expiry is bucketed to 30-minute
// boundaries: the same viewer file mints the same URL within the bucket, so
// the browser caches the response and re-opening is instant.
function signFileToken(userId, kind, id) {
  const BUCKET = 30 * 60 * 1000;
  const exp = Math.ceil((Date.now() + BUCKET) / BUCKET) * BUCKET;
  const payload = `${userId}|${kind}|${id}|${exp}`;
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return `${Buffer.from(payload).toString('base64url')}.${sig}`;
}
function verifyFileToken(tk, kind, id) {
  try {
    const [p64, sig] = String(tk || '').split('.');
    if (!p64 || !sig) return null;
    const payload = Buffer.from(p64, 'base64url').toString('utf8');
    const expect = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const [userId, k, i, exp] = payload.split('|');
    if (k !== kind || i !== id || Number(exp) < Date.now()) return null;
    return userId;
  } catch { return null; }
}
// Accept either the Authorization header or a valid signed token for one file.
// A present Authorization user always wins: file links are for headerless
// requests (viewer iframe/img) and never upgrade an authenticated caller.
function authUserForFile(req, res, kind, id, db) {
  const headerUser = authUser(req);
  if (headerUser) return headerUser;
  const tk = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).searchParams.get('tk');
  const tkUser = tk && verifyFileToken(tk, kind, id);
  if (tkUser) {
    const found = db.users.find((u) => u.id === tkUser);
    if (found) return { ...found, role: effectiveRole(found.role) };
    return null;
  }
  return requireAuth(req, res);
}

function isAdminLike(u) { return !!u && (u.role === 'admin' || u.role === 'supervisor'); }
// Bureau-level accounts: admin, supervisor and DAF. The DAF (Directeur
// Administratif et Financier) participates in the bureau's work — courrier
// validation, tracking, the registers — without account-management powers.
function isBureauLike(u) { return !!u && (u.role === 'admin' || u.role === 'supervisor' || u.role === 'daf'); }

// ---- Login protection ---------------------------------------------------------------
// Too many wrong passwords from one address (or for one account from one address) → temporary block.
// Counters live in the shared state, not in instance memory: serverless can
// route consecutive requests to different instances, and a memory-only
// counter would reset every time (limit effectively bypassed).
const FAIL_WINDOW = 15 * 60 * 1000;
function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown');
}
function throttleMap(db) {
  if (!db.throttle || typeof db.throttle !== 'object' || Array.isArray(db.throttle)) db.throttle = {};
  return db.throttle;
}
function throttleState(db, key, limit) {
  const now = Date.now();
  const entry = throttleMap(db)[key];
  if (!entry || now - entry.first > FAIL_WINDOW) return { blocked: false };
  return entry.count >= limit ? { blocked: true, retryAfter: Math.ceil((entry.first + FAIL_WINDOW - now) / 1000) } : { blocked: false };
}
function noteFailure(db, key) {
  const now = Date.now();
  const map = throttleMap(db);
  // prune expired entries so the state cannot grow unbounded
  for (const k of Object.keys(map)) if (now - map[k].first > FAIL_WINDOW) delete map[k];
  const entry = map[key];
  if (!entry || now - entry.first > FAIL_WINDOW) map[key] = { first: now, count: 1 };
  else entry.count += 1;
}
const failuresClear = (db, key) => { delete throttleMap(db)[key]; };
// Check a password against a throwaway hash when the account does not exist, so response time never reveals which usernames exist.
const DUMMY_PASSWORD = hashPassword(crypto.randomBytes(12).toString('hex'));
const sessionVersion = (u) => Number(u?.sessionVersion || 0);
function signToken(user) {
  const payload = Buffer.from(JSON.stringify({ userId: user.id, jti: crypto.randomBytes(9).toString('hex'), pv: sessionVersion(user), expiresAt: Date.now() + TOKEN_TTL })).toString('base64url');
  const signature = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function readToken(token) {
  const [payload, signature, extra] = String(token || '').split('.');
  if (!payload || !signature || extra) return null;
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  const a = Buffer.from(signature), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
}

function authUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  const s = readToken(token);
  if (!s || !s.userId || !(s.expiresAt >= Date.now())) return null;
  const db = getDB();
  // A signed-out token stays dead even before it expires.
  if (s.jti && Array.isArray(db.revokedTokens) && db.revokedTokens.some((r) => r.jti === s.jti)) return null;
  const found = db.users.find((u) => u.id === s.userId) || null;
  // Changing a password or role ends every older session of that account.
  if (!found || Number(s.pv || 0) !== sessionVersion(found)) return null;
  return { ...found, role: effectiveRole(found.role) };
}

function requireAuth(req, res, next) {
  const user = authUser(req);
  if (!user) { send(res, 401, { error: 'Unauthenticated' }); return null; }
  req.user = user;
  return user;
}

const ROLES = ['admin', 'supervisor', 'daf', 'chef', 'agent'];
const normalizeRole = (r) => (r === 'lecture' ? 'agent' : r);
// ---- Permissions ----------------------------------------------------------------------
// The admin can delegate (and revoke at any time) individual powers to any
// chef/agent account: every check below consults these flags per request, so a
// change applies on the very next call — no re-login needed.
const PERMISSIONS = ['view_all', 'tracking', 'journal', 'create', 'edit', 'transfer', 'files', 'courriers', 'delete', 'users', 'committees'];
// A newly created chef starts with the full powers of its comité; a new agent
// starts read-only. The admin can change both afterwards.
const CHEF_DEFAULT_PERMS = { create: true, edit: true, files: true, transfer: true };
// The DAF is bureau staff: full visibility and tracking, courrier validation,
// but no account management or hard-delete powers.
const DAF_DEFAULT_PERMS = { view_all: true, tracking: true, journal: true, create: true, edit: true, transfer: true, files: true, courriers: true };
// Accounts created before the permissions system existed keep today's powers.
const LEGACY_COMITE_PERMS = { create: true, edit: true, files: true, transfer: true };
const isComiteRole = (u) => !!u && (u.role === 'agent' || u.role === 'chef');
function userPerms(user) {
  if (!user) return {};
  if (isBureauLike(user)) return Object.fromEntries(PERMISSIONS.map((p) => [p, user.role === 'daf' ? DAF_DEFAULT_PERMS[p] : true]));
  if (user.permissions && typeof user.permissions === 'object' && !Array.isArray(user.permissions)) return user.permissions;
  return { ...LEGACY_COMITE_PERMS };
}
const can = (user, perm) => !!userPerms(user)[perm];
const isReadOnly = (u) => isComiteRole(u) && !!u.readOnly;
function sanitizePerms(input) {
  const out = {};
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const p of PERMISSIONS) if (input[p]) out[p] = true;
  }
  return out;
}
function denyReadOnly(user, res) {
  if (!isReadOnly(user)) return false;
  send(res, 403, { error: 'Ce compte est en lecture seule' });
  return true;
}
function isValidStatut(s) { return ['recu', 'en_cours', 'archive'].includes(s); }
function isValidType(t) { return ['officielle', 'arrete', 'decret', 'note', 'courrier', 'mandat', 'autre'].includes(t); }
function isValidCategorie(c) { return ['administration', 'juridique', 'finances', 'rh', 'communication', 'securite', 'autre'].includes(c); }
function isValidPriorite(p) {
  const vals = Array.isArray(p) ? p : [p];
  return vals.length > 0 && vals.every((x) => ['normale', 'urgente', 'confidentielle'].includes(x));
}
function prioriteToArray(p) {
  if (Array.isArray(p)) return p;
  if (p === undefined || p === null) return ['normale'];
  return [p];
}
function isValidCommission(db, c) { return !c || (Array.isArray(db.committees) && db.committees.some((x) => x.id === c)); }

const COMMISSION_EVENTS = ['recu_comite', 'vu_comite', 'traite_comite', 'note'];

function logActivity(db, user, action, target, details) {
  if (!Array.isArray(db.activity)) db.activity = [];
  db.activity.push({ id: 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), date: new Date().toISOString(), userId: user?.id || null, userName: user?.name || '—', userRole: user ? effectiveRole(user.role) : 'agent', commission: user?.commission || null, action, target: String(target || ''), details: details || {} });
  if (db.activity.length > 3000) db.activity.splice(0, db.activity.length - 3000);
}

// A letter is "unread" for its current comité until someone in that comité opens it.
function isUnread(letter) {
  const histo = Array.isArray(letter.commissionHisto) ? letter.commissionHisto : [];
  if (!letter.commission) return false;
  let at = -1;
  histo.forEach((h, i) => { if ((h.type === 'assigne' || h.type === 'transfert') && h.committee === letter.commission) at = i; });
  if (at < 0) return false;
  return !histo.slice(at + 1).some((h) => ['vu_comite', 'recu_comite', 'traite_comite'].includes(h.type) && h.committee === letter.commission);
}

// Input hygiene: cap lengths so nobody can bloat the database with giant values.
const clip = (value, max) => String(value ?? '').slice(0, max);
function cleanParty(p) {
  const o = p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  return { nom: clip(o.nom, 200), fonction: clip(o.fonction, 200), service: clip(o.service, 200) };
}
function cleanDate(value, fallback) {
  if (!value) return fallback;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
}
const FILE_TYPES = {
  '.pdf': { mime: 'application/pdf', magic: [[0x25, 0x50, 0x44, 0x46]] },
  '.png': { mime: 'image/png', magic: [[0x89, 0x50, 0x4e, 0x47]] },
  '.jpg': { mime: 'image/jpeg', magic: [[0xff, 0xd8, 0xff]] },
  '.jpeg': { mime: 'image/jpeg', magic: [[0xff, 0xd8, 0xff]] },
};
// The file must really be what its extension says (no HTML or scripts renamed to .pdf).
function fileLooksValid(buf, ext) {
  const type = FILE_TYPES[ext];
  if (!type) return false;
  if (ext === '.pdf') return buf.subarray(0, 1024).includes('%PDF-');
  return type.magic.some((m) => m.every((byte, i) => buf[i] === byte));
}
// Browsers may display PDFs and images; anything else is always downloaded, never rendered.
const fileDisposition = (name) => `${FILE_TYPES[path.extname(String(name || '')).toLowerCase()] ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`;
// A stored file name must belong to its letter and can never point outside the upload folder.
function storedNameOk(storedAs) {
  const name = String(storedAs || '');
  return /^[\w.-]+$/.test(name) && !name.includes('..');
}
const FILE_RESPONSE_HEADERS = { ...SECURITY_HEADERS, 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=1800' };

// Lower-case and strip accents so "arbitre" finds "Arbitre" and "arbitré".
function fold(value) { return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
function validDate(value, endOfDay) {
  if (!value) return null;
  const d = new Date(endOfDay ? value + 'T23:59:59.999Z' : value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'document.pdf'));
  return base.replace(/[^\w., ()\-\u00C0-\u017F]/g, '_').slice(0, 120) || 'document.pdf';
}

function nextRef(db) {
  const year = new Date().getFullYear();
  const count = db.letters.filter((l) => (l.ref || '').startsWith(`BO-${year}-`)).length + 1;
  return `BO-${year}-${String(count).padStart(4, '0')}`;
}

function publicLetter(l) {
  const { id, createdAt, updatedAt, createdBy, ...rest } = l;
  const uploadedAt = (piece) => {
    if (piece.uploadedAt) return piece.uploadedAt;
    const stamp = String(piece.storedAs || '').split('-')[1];
    const milliseconds = parseInt(stamp, 36);
    return Number.isFinite(milliseconds) && milliseconds > 0 ? new Date(milliseconds).toISOString() : null;
  };
  return {
    ...rest,
    id, createdAt, updatedAt, createdBy,
    numeroLettre: l.numeroLettre || '',
    commission: l.commission || null,
    commissionHisto: Array.isArray(l.commissionHisto) ? l.commissionHisto : [],
    pieces: (l.pieces || []).map((p) => ({ id: p.id, nom: p.nom, taille: p.taille, uploadedAt: uploadedAt(p), hasFile: !!p.storedAs })),
  };
}

// What a user may see of a letter. Admins and supervisors see everything:
// the tracking history AND a "seen by comité" indicator computed from it.
// Comité accounts never see the history (private to the bureau d'ordre)
// — only a simple "transferred" flag so the badge still works.
function letterView(user, l) {
  const base = publicLetter(l);
  if (isBureauLike(user)) {
    return { ...base, comiteVu: l.commission ? !isUnread(l) : null };
  }
  // The admin can grant a comité account the right to see the tracking history
  // and the "seen by comité" indicator (usually together with view_all).
  const seesTracking = can(user, 'tracking');
  return {
    ...base,
    commissionHisto: seesTracking ? base.commissionHisto : [],
    transferred: (Array.isArray(l.commissionHisto) ? l.commissionHisto : []).some((h) => h.type === 'transfert'),
    comiteVu: seesTracking && l.commission ? !isUnread(l) : null,
    // A comité sees a pending transfer only on letters it currently holds.
    pendingTransfer: holdsLetter(user, l) ? (l.pendingTransfer || null) : null,
  };
}

// ---- Alerte retard automatique ----
// Crée une notification "en retard" la première fois qu'un courrier
// non archivé dépasse 15 jours. Une seule notification par courrier.
function ensureOverdueNotification(db, letter, bureauUser) {
  const already = (db.notifications || []).some((n) => n.type === 'courrier_retard' && n.courrierId === letter.id);
  if (already) return false;
  const recipients = (db.users || []).filter((u) => isBureauLike(u));
  for (const u of recipients) {
    db.notifications.push({
      id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      userId: u.id,
      type: 'courrier_retard',
      message: `Courrier "${letter.objet || letter.nom || letter.ref}" en retard (>15 j) — ref ${letter.ref}`,
      courrierId: letter.id,
      read: false,
      createdAt: new Date().toISOString(),
    });
  }
  logActivity(db, bureauUser, 'courrier.retard', letter.ref, { courrierId: letter.id });
  if (db.notifications.length > 500) db.notifications = db.notifications.slice(-500);
  return true;
}

process.on('uncaughtException', (e) => { console.error('uncaught', e); });
process.on('unhandledRejection', (e) => { console.error('unhandledRejection', e); });

const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (e) {
    console.error('Request error', req.url, e);
    if (!res.headersSent) send(res, e.status || 500, { error: (e.status === 409 || e.status === 413) ? e.message : 'Erreur serveur' });
    else res.end();
  }
});

async function route(req, res) {
  // Reads may use the short-TTL cache; writes always start from fresh state.
  await initializeDB(req.method !== 'GET' && req.method !== 'HEAD');
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method;

  if (pathname === '/api/login' && method === 'POST') {
    const body = await readBody(req);
    const db = getDB();
    const ip = clientIp(req);
    const username = clip(typeof body.username === 'string' ? body.username : '', 100).trim().toLowerCase();
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    const keyUser = `u:${ip}:${username}`, keyIp = `i:${ip}`;
    const blockedUser = throttleState(db, keyUser, 6), blockedIp = throttleState(db, keyIp, 30);
    if (blockedUser.blocked || blockedIp.blocked) {
      const wait = Math.max(blockedUser.retryAfter || 0, blockedIp.retryAfter || 0);
      return send(res, 429, { error: 'Trop de tentatives. Réessayez dans quelques minutes.' }, { 'Retry-After': String(wait) });
    }
    const user = db.users.find((u) => u.username === username);
    const valid = verifyPassword(password, user ? user.password : DUMMY_PASSWORD);
    if (!user || !valid) {
      noteFailure(db, keyUser); noteFailure(db, keyIp);
      try { await saveDB(db); } catch { /* the block still applies on the next attempt */ }
      return send(res, 401, { error: 'Identifiants invalides' });
    }
    failuresClear(db, keyUser);
    const token = signToken(user);
    try { logActivity(db, user, 'login', user.username, {}); await saveDB(db); } catch { /* logging must never block sign-in */ }
    return send(res, 200, { token, user: publicUser(user) });
  }

  if (pathname === '/api/logout' && method === 'POST') {
    const h = req.headers.authorization || '';
    const s = readToken(h.startsWith('Bearer ') ? h.slice(7) : null);
    if (s && s.jti) {
      // Remember the signed-out token until it would have expired anyway.
      try {
        const db = getDB();
        const now = Date.now();
        db.revokedTokens = (Array.isArray(db.revokedTokens) ? db.revokedTokens : []).filter((r) => r.exp > now);
        db.revokedTokens.push({ jti: s.jti, exp: Number(s.expiresAt) || now + TOKEN_TTL });
        await saveDB(db);
      } catch { /* the client still forgets the token */ }
    }
    return send(res, 200, { ok: true });
  }

  if (pathname === '/api/me' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return send(res, 200, { user: publicUser(user) });
  }

  if (pathname === '/api/users' && (method === 'GET' || method === 'POST')) {
    const user = requireAuth(req, res);
    if (!user) return;
    const manageUsers = user.role === 'admin' || can(user, 'users');
    if (!manageUsers) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    if (method === 'GET') return send(res, 200, { items: db.users.map(publicUser) });
    if (denyReadOnly(user, res)) return;
    const body = await readBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const name = clip(body.name, 100).trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    const commission = body.commission ? String(body.commission) : null;
    const role = body.role === undefined ? 'agent' : normalizeRole(String(body.role));
    if (!ROLES.includes(role)) return send(res, 400, { error: 'Rôle invalide' });
    // A delegated account manager may create chef/agent accounts only, and
    // never grants roles or permissions.
    if (!isAdminLike(user) && !['chef', 'agent'].includes(role)) return send(res, 403, { error: 'Seul le bureau d’ordre peut créer ce type de compte' });
    if (username.length < 3 || !/^[a-z0-9._-]+$/.test(username)) return send(res, 400, { error: 'Identifiant invalide (3 caractères minimum, lettres, chiffres, . _ -)' });
    if (db.users.some((u) => u.username === username)) return send(res, 409, { error: 'Cet identifiant existe déjà' });
    if (!name) return send(res, 400, { error: 'Le nom est obligatoire' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: 'Adresse email invalide' });
    if (password.length < 8) return send(res, 400, { error: 'Le mot de passe doit contenir au moins 8 caractères' });
    if (commission && !isValidCommission(db, commission)) return send(res, 400, { error: 'Comité invalide' });
    // A chef starts with the full powers of its comité, an agent starts
    // read-only; the bureau adjusts either at any time.
    let permissions;
    if (isAdminLike(user) && body.permissions !== undefined) permissions = sanitizePerms(body.permissions);
    else if (role === 'chef') permissions = { ...CHEF_DEFAULT_PERMS };
    else permissions = {};
    const created = { id: 'u' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), username, name, email, password: hashPassword(password), role, commission, permissions, readOnly: isAdminLike(user) ? !!body.readOnly : false, createdAt: new Date().toISOString() };
    db.users.push(created);
    logActivity(db, user, 'user.create', created.username, { role: created.role, commission: created.commission });
    await saveDB(db);
    return send(res, 201, { item: publicUser(created) });
  }

  const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch && method === 'PATCH') {
    const user = requireAuth(req, res);
    if (!user) return;
    const manageUsers = user.role === 'admin' || can(user, 'users');
    if (!manageUsers) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const target = db.users.find((u) => u.id === decodeURIComponent(userMatch[1]));
    if (!target) return send(res, 404, { error: 'Compte introuvable' });
    // A delegated account manager cannot touch bureau accounts.
    if (!isAdminLike(user) && ['admin', 'supervisor', 'daf'].includes(effectiveRole(target.role))) return send(res, 403, { error: 'Droits insuffisants' });
    if (denyReadOnly(user, res)) return;
    const body = await readBody(req);
    const name = clip(body.name ?? target.name, 100).trim();
    const email = body.email === undefined ? (target.email || '') : String(body.email).trim().toLowerCase();
    const commission = body.commission === undefined ? (target.commission || null) : (body.commission ? String(body.commission) : null);
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    const role = body.role === undefined ? effectiveRole(target.role) : normalizeRole(String(body.role));
    if (!ROLES.includes(role)) return send(res, 400, { error: 'Rôle invalide' });
    if (!isAdminLike(user) && role !== effectiveRole(target.role)) return send(res, 403, { error: 'Seul le bureau d’ordre peut changer un rôle' });
    if (!name) return send(res, 400, { error: 'Le nom est obligatoire' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: 'Adresse email invalide' });
    if (commission && !isValidCommission(db, commission)) return send(res, 400, { error: 'Comité invalide' });
    if (password && password.length < 8) return send(res, 400, { error: 'Le mot de passe doit contenir au moins 8 caractères' });
    if (role !== effectiveRole(target.role) && target.id === user.id) return send(res, 400, { error: 'Vous ne pouvez pas changer votre propre rôle' });
    if (target.role === 'admin' && role !== 'admin' && db.users.filter((u) => u.role === 'admin').length <= 1) return send(res, 400, { error: 'Le dernier compte administrateur doit rester administrateur' });
    // A new password, role or comité signs the account out everywhere (old tokens stop working).
    if (password || role !== effectiveRole(target.role) || commission !== (target.commission || null)) target.sessionVersion = sessionVersion(target) + 1;
    target.name = name;
    target.email = email;
    target.commission = commission;
    target.role = role;
    if (password) target.password = hashPassword(password);
    // Role and permissions are bureau-only changes; they apply on the next
    // request without signing the account out.
    if (isAdminLike(user)) {
      if (body.permissions !== undefined) target.permissions = sanitizePerms(body.permissions);
      if (body.readOnly !== undefined) target.readOnly = !!body.readOnly;
    }
    logActivity(db, user, 'user.update', target.username, { role: target.role, commission: target.commission, passwordReset: Boolean(password), permissions: isAdminLike(user) && body.permissions !== undefined ? Object.keys(target.permissions || {}).length : undefined, readOnly: isAdminLike(user) && body.readOnly !== undefined ? !!target.readOnly : undefined });
    await saveDB(db);
    // Changing your own password keeps you signed in on this device with a fresh token.
    return send(res, 200, { item: publicUser(target), ...(target.id === user.id ? { token: signToken(target) } : {}) });
  }

  if (userMatch && method === 'DELETE') {
    const user = requireAuth(req, res);
    if (!user) return;
    const manageUsers = user.role === 'admin' || can(user, 'users');
    if (!manageUsers) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const id = decodeURIComponent(userMatch[1]);
    const target = db.users.find((u) => u.id === id);
    if (!target) return send(res, 404, { error: 'Compte introuvable' });
    if (!isAdminLike(user) && ['admin', 'supervisor', 'daf'].includes(effectiveRole(target.role))) return send(res, 403, { error: 'Droits insuffisants' });
    if (denyReadOnly(user, res)) return;
    if (target.id === user.id) return send(res, 400, { error: 'Vous ne pouvez pas supprimer votre propre compte' });
    if (target.role === 'admin' && db.users.filter((u) => u.role === 'admin').length <= 1) return send(res, 400, { error: 'Le dernier compte administrateur ne peut pas être supprimé' });
    db.users = db.users.filter((u) => u.id !== id);
    logActivity(db, user, 'user.delete', target.username, {});
    await saveDB(db);
    return send(res, 200, { ok: true });
  }

  if (pathname === '/api/activity' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user) && !can(user, 'journal')) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const action = url.searchParams.get('action') || '';
    const from = validDate(url.searchParams.get('from'));
    const to = validDate(url.searchParams.get('to'), true);
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 1000);
    const items = (db.activity || [])
      .filter((a) => !action || a.action.startsWith(action))
      .filter((a) => !from || a.date >= from)
      .filter((a) => !to || a.date <= to)
      .slice(-limit).reverse();
    return send(res, 200, { items, total: (db.activity || []).length });
  }

  if (pathname === '/api/notifications' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    if (isBureauLike(user)) {
      const items = [];
      const courriers = (db.courriers || []).filter((c) => {
        if (user.role === 'daf') return c.status === 'a_valider';
        if (user.role === 'supervisor') return c.status === 'daf_valide';
        return c.status === 'a_valider' || c.status === 'daf_valide';
      });
      for (const c of courriers) {
        items.push({
          id: 'cr-' + c.id,
          type: 'courrier',
          ref: c.nom,
          objet: c.status === 'daf_valide' ? `Courrier validé DAF (superviseur requis) : ${c.nom}` : `Nouveau courrier à valider : ${c.nom}`,
          date: c.uploadedAt,
          byName: c.uploadedByName || '',
          link: '/courrier',
        });
      }
      const transfers = (db.letters || []).filter((l) => l.transferRequest && l.transferRequest.status === 'pending');
      for (const l of transfers) {
        items.push({
          id: 'tr-' + l.id,
          type: 'transfer',
          ref: l.ref,
          objet: `Demande de transfert : ${l.ref}`,
          date: l.transferRequest.requestedAt,
          byName: l.transferRequest.requestedByName || '',
          link: '/archive',
        });
      }
      if (GMAIL_CACHE.data && GMAIL_CACHE.data.unread > 0) {
        items.push({
          id: 'gmail-unread',
          type: 'gmail',
          ref: 'Gmail',
          objet: `${GMAIL_CACHE.data.unread} nouveau(x) e-mail(s) Gmail`,
          date: GMAIL_CACHE.data.items?.[0]?.date || new Date().toISOString(),
          byName: 'Gmail DNA',
          link: '/gmail',
        });
      }
      items.sort((a, b) => (a.date < b.date ? 1 : -1));
      return send(res, 200, { unread: items.length, items: items.slice(0, 50) });
    }
    if (!user.commission) return send(res, 200, { unread: 0, items: [] });
    const items = db.letters.filter((l) => l.commission === user.commission && isUnread(l))
      .map((l) => { const h = [...(l.commissionHisto || [])].reverse().find((e) => e.type === 'assigne' || e.type === 'transfert'); return { id: l.id, ref: l.ref, numeroLettre: l.numeroLettre || '', objet: l.objet || '', priorite: l.priorite || 'normale', date: h?.date || l.createdAt, fromCommittee: h?.fromCommittee || null, byName: h?.byName || '' }; })
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    return send(res, 200, { unread: items.length, items: items.slice(0, 50) });
  }

  if (pathname === '/api/committees' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    return send(res, 200, { items: db.committees });
  }

  // ---- Comité management (create + rename), admin only ----
  const committeeIdMatch = /^\/api\/committees\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if ((pathname === '/api/committees' && method === 'POST') || (committeeIdMatch && (method === 'PATCH' || method === 'DELETE'))) {
    const user = requireAuth(req, res);
    if (!user) return;
    if (user.role !== 'admin' && !can(user, 'committees')) return send(res, 403, { error: 'Droits insuffisants' });
    if (denyReadOnly(user, res)) return;
    // Force a fresh read: warm serverless instances keep an in-memory copy of
    // the state, which can predate a committee created moments ago.
    await initializeDB(true);
    const db = getDB();

    // DELETE n'a pas de nom dans le body — traiter avant la validation du nom
    if (method === 'DELETE') {
      const committee = db.committees.find((c) => c.id === committeeIdMatch[1]);
      if (!committee) return send(res, 404, { error: 'Comité introuvable' });
      const id = committee.id;
      const oldNom = committee.nom;
      let accountsDetached = 0, lettersDetached = 0;
      (db.users || []).forEach((u) => { if (u.commission === id) { u.commission = null; accountsDetached++; } });
      (db.letters || []).forEach((l) => {
        if (l.commission === id) { l.commission = null; lettersDetached++; }
        if (l.departCommission === id) l.departCommission = null;
        if (l.createdByCommission === id) l.createdByCommission = null;
      });
      db.committees = db.committees.filter((c) => c.id !== id);
      logActivity(db, user, 'committee.delete', oldNom, { committeeId: id, accountsDetached, lettersDetached, by: user.name });
      await saveDB(db);
      return send(res, 200, { ok: true, accountsDetached, lettersDetached });
    }

    const body = await readBody(req);
    const nom = String(body.nom || '').trim().replace(/\s+/g, ' ');
    if (nom.length < 2 || nom.length > 80) return send(res, 400, { error: 'Le nom du comité doit contenir entre 2 et 80 caractères' });
    if (db.committees.some((c) => c.nom.toLowerCase() === nom.toLowerCase())) return send(res, 400, { error: 'Un comité porte déjà ce nom' });

    if (method === 'POST') {
      const committee = { id: 'cm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), nom };
      db.committees.push(committee);
      logActivity(db, user, 'committee.create', nom, { committeeId: committee.id, by: user.name });
      await saveDB(db);
      return send(res, 201, { item: committee });
    }

    // PATCH: rename; references stay valid because everything points to the id
    const committee = db.committees.find((c) => c.id === committeeIdMatch[1]);
    if (!committee) return send(res, 404, { error: 'Comité introuvable' });
    if (committee.nom === nom) return send(res, 200, { item: committee });
    const oldNom = committee.nom;
    committee.nom = nom;
    logActivity(db, user, 'committee.update', nom, { committeeId: committee.id, oldName: oldNom, by: user.name });
    await saveDB(db);
    return send(res, 200, { item: committee });
  }

  // ---- Finance: barème des indemnités (par championnat et par rôle) — admin / DAF ----
  if (pathname === '/api/bareme') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!(user.role === 'admin' || user.role === 'daf')) return send(res, 403, { error: 'Réservé à l’admin et au DAF' });
    const db = getDB();
    if (method === 'GET') return send(res, 200, { bareme: db.bareme, roles: BAREME_ROLES });
    if (method === 'PUT') {
      if (denyReadOnly(user, res)) return;
      const body = await readBody(req);
      const next = {};
      for (const l of BAREME_LEAGUES) {
        next[l] = {};
        for (const r of BAREME_ROLES) {
          const v = Number(body?.bareme?.[l]?.[r]);
          if (!Number.isFinite(v) || v < 0 || v > 100000) return send(res, 400, { error: `Montant invalide (${l} · ${r})` });
          next[l][r] = Math.round(v * 1000) / 1000;
        }
      }
      db.bareme = next;
      logActivity(db, user, 'bareme.update', 'bareme', {});
      await saveDB(db);
      return send(res, 200, { bareme: db.bareme, roles: BAREME_ROLES });
    }
    return send(res, 405, { error: 'Méthode non autorisée' });
  }

  // ---- Finance: journées de championnat (matchs + désignations arbitrales) ----
  // Réservé à l'admin et au DAF (lecture comme écriture).
  const MATCH_LEAGUES = { ligue1: 'Ligue 1', ligue2: 'Ligue 2', c1: 'Amateurs C1', c2: 'Amateurs C2' };
  const matchIdMatch = /^\/api\/matches\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (pathname === '/api/matches' || pathname === '/api/matches/summary' || matchIdMatch) {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!(user.role === 'admin' || user.role === 'daf')) return send(res, 403, { error: 'Réservé à l’admin et au DAF' });
    const db = getDB();
    if (!Array.isArray(db.matches)) db.matches = [];
    // Migration: les matchs créés avant le figement reçoivent une copie du
    // barème actuel UNE SEULE FOIS, puis restent figés.
    let migrated = false;
    for (const m of db.matches) {
      if (!m.fees) { m.fees = { ...(db.bareme?.[m.league] || {}) }; migrated = true; }
    }
    if (migrated) await saveDB(db);
    const byDate = (a, b) => String(a.date || '9999').localeCompare(String(b.date || '9999')) || String(a.time || '').localeCompare(String(b.time || '')) || String(a.createdAt).localeCompare(String(b.createdAt));

    // Normalise et valide un match (création, modification et import).
    const clean = (body) => {
      const league = String(body.league || '');
      if (!MATCH_LEAGUES[league]) return { error: 'Championnat invalide' };
      const gameweek = parseInt(body.gameweek, 10);
      if (!(gameweek >= 1 && gameweek <= 60)) return { error: 'Journée invalide (1 à 60)' };
      const home = String(body.home || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      const away = String(body.away || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      if (home.length < 2 || away.length < 2) return { error: 'Indiquez les deux équipes' };
      if (home.toLowerCase() === away.toLowerCase()) return { error: 'Une équipe ne peut pas jouer contre elle-même' };
      const date = String(body.date || '').trim();
      if (date && !(/^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date)))) return { error: 'Date invalide' };
      const time = String(body.time || '').trim();
      if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { error: 'Heure invalide' };
      const venue = String(body.venue || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      const slots = (list) => {
        const arr = Array.isArray(list) ? list.slice(0, 4) : [];
        while (arr.length < 4) arr.push({});
        return arr.map((x) => {
          const raw = x && typeof x === 'object' ? x : {};
          const typed = String(raw.nom || '').trim().replace(/\s+/g, ' ').toLowerCase();
          const ref = (db.referees || []).find((r) => (raw.refereeId && r.id === String(raw.refereeId)) || (!raw.refereeId && typed && [r.prenom, r.nom].filter(Boolean).join(' ').toLowerCase() === typed)) || null;
          const nom = ref ? [ref.prenom, ref.nom].filter(Boolean).join(' ') : String(raw.nom || '').trim().replace(/\s+/g, ' ').slice(0, 120);
          return { refereeId: ref ? ref.id : null, nom };
        });
      };
      const field = slots(body.field); const varTeam = slots(body.var);
      const names = [...field, ...varTeam].map((x) => x.nom.toLowerCase()).filter(Boolean);
      if (new Set(names).size !== names.length) return { error: 'Le même arbitre est désigné deux fois dans ce match' };
      return { value: { league, gameweek, home, away, date, time, venue, field, var: varTeam } };
    };

    // Import d'un calendrier de saison complet (plusieurs journées d'un coup).
    if (pathname === '/api/matches/import' && method === 'POST') {
      if (denyReadOnly(user, res)) return;
      const body = await readBody(req);
      const league = String(body.league || '');
      if (!MATCH_LEAGUES[league]) return send(res, 400, { error: 'Championnat invalide' });
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (!rows.length) return send(res, 400, { error: 'Aucune ligne à importer' });
      if (rows.length > 1000) return send(res, 413, { error: 'Maximum 1000 matchs par import' });
      const key = (m) => `${m.league}|${m.gameweek}|${String(m.home).toLowerCase()}|${String(m.away).toLowerCase()}`;
      const seen = new Set(db.matches.map(key));
      const created = [], skipped = [], errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = clean({ ...(rows[i] || {}), league });
        if (r.error) { errors.push(`Ligne ${i + 1} : ${r.error}`); continue; }
        const k = key(r.value);
        if (seen.has(k)) { skipped.push(`Ligne ${i + 1} : ${r.value.home} - ${r.value.away} (J${r.value.gameweek}) déjà présent`); continue; }
        seen.add(k);
        const match = {
          id: 'm' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex'),
          ...r.value,
          fees: { ...(db.bareme?.[league] || {}) },
          createdAt: new Date().toISOString(),
          createdBy: user.id,
        };
        db.matches.push(match);
        created.push(match);
      }
      if (created.length) {
        logActivity(db, user, 'match.import', MATCH_LEAGUES[league], { count: created.length, league, by: user.name });
        await saveDB(db);
      }
      return send(res, 200, { created: created.length, skipped, errors, items: created });
    }

    if (pathname === '/api/matches/summary' && method === 'GET') {
      const leagues = Object.entries(MATCH_LEAGUES).map(([id, nom]) => {
        const list = db.matches.filter((m) => m.league === id);
        const weeks = [...new Set(list.map((m) => m.gameweek))].sort((a, b) => a - b);
        return { id, nom, matches: list.length, gameweeks: weeks };
      });
      return send(res, 200, { leagues });
    }
    if (pathname === '/api/matches' && method === 'GET') {
      const league = url.searchParams.get('league') || '';
      const gw = parseInt(url.searchParams.get('gameweek') || '', 10);
      const items = db.matches.filter((m) => (!league || m.league === league) && (!gw || m.gameweek === gw)).sort(byDate);
      return send(res, 200, { items });
    }

    if (method === 'POST' && pathname === '/api/matches') {
      if (denyReadOnly(user, res)) return;
      const r = clean(await readBody(req));
      if (r.error) return send(res, 400, { error: r.error });
      // Figer le barème au moment de la création: les changements futurs du
      // barème ne modifieront PAS le coût de ce match.
      const feesSnapshot = { ...(db.bareme?.[r.value.league] || {}) };
      const match = { id: 'm' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), ...r.value, fees: feesSnapshot, createdAt: new Date().toISOString(), createdBy: user.id };
      db.matches.push(match);
      logActivity(db, user, 'match.create', `${match.home} - ${match.away}`, { league: match.league, gameweek: match.gameweek, by: user.name });
      await saveDB(db);
      return send(res, 201, { item: match });
    }
    if (matchIdMatch && method === 'PATCH') {
      if (denyReadOnly(user, res)) return;
      const match = db.matches.find((m) => m.id === matchIdMatch[1]);
      if (!match) return send(res, 404, { error: 'Match introuvable' });
      const r = clean(await readBody(req));
      if (r.error) return send(res, 400, { error: r.error });
      Object.assign(match, r.value, { updatedAt: new Date().toISOString() });
      logActivity(db, user, 'match.update', `${match.home} - ${match.away}`, { league: match.league, gameweek: match.gameweek, by: user.name });
      await saveDB(db);
      return send(res, 200, { item: match });
    }
    if (matchIdMatch && method === 'DELETE') {
      if (denyReadOnly(user, res)) return;
      const idx = db.matches.findIndex((m) => m.id === matchIdMatch[1]);
      if (idx < 0) return send(res, 404, { error: 'Match introuvable' });
      const [gone] = db.matches.splice(idx, 1);
      logActivity(db, user, 'match.delete', `${gone.home} - ${gone.away}`, { league: gone.league, gameweek: gone.gameweek, by: user.name });
      await saveDB(db);
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'Méthode non autorisée' });
  }

  // ---- Referees (arbitres) ----
  const refereeIdMatch = /^\/api\/referees\/([A-Za-z0-9_-]+)$/.exec(pathname);
  // Génère un matricule unique et séquentiel: ARB-AAAA-NNNN
  const nextMatricule = (db) => {
    const year = new Date().getFullYear();
    const prefix = 'ARB-' + year + '-';
    let max = 0;
    for (const r of (db.referees || [])) {
      const m = String(r.matricule || '').match(new RegExp('^' + prefix + '(\\d{4})$'));
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
    return prefix + String(max + 1).padStart(4, '0');
  };
  // Import en lot (ex: depuis un PDF): valide et insère plusieurs arbitres d'un coup
  if (pathname === '/api/referees/import' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    if (denyReadOnly(user, res)) return;
    const body = await readBody(req, 4);
    const list = Array.isArray(body.referees) ? body.referees : [];
    if (!list.length) return send(res, 400, { error: 'Aucun arbitre à importer' });
    const db = getDB();
    const created = [], errors = [];
    for (const item of list.slice(0, 500)) {
      const nom = String(item.nom || '').trim().replace(/\s+/g, ' ');
      if (nom.length < 2) { errors.push('Nom manquant: ' + JSON.stringify(item).slice(0, 60)); continue; }
      const email = String(item.email || '').trim().toLowerCase().slice(0, 120);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { errors.push('Email invalide: ' + email); continue; }
      const referee = {
        id: 'ref' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
        nom,
        prenom: String(item.prenom || '').trim().slice(0, 120),
        grade: String(item.grade || '').trim().slice(0, 80),
        categorie: String(item.categorie || '').trim().slice(0, 80),
        region: String(item.region || '').trim().slice(0, 80),
        telephone: String(item.telephone || '').trim().slice(0, 40),
        email,
        matricule: nextMatricule(db),
        dateNaissance: String(item.dateNaissance || '').trim().slice(0, 20),
        association: String(item.association || '').trim().slice(0, 120),
        statut: ['actif', 'inactif', 'suspendu'].includes(item.statut) ? item.statut : 'actif',
        note: String(item.note || '').trim().slice(0, 2000),
        createdAt: new Date().toISOString(), createdBy: user.id,
      };
      db.referees.push(referee);
      created.push(referee);
    }
    if (created.length) {
      logActivity(db, user, 'referee.import', created.length + ' arbitres', { count: created.length, by: user.name });
      await saveDB(db);
    }
    return send(res, 200, { created: created.length, errors, items: created });
  }
  if (pathname === '/api/referees' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return send(res, 200, { items: (getDB().referees || []).slice().sort((a, b) => String(a.nom || '').localeCompare(String(b.nom || ''))) });
  }
  if ((pathname === '/api/referees' && method === 'POST') || (refereeIdMatch && (method === 'PATCH' || method === 'DELETE'))) {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    if (denyReadOnly(user, res)) return;
    const db = getDB();

    if (method === 'DELETE' && refereeIdMatch) {
      const idx = (db.referees || []).findIndex((r) => r.id === refereeIdMatch[1]);
      if (idx < 0) return send(res, 404, { error: 'Arbitre introuvable' });
      const removed = db.referees.splice(idx, 1)[0];
      logActivity(db, user, 'referee.delete', removed.nom, { refereeId: removed.id, by: user.name });
      await saveDB(db);
      return send(res, 200, { ok: true });
    }

    const body = await readBody(req);
    const nom = String(body.nom || '').trim().replace(/\s+/g, ' ');
    if (nom.length < 2 || nom.length > 120) return send(res, 400, { error: 'Le nom doit contenir entre 2 et 120 caractères' });
    const fields = {
      prenom: String(body.prenom || '').trim().slice(0, 120),
      grade: String(body.grade || '').trim().slice(0, 80),
      categorie: String(body.categorie || '').trim().slice(0, 80),
      region: String(body.region || '').trim().slice(0, 80),
      telephone: String(body.telephone || '').trim().slice(0, 40),
      email: String(body.email || '').trim().toLowerCase().slice(0, 120),
      matricule: String(body.matricule || '').trim().slice(0, 40),
      dateNaissance: String(body.dateNaissance || '').trim().slice(0, 20),
      association: String(body.association || '').trim().slice(0, 120),
      statut: ['actif', 'inactif', 'suspendu'].includes(body.statut) ? body.statut : 'actif',
      note: String(body.note || '').trim().slice(0, 2000),
    };
    if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) return send(res, 400, { error: 'Email invalide' });

    if (method === 'POST') {
      // Matricule toujours généré par la plateforme, jamais accepté du client
      const referee = { id: 'ref' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), nom, ...fields, matricule: nextMatricule(db), createdAt: new Date().toISOString(), createdBy: user.id };
      db.referees.push(referee);
      logActivity(db, user, 'referee.create', nom, { refereeId: referee.id, by: user.name });
      await saveDB(db);
      return send(res, 201, { item: referee });
    }
    // PATCH — le matricule reste immuable (généré à la création)
    const referee = (db.referees || []).find((r) => r.id === refereeIdMatch[1]);
    if (!referee) return send(res, 404, { error: 'Arbitre introuvable' });
    const { matricule: _ignored, ...editableFields } = fields;
    Object.assign(referee, { nom, ...editableFields });
    logActivity(db, user, 'referee.update', nom, { refereeId: referee.id, by: user.name });
    await saveDB(db);
    return send(res, 200, { item: referee });
  }
  if (refereeIdMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const referee = (getDB().referees || []).find((r) => r.id === refereeIdMatch[1]);
    if (!referee) return send(res, 404, { error: 'Arbitre introuvable' });
    return send(res, 200, { item: referee });
  }

  if (pathname === '/api/blob-upload' && method === 'POST') {
    let body;
    try { body = await readBody(req, 1); }
    catch { return send(res, 400, { error: 'Requête de téléversement invalide' }); }
    try {
      const { handleUpload } = await import('@vercel/blob/client');
      const result = await handleUpload({
        request: req,
        body,
        onBeforeGenerateToken: async (pathnameForBlob, clientPayload) => {
          const user = authUser(req);
          if (!user || !(isBureauLike(user) || isComiteRole(user))) throw new Error('Droits insuffisants pour ajouter un fichier');
          let details;
          try { details = JSON.parse(clientPayload || '{}'); } catch { throw new Error('Informations du fichier invalides'); }
          if (details.courrier) {
            // Scanned courriers: bureau, or a comité granted the permission.
            if (!isBureauLike(user) && !(isComiteRole(user) && can(user, 'courriers') && !isReadOnly(user))) throw new Error('Droits insuffisants pour ajouter un fichier');
            const crExt = path.extname(sanitizeFilename(details.filename)).toLowerCase();
            if (!['.pdf', '.jpg', '.jpeg', '.png'].includes(crExt)) throw new Error('Format non pris en charge pour un gros fichier (PDF, JPG ou PNG)');
            if (!pathnameForBlob.startsWith('cr-') || path.extname(pathnameForBlob).toLowerCase() !== crExt) throw new Error('Chemin de fichier invalide');
            return { allowedContentTypes: ['application/pdf', 'image/jpeg', 'image/png'], maximumSizeInBytes: 25 * 1024 * 1024, addRandomSuffix: true };
          }
          const letterId = String(details.letterId || '');
          const filename = sanitizeFilename(details.filename);
          const extension = path.extname(filename).toLowerCase();
          const letter = getDB().letters.find((item) => item.id === letterId);
          if (!letter) throw new Error('Lettre introuvable');
          if (!canAttach(user, letter) && !canSeeLetter(user, letter)) throw new Error('Lettre introuvable');
          if (!canAttach(user, letter)) throw new Error(NOT_IN_COMMITTEE);
          if (!['.pdf', '.jpg', '.jpeg', '.png'].includes(extension)) throw new Error('Format non pris en charge');
          // Vercel Blob may add a random suffix to the pathname, and the client
          // normalizes spaces in filenames. Validate the letter prefix and
          // extension instead of requiring an exact filename suffix.
          if (!pathnameForBlob.startsWith(`${letterId}-`) || path.extname(pathnameForBlob).toLowerCase() !== extension) throw new Error('Chemin de fichier invalide');
          return {
            allowedContentTypes: ['application/pdf', 'image/jpeg', 'image/png'],
            maximumSizeInBytes: 25 * 1024 * 1024,
            addRandomSuffix: true,
          };
        },
        onUploadCompleted: async () => {},
      });
      return send(res, 200, result);
    } catch (error) {
      return send(res, 400, { error: error.message || 'Téléversement impossible' });
    }
  }

  // Global search (Ctrl+K): courriers + comptes + pages
  if (pathname === '/api/search' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const q = fold((url.searchParams.get('q') || '').trim());
    if (q.length < 2) return send(res, 200, { courriers: [], comptes: [] });
    const db = getDB();
    const results = { courriers: [], comptes: [] };
    // Courriers/lettres visibles par l'utilisateur
    for (const l of (db.letters || [])) {
      if (!isBureauLike(user) && !canSeeLetter(user, l)) continue;
      const hay = fold([l.ref, l.numeroLettre, l.objet, l.expediteur?.nom, l.destinataire?.nom].join(' '));
      if (q.split(/\s+/).every((w) => hay.includes(w))) {
        results.courriers.push({ id: l.id, ref: l.ref || l.numeroLettre, objet: l.objet, statut: l.statut });
      }
      if (results.courriers.length >= 8) break;
    }
    // Comptes (admin uniquement)
    if (user.role === 'admin' || can(user, 'users')) {
      for (const u of (db.users || [])) {
        const hay = fold([u.name, u.username, u.email].join(' '));
        if (q.split(/\s+/).every((w) => hay.includes(w))) {
          results.comptes.push({ id: u.id, name: u.name, username: u.username, role: effectiveRole(u.role) });
        }
        if (results.comptes.length >= 8) break;
      }
    }
    return send(res, 200, results);
  }

  if (pathname === '/api/stats' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    const isAdmin = isBureauLike(user);
    const myCommission = user.commission || null;
    let lettres = db.letters;
    if (!isAdmin) {
      lettres = lettres.filter((l) => canSeeLetter(user, l));
    }
    const parStatut = {};
    const parCategorie = {};
    const parType = {};
    const parCommission = {};
    let recusCetteSaison = 0, archivesCetteSaison = 0, urgentes = 0;
    const now = new Date();
    const seasonStart = now.getMonth() >= 8
      ? new Date(now.getFullYear(), 8, 1)
      : new Date(now.getFullYear() - 1, 8, 1);
    const debutSaison = seasonStart.toISOString();
    for (const l of lettres) {
      const k = l.statut || 'recu';
      parStatut[k] = (parStatut[k] || 0) + 1;
      const ck = l.categorie || 'autre';
      parCategorie[ck] = (parCategorie[ck] || 0) + 1;
      const tk = l.type || 'autre';
      parType[tk] = (parType[tk] || 0) + 1;
      const mk = l.commission || 'non_assigne';
      parCommission[mk] = (parCommission[mk] || 0) + 1;
      if ((l.direction || 'entrant') === 'entrant' && (l.dateReception || l.createdAt) >= debutSaison) recusCetteSaison++;
      if (l.statut === 'archive' && (l.dateEmission || l.createdAt) >= debutSaison) archivesCetteSaison++;
      if (l.priorite === 'urgente') urgentes++;
      if (l.priorite === 'urgente') urgentes++;
    }
    return send(res, 200, {
      total: lettres.length,
      entrants: lettres.filter((l) => (l.direction || 'entrant') === 'entrant').length,
      sortants: lettres.filter((l) => l.direction === 'sortant').length,
      recusCetteSaison, archivesCetteSaison, urgentes,
      parStatut, parCategorie, parType, parCommission,
    });
  }

  if (pathname === '/api/letters' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    const q = fold((url.searchParams.get('q') || '').trim());
    const expediteurQ = fold((url.searchParams.get('expediteur') || '').trim());
    const direction = url.searchParams.get('direction') || '';
    const statut = url.searchParams.get('statut') || '';
    const type = url.searchParams.get('type') || '';
    const categorie = url.searchParams.get('categorie') || '';
    const priorite = url.searchParams.get('priorite') || '';
    const commission = url.searchParams.get('commission') || '';
    const departCommission = url.searchParams.get('departCommission') || '';
    const from = validDate(url.searchParams.get('from'), false);
    const to = validDate(url.searchParams.get('to'), true);

    const isAdmin = isBureauLike(user);
    const myCommission = user.commission || null;

    let items = db.letters.filter((l) => {
      if (direction && (l.direction || 'entrant') !== direction) return false;
      if (statut && (l.statut || 'recu') !== statut) return false;
      if (type && (l.type || 'autre') !== type) return false;
      if (categorie && (l.categorie || 'autre') !== categorie) return false;
      if (priorite && (l.priorite || 'normale') !== priorite) return false;
      if (commission === 'non_assigne' && l.commission) return false;
      if (commission && commission !== 'non_assigne' && ((l.commission || '') !== commission)) return false;
      // Comité "départ" register: letters the committee itself emitted.
      if (departCommission) {
        if ((l.departCommission || (isComiteRole(user) && (l.direction || 'entrant') === 'sortant' && l.createdBy === user.id ? user.commission : null)) !== departCommission) return false;
      }
      if (from && (l.dateEmission || l.createdAt) < from) return false;
      if (to && (l.dateEmission || l.createdAt) > to) return false;
      if (expediteurQ) {
        const sender = fold([l.expediteur?.nom, l.expediteur?.fonction, l.expediteur?.service, l.createdByName].join(' '));
        if (!sender.includes(expediteurQ)) return false;
      }
      if (q) {
        const names = (id) => (db.committees || []).find((c) => c.id === id)?.nom || '';
        // Search over what the caller is allowed to see: tracking notes are
        // bureau-private, so a comité must not be able to probe their content
        // through search matches.
        const view = letterView(user, l);
        const hay = fold([
          view.ref, view.numeroLettre, view.objet, view.personneConcernee, view.resume,
          view.expediteur?.nom, view.destinataire?.nom, view.expediteur?.fonction, view.destinataire?.fonction, view.expediteur?.service, view.destinataire?.service, view.service,
          view.createdByName, names(view.commission),
          ...(view.pieces || []).map((p) => p.nom),
          // letterView already hides the tracking history (and its notes) from
          // accounts without the "tracking" permission.
          ...(view.commissionHisto || []).map((h) => h.note),
        ].join(' '));
        // Every word must match somewhere, in any order.
        if (!q.split(/\s+/).every((word) => hay.includes(word))) return false;
      }
      // Committee-based access control: non-admins only see their own letters
      // (received by their committee or created/sent by them). Admin sees all.
      if (!isAdmin) {
        if (!canSeeLetter(user, l)) return false;
      }
      return true;
    });

    const sort = url.searchParams.get('sort') || 'date';
    items = [...items].sort((a, b) => {
      const av = sort === 'ref' ? (a.ref || '') : (a[sort] || a.createdAt || '');
      const bv = sort === 'ref' ? (b.ref || '') : (b[sort] || b.createdAt || '');
      if (av < bv) return -1;
      if (av > bv) return 1;
      return 0;
    });

    const total = items.length;
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 500);
    const page = Math.max(parseInt(url.searchParams.get('page') || '1', 10) || 1, 1);
    const start = (page - 1) * limit;
    const pageItems = items.slice(start, start + limit);

    // Alerte retard: marquer les courriers non archivés de plus de 15 jours
    // et créer une notification pour ceux qui viennent de basculer en retard.
    const fifteenDaysAgo = Date.now() - 15 * 24 * 3600 * 1000;
    let createdNotification = false;
    const viewed = pageItems.map((l) => {
      const overdue = (l.statut || 'recu') !== 'archive' && new Date(l.dateEmission || l.createdAt).getTime() < fifteenDaysAgo;
      const view = { ...letterView(user, l), unread: !isAdmin && l.commission === user.commission && isUnread(l), overdue };
      if (overdue && ensureOverdueNotification(db, l, user)) createdNotification = true;
      return view;
    });
    // Ne persister que si une NOUVELLE alerte a été créée (évite une écriture DB à chaque lecture)
    if (createdNotification) await saveDB(db);
    return send(res, 200, { items: viewed, total, page, limit });
  }

  const lettersMatch = /^\/api\/letters\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (lettersMatch) {
    const id = lettersMatch[1];
    const db = getDB();

    if (method === 'GET') {
      const user = requireAuth(req, res);
      if (!user) return;
      const letter = db.letters.find((l) => l.id === id);
      if (!letter) return send(res, 404, { error: 'Lettre introuvable' });
      // access control
      if (!canSeeLetter(user, letter)) return send(res, 404, { error: 'Lettre introuvable' });
      return send(res, 200, { item: letterView(user, letter) });
    }

    if (method === 'PATCH') {
      const user = requireAuth(req, res);
      if (!user) return;
      if (!isBureauLike(user) && !isComiteRole(user)) return send(res, 403, { error: 'Droits insuffisants' });
      const letter = db.letters.find((l) => l.id === id);
      if (!letter) return send(res, 404, { error: 'Lettre introuvable' });
      if (!canSeeLetter(user, letter)) return send(res, 404, { error: 'Lettre introuvable' });
      // Field edits: the bureau, or a comité account holding the letter (or, if
      // the admin granted view_all, any letter it can see) with the "edit"
      // permission. Read-only accounts may edit nothing.
      const mayEdit = isBureauLike(user) || (can(user, 'edit') && !isReadOnly(user) && (can(user, 'view_all') || holdsLetter(user, letter)));
      if (!mayEdit) return send(res, 403, { error: isReadOnly(user) ? 'Ce compte est en lecture seule' : (holdsLetter(user, letter) ? 'Permission « modifier les courriers » requise' : NOT_IN_COMMITTEE) });
      const body = await readBody(req);
      const nextStatut = body.statut !== undefined ? body.statut : letter.statut;
      if (!isValidStatut(nextStatut)) return send(res, 400, { error: 'Statut invalide' });
      const prevCommission = letter.commission || null;
      const nextCommission = body.commission !== undefined ? (body.commission || null) : prevCommission;
      if (!isValidCommission(db, nextCommission)) return send(res, 400, { error: 'Comité invalide' });
      // A comité's transfer needs bureau approval: record a pending request
      // instead of moving the letter. Admin/supervisor transfers stay instant.
      // The "transfer" permission authorizes *requesting* the move.
      const wantsCommission = body.commission !== undefined && nextCommission !== prevCommission;
      if (!isBureauLike(user) && wantsCommission) {
        if (isReadOnly(user)) return denyReadOnly(user, res);
        if (!can(user, 'transfer')) return send(res, 403, { error: 'Permission « transférer » requise' });
        if (!holdsLetter(user, letter)) return send(res, 403, { error: NOT_IN_COMMITTEE });
        letter.pendingTransfer = {
          to: nextCommission,
          note: clip(body.commissionNote, 2000),
          requestedBy: user.id,
          requestedByName: user.name,
          requestedAt: new Date().toISOString(),
        };
        letter.updatedAt = new Date().toISOString();
        logActivity(db, user, 'letter.transfer.request', letter.ref, { letterId: letter.id, from: prevCommission, to: nextCommission });
        await saveDB(db);
        return send(res, 200, { item: letterView(user, letter), pendingApproval: true, message: 'Transfert soumis — en attente d’approbation du bureau d’ordre' });
      }
      if (wantsCommission) letter.pendingTransfer = null;
      if (body.assignedTo !== undefined && isBureauLike(user)) letter.assignedTo = body.assignedTo || null;
      if (body.ref && isBureauLike(user)) letter.ref = clip(body.ref, 60);
      if (body.numeroLettre !== undefined) letter.numeroLettre = clip(body.numeroLettre, 60);
      Object.assign(letter, {
        direction: body.direction !== undefined ? (body.direction === 'sortant' ? 'sortant' : 'entrant') : letter.direction,
        type: body.type !== undefined ? (isValidType(body.type) ? body.type : letter.type) : letter.type,
        categorie: body.categorie !== undefined ? (isValidCategorie(body.categorie) ? body.categorie : letter.categorie) : letter.categorie,
        objet: body.objet !== undefined ? clip(body.objet, 300) : letter.objet,
        personneConcernee: body.personneConcernee !== undefined ? clip(body.personneConcernee, 200) : (letter.personneConcernee || ''),
        resume: body.resume !== undefined ? clip(body.resume, 5000) : letter.resume,
        priorite: body.priorite !== undefined ? prioriteToArray(body.priorite) : letter.priorite,
        statut: nextStatut,
        expediteur: body.expediteur !== undefined ? cleanParty(body.expediteur) : letter.expediteur,
        destinataire: body.destinataire !== undefined ? cleanParty(body.destinataire) : letter.destinataire,
        dateEmission: body.dateEmission !== undefined ? cleanDate(body.dateEmission, letter.dateEmission) : letter.dateEmission,
        dateReception: body.dateReception !== undefined ? cleanDate(body.dateReception, letter.dateReception || null) : letter.dateReception,
      });
      letter.commission = nextCommission;
      if (nextCommission !== prevCommission) {
        const eventType = prevCommission && nextCommission ? 'transfert'
          : prevCommission && !nextCommission ? 'retire'
          : 'assigne';
        letter.commissionHisto.push({
          id: 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
          date: new Date().toISOString(),
          type: eventType,
          committee: nextCommission,
          fromCommittee: prevCommission || null,
          by: user.id, byName: user.name,
          note: clip(body.commissionNote, 2000),
        });
        if (body.statut === undefined) letter.statut = 'en_cours';
      }
      letter.updatedAt = new Date().toISOString();
      logActivity(db, user, nextCommission !== prevCommission ? 'letter.transfer' : 'letter.update', letter.ref, { letterId: letter.id, from: prevCommission, to: nextCommission });
      await saveDB(db);
      const updated = db.letters.find((l) => l.id === id);
      return send(res, 200, { item: letterView(user, updated) });
    }

    // Renommer une pièce jointe : PATCH /api/letters/:id/pieces/:pieceId  { action: 'rename', name: 'nouveau nom' }
    const pieceMatch = /^\/api\/letters\/([A-Za-z0-9_-]+)\/pieces\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (pieceMatch && method === 'PATCH') {
      const user = requireAuth(req, res);
      if (!user) return;
      const db = getDB();
      const letter = db.letters.find((l) => l.id === pieceMatch[1]);
      if (!letter) return send(res, 404, { error: 'Lettre introuvable' });
      if (!canSeeLetter(user, letter)) return send(res, 404, { error: 'Lettre introuvable' });
      const mayEdit = isBureauLike(user) || (can(user, 'edit') && !isReadOnly(user) && (can(user, 'view_all') || holdsLetter(user, letter)));
      if (!mayEdit) return send(res, 403, { error: 'Droits insuffisants' });
      const body = await readBody(req);
      const action = String(body.action || '');
      if (action !== 'rename') return send(res, 400, { error: 'Action invalide' });
      const newName = clip(String(body.name || '').trim(), 120);
      if (!newName) return send(res, 400, { error: 'Nom requis' });
      const piece = (letter.pieces || []).find((p) => p.id === pieceMatch[2]);
      if (!piece) return send(res, 404, { error: 'Pièce introuvable' });
      piece.nom = newName;
      letter.updatedAt = new Date().toISOString();
      logActivity(db, user, 'piece.rename', letter.ref, { letterId: letter.id, pieceId: piece.id, newName });
      await saveDB(db);
      return send(res, 200, { item: letterView(user, letter) });
    }

    if (method === 'DELETE') {
      const user = requireAuth(req, res);
      if (!user) return;
      const letter = db.letters.find((l) => l.id === id);
      if (!letter) return send(res, 404, { error: 'Lettre introuvable' });
      // The bureau, or a comité account explicitly granted the "delete" permission.
      if (!isAdminLike(user) && !(can(user, 'delete') && !isReadOnly(user) && canSeeLetter(user, letter))) return send(res, 403, { error: 'Droits insuffisants' });
      for (const p of letter.pieces || []) {
        if (p.storedAs) {
          if (process.env.VERCEL) {
            try { const { del } = await import('@vercel/blob'); await del(p.storedAs); } catch (e) { /* ignore */ }
          } else {
            const fp = path.join(UPLOAD_DIR, p.storedAs);
            try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (e) { /* ignore */ }
          }
        }
      }
      const idx = db.letters.findIndex((l) => l.id === id);
      if (idx < 0) return send(res, 404, { error: 'Lettre introuvable' });
      db.letters.splice(idx, 1);
      logActivity(db, user, 'letter.delete', letter.ref, { objet: letter.objet });
      await saveDB(db);
      return send(res, 200, { ok: true });
    }
  }

  if (pathname === '/api/letters' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user) && !(isComiteRole(user) && can(user, 'create'))) return send(res, 403, { error: 'Droits insuffisants' });
    const body = await readBody(req);
    const db = getDB();
    if (!isValidCommission(db, body.commission || null)) return send(res, 400, { error: 'Comité invalide' });
    // A comité account must say which comité the letter goes to (its own or any other).
    if (user.role === 'agent' && !body.commission) return send(res, 400, { error: 'Choisissez le comité destinataire' });
    const commission = body.commission || null;
    const statut = body.statut || (commission ? 'en_cours' : 'recu');
    if (!isValidStatut(statut)) return send(res, 400, { error: 'Statut invalide' });
    const commissionHisto = commission
      ? [{ id: 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), date: new Date().toISOString(), type: 'assigne', committee: commission, fromCommittee: null, by: user.id, byName: user.name, note: '' }]
      : [];
    const lettre = {
      id: 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      ref: (isBureauLike(user) && body.ref) ? clip(body.ref, 60) : nextRef(db),
      numeroLettre: clip(body.numeroLettre, 60),
      direction: body.direction === 'sortant' ? 'sortant' : 'entrant',
      type: isValidType(body.type) ? body.type : 'courrier',
      categorie: isValidCategorie(body.categorie) ? body.categorie : 'autre',
      objet: clip(body.objet, 300),
      personneConcernee: clip(body.personneConcernee, 200),
      resume: clip(body.resume, 5000),
      priorite: isValidPriorite(body.priorite) ? prioriteToArray(body.priorite) : ['normale'],
      statut,
      commission,
      assignedTo: body.assignedTo || null,
      commissionHisto,
      expediteur: cleanParty(body.expediteur),
      destinataire: cleanParty(body.destinataire),
      dateEmission: cleanDate(body.dateEmission, new Date().toISOString()),
      dateReception: body.direction === 'entrant' ? cleanDate(body.dateReception, new Date().toISOString()) : cleanDate(body.dateReception, null),
      // Files are only ever attached through the upload routes; a client can never name a stored file itself.
      pieces: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: user.id,
      createdByName: user.name,
      createdByCommission: user.commission || null,
      // Internal register: a comité that emits an outgoing letter records it in
      // its own "départ" register (bureau-emitted letters are not a comité départ).
      departCommission: (isComiteRole(user) && body.direction === 'sortant') ? (user.commission || null) : null,
    };
    db.letters.push(lettre);
    logActivity(db, user, 'letter.create', lettre.ref, { letterId: lettre.id, to: commission });
    await saveDB(db);
    return send(res, 201, { item: letterView(user, lettre) });
  }

  // Committee tracking events
  const eventsMatch = /^\/api\/letters\/([A-Za-z0-9_-]+)\/commission-events$/.exec(pathname);
  if (eventsMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    const letter = db.letters.find((l) => l.id === eventsMatch[1]);
    if (!letter) return send(res, 404, { error: 'Lettre introuvable' });
    // access control
    if (!canSeeLetter(user, letter)) return send(res, 404, { error: 'Lettre introuvable' });
    const body = await readBody(req);
    const type = String(body.type || '');
    if (!COMMISSION_EVENTS.includes(type)) return send(res, 400, { error: 'Type d\'événement invalide' });
    const canManage = holdsLetter(user, letter);
    if (!canManage) return send(res, 403, { error: NOT_IN_COMMITTEE });
    // Tracking events ("vu", "traité") stay holder-only actions, but a
    // read-only account may not record any.
    if (isReadOnly(user) && !isAdminLike(user)) return denyReadOnly(user, res);
    if (type !== 'note' && !letter.commission) return send(res, 400, { error: 'Aucun comité assigné' });
    if (type === 'vu_comite' && !isUnread(letter)) return send(res, 200, { item: letterView(user, letter) });
    const event = {
      id: 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      date: new Date().toISOString(),
      type,
      committee: letter.commission,
      by: user.id, byName: user.name,
      note: clip(body.note, 2000),
    };
    letter.commissionHisto.push(event);
    if (type === 'recu_comite' || type === 'vu_comite') letter.statut = 'en_cours';
    if (type === 'traite_comite') letter.statut = 'archive';
    letter.updatedAt = new Date().toISOString();
    logActivity(db, user, 'letter.event', letter.ref, { letterId: letter.id, type });
    await saveDB(db);
    return send(res, 200, { item: letterView(user, db.letters.find((l) => l.id === letter.id)) });
  }

  // ---- Transfer approvals -------------------------------------------------------------
  // A comité's transfer request is stored on the letter as `pendingTransfer` until
  // a supervisor/admin approves it (then it is applied), rejects it, or the
  // requester (or an admin) cancels it.
  if (pathname === '/api/transfer-requests' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const items = db.letters
      .filter((l) => l.pendingTransfer)
      .map((l) => ({
        letterId: l.id,
        ref: l.ref || '',
        objet: l.objet || '',
        from: l.commission || null,
        to: l.pendingTransfer.to,
        note: l.pendingTransfer.note || '',
        requestedByName: l.pendingTransfer.requestedByName || '',
        requestedAt: l.pendingTransfer.requestedAt,
      }))
      .sort((a, b) => (a.requestedAt < b.requestedAt ? -1 : 1));
    return send(res, 200, { items });
  }

  const approvalMatch = /^\/api\/letters\/([A-Za-z0-9_-]+)\/transfer-approval$/.exec(pathname);
  if (approvalMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    const letter = db.letters.find((l) => l.id === approvalMatch[1]);
    if (!letter || !letter.pendingTransfer) return send(res, 404, { error: 'Demande de transfert introuvable' });
    const body = await readBody(req);
    const action = String(body.action || '');
    if (!['approve', 'reject', 'cancel'].includes(action)) return send(res, 400, { error: 'Action invalide' });
    const pending = letter.pendingTransfer;
    const prevCommission = letter.commission || null;

    if (action === 'cancel') {
      // The requester (while they still hold the letter) or an admin may cancel.
      if (!isBureauLike(user) && !(user.id === pending.requestedBy && holdsLetter(user, letter))) {
        return send(res, 403, { error: 'Seul l’auteur de la demande ou le bureau d’ordre peut l’annuler' });
      }
      if (!isBureauLike(user) && isReadOnly(user)) return denyReadOnly(user, res);
      letter.pendingTransfer = null;
      letter.updatedAt = new Date().toISOString();
      logActivity(db, user, 'letter.transfer.cancel', letter.ref, { letterId: letter.id, to: pending.to });
      await saveDB(db);
      return send(res, 200, { item: letterView(user, letter), message: 'Demande de transfert annulée' });
    }

    // approve / reject: bureau d'ordre only
    if (!isBureauLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    if (action === 'reject') {
      letter.pendingTransfer = null;
      letter.updatedAt = new Date().toISOString();
      logActivity(db, user, 'letter.transfer.reject', letter.ref, { letterId: letter.id, from: prevCommission, to: pending.to });
      await saveDB(db);
      return send(res, 200, { item: letterView(user, letter), message: 'Transfert refusé' });
    }
    // approve: the destination committee must still exist
    if (!isValidCommission(db, pending.to)) {
      letter.pendingTransfer = null;
      await saveDB(db);
      return send(res, 400, { error: 'Le comité destinataire n’existe plus — demande annulée' });
    }
    letter.commission = pending.to;
    letter.commissionHisto.push({
      id: 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      date: new Date().toISOString(),
      type: 'transfert',
      committee: pending.to,
      fromCommittee: prevCommission || null,
      by: pending.requestedBy || null, byName: pending.requestedByName || '',
      approvedBy: user.id, approvedByName: user.name,
      note: pending.note || '',
    });
    letter.statut = 'en_cours';
    letter.pendingTransfer = null;
    letter.updatedAt = new Date().toISOString();
    logActivity(db, user, 'letter.transfer.approve', letter.ref, { letterId: letter.id, from: prevCommission, to: pending.to });
    await saveDB(db);
    return send(res, 200, { item: letterView(user, letter), message: 'Transfert approuvé' });
  }

  // Attachments (scanned letter PDF): upload / stream / delete
  const completedUploadMatch = /^\/api\/letters\/([A-Za-z0-9_-]+)\/pieces\/complete$/.exec(pathname);
  if (completedUploadMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user) && !isComiteRole(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const letterId = completedUploadMatch[1];
    const letter = db.letters.find((item) => item.id === letterId);
    if (!letter) return send(res, 404, { error: 'Lettre introuvable' });
    // access control: non-admins may only touch their own letters
    if (!canAttach(user, letter) && !canSeeLetter(user, letter)) return send(res, 404, { error: 'Lettre introuvable' });
    if (!canAttach(user, letter)) return send(res, 403, { error: NOT_IN_COMMITTEE });
    const body = await readBody(req, 1);
    const pathnameForBlob = String(body.pathname || '');
    const filename = sanitizeFilename(body.filename);
    const extension = path.extname(filename).toLowerCase();
    if (!pathnameForBlob.startsWith(`${letterId}-`) || path.extname(pathnameForBlob).toLowerCase() !== extension) return send(res, 400, { error: 'Chemin de fichier invalide' });
    if (!['.pdf', '.jpg', '.jpeg', '.png'].includes(extension)) return send(res, 400, { error: 'Format non pris en charge' });
    try {
      const { head } = await import('@vercel/blob');
      const blob = await head(pathnameForBlob, { access: 'private' });
      if (blob.size > 25 * 1024 * 1024) return send(res, 413, { error: 'Fichier trop volumineux (25 Mo maximum)' });
      let piece = (letter.pieces || []).find((item) => item.storedAs === pathnameForBlob);
      if (!piece) {
        piece = { id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), nom: filename, taille: blob.size, storedAs: pathnameForBlob, uploadedAt: new Date().toISOString() };
        letter.pieces.push(piece);
        letter.updatedAt = new Date().toISOString();
        logActivity(db, user, 'piece.add', letter.ref, { letterId: letter.id, file: piece.nom });
        await saveDB(db);
      }
      return send(res, 201, { item: { id: piece.id, nom: piece.nom, taille: piece.taille, hasFile: true } });
    } catch (error) {
      return send(res, 400, { error: error.message || 'Fichier téléversé, mais rattachement à la lettre impossible' });
    }
  }

  const piecesMatch = /^\/api\/letters\/([A-Za-z0-9_-]+)\/pieces(?:\/([A-Za-z0-9_-]+))?$/.exec(pathname);
  if (piecesMatch) {
    const [_, letterId, pieceId] = piecesMatch;
    const db = getDB();
    const letter = db.letters.find((l) => l.id === letterId);
    if (!letter) return send(res, 404, { error: 'Lettre introuvable' });

    if (method === 'POST') {
      const user = requireAuth(req, res);
      if (!user) return;
      if (!isAdminLike(user) && !isComiteRole(user)) return send(res, 403, { error: 'Droits insuffisants' });
      if (!canAttach(user, letter) && !canSeeLetter(user, letter)) return send(res, 404, { error: 'Lettre introuvable' });
      if (!canAttach(user, letter)) return send(res, 403, { error: NOT_IN_COMMITTEE });
      let body;
      try { body = await readBody(req, 14); } catch (e) { return send(res, 413, { error: 'Fichier trop volumineux (max ~10 Mo)' }); }
      const filename = sanitizeFilename(body.filename);
      if (!/^[A-Za-z0-9+/=\s]+$/.test(String(body.dataBase64 || ''))) return send(res, 400, { error: 'Données base64 invalides' });
      const buf = Buffer.from(String(body.dataBase64), 'base64');
      if (!buf.length) return send(res, 400, { error: 'Fichier vide' });
      if (buf.length > 10 * 1024 * 1024) return send(res, 413, { error: 'Fichier trop volumineux (max 10 Mo)' });
      if (!fileLooksValid(buf, path.extname(filename).toLowerCase())) return send(res, 400, { error: 'Format non pris en charge : PDF, JPG ou PNG uniquement' });
      const storedAs = letterId + '-' + Date.now().toString(36) + '-' + filename.replace(/[^.\w]/g, '_');
      const uploadedAt = new Date().toISOString();
      if (process.env.VERCEL) {
        const { put } = await import('@vercel/blob');
        const blob = await put(storedAs, buf, { access: 'private', contentType: filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream', addRandomSuffix: true });
        const piece = { id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), nom: filename, taille: buf.length, storedAs: blob.pathname, uploadedAt };
        letter.pieces.push(piece);
        letter.updatedAt = new Date().toISOString();
        logActivity(db, user, 'piece.add', letter.ref, { letterId: letter.id, file: piece.nom });
        await saveDB(db);
        return send(res, 201, { item: { id: piece.id, nom: piece.nom, taille: piece.taille, hasFile: true }, letters: db.letters.length });
      }
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      fs.writeFileSync(path.join(UPLOAD_DIR, storedAs), buf);
      const piece = { id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), nom: filename, taille: buf.length, storedAs, uploadedAt };
      letter.pieces.push(piece);
      letter.updatedAt = new Date().toISOString();
      logActivity(db, user, 'piece.add', letter.ref, { letterId: letter.id, file: piece.nom });
      await saveDB(db);
      return send(res, 201, { item: { id: piece.id, nom: piece.nom, taille: piece.taille, hasFile: true }, letters: db.letters.length });
    }

    if (method === 'GET' && !pieceId) {
      const user = requireAuth(req, res);
      if (!user) return;
      if (!canSeeLetter(user, letter)) return send(res, 404, { error: 'Lettre introuvable' });
      return send(res, 200, { items: (letter.pieces || []).map((p) => ({ id: p.id, nom: p.nom, taille: p.taille, hasFile: !!p.storedAs })) });
    }

    if (method === 'GET' && pieceId) {
      const user = authUserForFile(req, res, 'piece', `${letterId}/${pieceId}`, db);
      if (!user) return;
      if (!canSeeLetter(user, letter)) return send(res, 404, { error: 'Fichier non disponible' });
      const piece = (letter.pieces || []).find((p) => p.id === pieceId);
      if (!piece || !piece.storedAs) return send(res, 404, { error: 'Fichier non disponible' });
      // Log the view AFTER the file has streamed (see courrier handler).
      const logView = () => { try { logActivity(db, user, 'letter.file.view', letter.ref, { letterId: letter.id, file: piece.nom }); Promise.resolve(saveDB(db)).catch(() => {}); } catch { /* logging must never break the file */ } };
      if (process.env.VERCEL) {
        const { get } = await import('@vercel/blob');
        const blob = await get(piece.storedAs, { access: 'private' });
        if (!blob || blob.statusCode !== 200) return send(res, 404, { error: 'Fichier non disponible' });
        const ext = path.extname(piece.nom).toLowerCase();
        const mime = ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : 'application/octet-stream';
        res.writeHead(200, { ...FILE_RESPONSE_HEADERS, 'Content-Type': mime, 'Content-Disposition': fileDisposition(piece.nom) });
        const { Readable } = await import('node:stream');
        Readable.fromWeb(blob.stream).pipe(res);
        res.on('finish', logView);
        return;
      }
      if (!storedNameOk(piece.storedAs)) return send(res, 404, { error: 'Fichier non disponible' });
      const filePath = path.join(UPLOAD_DIR, piece.storedAs);
      if (!fs.existsSync(filePath)) return send(res, 404, { error: 'Fichier non disponible' });
      const ext = path.extname(piece.storedAs).toLowerCase();
      const mime = ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : 'application/octet-stream';
      const data = fs.readFileSync(filePath);
      res.writeHead(200, {
        ...FILE_RESPONSE_HEADERS,
        'Content-Type': mime,
        'Content-Length': data.length,
        'Content-Disposition': fileDisposition(piece.nom),
      });
      res.end(data);
      logView();
      return;
    }

    if (method === 'DELETE' && pieceId) {
      const user = requireAuth(req, res);
      if (!user) return;
      // The bureau, or a comité account explicitly granted the "delete" permission.
      if (!isAdminLike(user) && !(can(user, 'delete') && !isReadOnly(user) && canSeeLetter(user, letter))) return send(res, 403, { error: 'Droits insuffisants' });
      const idx = (letter.pieces || []).findIndex((p) => p.id === pieceId);
      if (idx < 0) return send(res, 404, { error: 'Fichier introuvable' });
      const [removed] = letter.pieces.splice(idx, 1);
      if (removed && removed.storedAs) {
        if (process.env.VERCEL) {
          try { const { del } = await import('@vercel/blob'); await del(removed.storedAs); } catch (e) { /* ignore */ }
        } else {
          const fp = path.join(UPLOAD_DIR, removed.storedAs);
          try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (e) { /* ignore */ }
        }
      }
      letter.updatedAt = new Date().toISOString();
      logActivity(db, user, 'piece.delete', letter.ref, { letterId: letter.id });
      await saveDB(db);
      return send(res, 200, { ok: true });
    }
  }

  // ---- Signed file links (for the in-app viewer) ----
  if (pathname === '/api/file-link' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    const kind = url.searchParams.get('kind') || '';
    const id = String(url.searchParams.get('id') || '');
    let target = null;
    let ok = false;
    let base = '';
    if (kind === 'courrier') {
      const c = (db.courriers || []).find((x) => x.id === id);
      ok = !!c && !!c.storedAs && (isAdminLike(user) || c.uploadedBy === user.id);
      target = c;
      base = `/api/courriers/${id}/file`;
    } else if (kind === 'piece') {
      const sep = id.indexOf('/');
      const letterId = sep > 0 ? id.slice(0, sep) : '';
      const pieceId = sep > 0 ? id.slice(sep + 1) : '';
      const letter = (db.letters || []).find((l) => l.id === letterId);
      const piece = letter ? (letter.pieces || []).find((p) => p.id === pieceId) : null;
      ok = !!letter && !!piece && !!piece.storedAs && canSeeLetter(user, letter);
      target = piece;
      base = `/api/letters/${letterId}/pieces/${pieceId}`;
    }
    if (!ok || !target) return send(res, 404, { error: 'Fichier non disponible' });
    const ext = path.extname(target.nom || '').toLowerCase();
    const mime = ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : 'application/octet-stream';
    return send(res, 200, { url: `${base}?tk=${signFileToken(user.id, kind, id)}`, mime });
  }

  // ---- Courriers (scanned files awaiting supervisor validation) ----
  if (pathname === '/api/courriers' && (method === 'GET' || method === 'POST')) {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    if (method === 'GET') {
      const status = url.searchParams.get('status') || '';
      let items = Array.isArray(db.courriers) ? db.courriers : [];
      // non-bureau see their own uploaded courriers; the bureau sees all
      if (!isBureauLike(user)) {
        items = items.filter((c) => c.uploadedBy === user.id);
      }
      if (status) items = items.filter((c) => c.status === status);
      items = [...items].sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
      return send(res, 200, { items });
    }
    // POST: upload a scanned courrier (bureau, or a comité granted the permission)
    if (!isBureauLike(user) && !(isComiteRole(user) && can(user, 'courriers') && !isReadOnly(user))) return send(res, 403, { error: 'Droits insuffisants' });
    let body;
    try { body = await readBody(req, 14); } catch (e) { return send(res, 413, { error: 'Fichier trop volumineux (max ~10 Mo)' }); }
    const filename = sanitizeFilename(body.filename);
    // Subject read from the PDF in the browser; becomes the letter's title
    // when this scan is validated. OCR may also read expediteur, date,
    // priorite, reference, categorie — all stored on the courrier.
    const sujet = clip(String(body.sujet || '').trim(), 160);
    const expediteur = clip(String(body.expediteur || '').trim(), 120);
    const dateEmission = clip(String(body.dateEmission || '').trim(), 40);
    const priorite = isValidPriorite(body.priorite) ? prioriteToArray(body.priorite) : ['normale'];
    const reference = clip(String(body.reference || '').trim(), 40);
    const categorie = ['administration', 'juridique', 'finances', 'rh', 'communication', 'securite'].includes(body.categorie) ? body.categorie : 'administration';
    if (!/^[A-Za-z0-9+/=\s]+$/.test(String(body.dataBase64 || ''))) return send(res, 400, { error: 'Données base64 invalides' });
    const buf = Buffer.from(String(body.dataBase64), 'base64');
    if (!buf.length) return send(res, 400, { error: 'Fichier vide' });
    if (buf.length > 10 * 1024 * 1024) return send(res, 413, { error: 'Fichier trop volumineux (max 10 Mo)' });
    const storedAs = 'cr-' + Date.now().toString(36) + '-' + filename.replace(/[^.\w]/g, '_');
    const uploadedAt = new Date().toISOString();
    if (process.env.VERCEL) {
      const { put } = await import('@vercel/blob');
      const blob = await put(storedAs, buf, { access: 'private', contentType: filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream', addRandomSuffix: true });
      const courrier = { id: 'cr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), nom: filename, sujet, expediteur, dateEmission, priorite, reference, categorie, taille: buf.length, storedAs: blob.pathname, uploadedBy: user.id, uploadedByName: user.name, uploadedAt, direction: body.direction === 'sortant' ? 'sortant' : 'entrant', status: 'a_valider', note: '', rejectionReason: '', validatedBy: null, validatedAt: null, letterId: null };
      db.courriers.push(courrier);
      logActivity(db, user, 'courrier.upload', filename, { courrierId: courrier.id });
      await saveDB(db);
      return send(res, 201, { item: courrier });
    }
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    fs.writeFileSync(path.join(UPLOAD_DIR, storedAs), buf);
    const courrier = { id: 'cr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), nom: filename, sujet, expediteur, dateEmission, priorite, reference, categorie, taille: buf.length, storedAs, uploadedBy: user.id, uploadedByName: user.name, uploadedAt, direction: body.direction === 'sortant' ? 'sortant' : 'entrant', status: 'a_valider', note: '', rejectionReason: '', validatedBy: null, validatedAt: null, letterId: null };
    db.courriers.push(courrier);
    logActivity(db, user, 'courrier.upload', filename, { courrierId: courrier.id });
    await saveDB(db);
    return send(res, 201, { item: courrier });
  }

  if (pathname === '/api/courriers/complete' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user) && !(isComiteRole(user) && can(user, 'courriers') && !isReadOnly(user))) return send(res, 403, { error: 'Droits insuffisants' });
    let body;
    try { body = await readBody(req, 1); } catch { return send(res, 400, { error: 'Requête invalide' }); }
    const pathnameForBlob = String(body.pathname || '');
    const filename = sanitizeFilename(body.filename);
    const ext = path.extname(filename).toLowerCase();
    if (!pathnameForBlob.startsWith('cr-') || !/^[\w.-]+$/.test(pathnameForBlob) || pathnameForBlob.includes('..') || path.extname(pathnameForBlob).toLowerCase() !== ext) return send(res, 400, { error: 'Chemin de fichier invalide' });
    try {
      const { head } = await import('@vercel/blob');
      const blob = await head(pathnameForBlob, { access: 'private' });
      if (blob.size > 25 * 1024 * 1024) return send(res, 413, { error: 'Fichier trop volumineux (25 Mo maximum)' });
      const db = getDB();
      // Subject read from the PDF in the browser.
      const sujet = clip(String(body.sujet || '').trim(), 160);
      const expediteur = clip(String(body.expediteur || '').trim(), 120);
      const dateEmission = clip(String(body.dateEmission || '').trim(), 40);
      const priorite = isValidPriorite(body.priorite) ? prioriteToArray(body.priorite) : ['normale'];
      const reference = clip(String(body.reference || '').trim(), 40);
      const categorie = ['administration', 'juridique', 'finances', 'rh', 'communication', 'securite'].includes(body.categorie) ? body.categorie : 'administration';
      let courrier = db.courriers.find((c) => c.storedAs === pathnameForBlob);
      if (!courrier) {
        courrier = { id: 'cr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), nom: filename, sujet, expediteur, dateEmission, priorite, reference, categorie, taille: blob.size, storedAs: pathnameForBlob, uploadedBy: user.id, uploadedByName: user.name, uploadedAt: new Date().toISOString(), direction: body.direction === 'sortant' ? 'sortant' : 'entrant', status: 'a_valider', note: '', rejectionReason: '', validatedBy: null, validatedAt: null, letterId: null };
        db.courriers.push(courrier);
        logActivity(db, user, 'courrier.upload', filename, { courrierId: courrier.id });
        await saveDB(db);
      } else if (sujet && !courrier.sujet) {
        courrier.sujet = sujet;
        if (expediteur && !courrier.expediteur) courrier.expediteur = expediteur;
        if (dateEmission && !courrier.dateEmission) courrier.dateEmission = dateEmission;
        if (body.priorite && !courrier.priorite) courrier.priorite = priorite;
        if (reference && !courrier.reference) courrier.reference = reference;
        if (body.categorie && !courrier.categorie) courrier.categorie = categorie;
        await saveDB(db);
      }
      return send(res, 201, { item: courrier });
    } catch (error) {
      return send(res, 400, { error: error.message || 'Fichier téléversé, mais enregistrement impossible' });
    }
  }

  // ---- "À envoyer": validated scans waiting for the bureau to pick the comité ----
  if (pathname === '/api/to-send' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const mine = db.letters.filter((l) => l.fromCourrier);
    const view = (l) => {
      const c = (db.courriers || []).find((x) => x.id === l.fromCourrier);
      return { id: l.id, ref: l.ref, objet: l.objet, priorite: l.priorite, commission: l.commission, validatedAt: c?.validatedAt || l.createdAt, validatedBy: c ? (db.users.find((u) => u.id === c.validatedBy)?.name || '') : '', uploadedByName: c?.uploadedByName || '', fileName: c?.nom || '', pieceId: (l.pieces || [])[0]?.id || null, sentAt: (l.commissionHisto || []).find((h) => h.type === 'assigne')?.date || null };
    };
    const waiting = mine.filter((l) => !l.commission).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map(view);
    const sent = mine.filter((l) => l.commission).sort((a, b) => ((b.updatedAt || '') > (a.updatedAt || '') ? 1 : -1)).slice(0, 15).map(view);
    return send(res, 200, { waiting, sent });
  }

  const courrierMatch = /^\/api\/courriers\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (courrierMatch && (method === 'PATCH' || method === 'DELETE')) {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const courrier = db.courriers.find((c) => c.id === courrierMatch[1]);
    if (!courrier) return send(res, 404, { error: 'Courrier introuvable' });

    // DELETE: remove a courrier (e.g. a rejected scan) — bureau only
    if (method === 'DELETE') {
      const idx = db.courriers.findIndex((c) => c.id === courrier.id);
      if (idx >= 0) db.courriers.splice(idx, 1);
      logActivity(db, user, courrier.status === 'rejete' ? 'courrier.reject_delete' : 'courrier.delete', courrier.nom, { courrierId: courrier.id, by: user.name });
      await saveDB(db);
      return send(res, 200, { ok: true });
    }

    const body = await readBody(req);
    const action = String(body.action || '');
    // Person in charge: chosen among the administration staff (never a comité account).
    if (action === 'assign') {
      if (!['a_valider', 'daf_valide'].includes(courrier.status)) return send(res, 409, { error: 'Ce courrier a déjà été traité' });
      const target = body.assignedTo ? db.users.find((u) => u.id === String(body.assignedTo)) : null;
      if (body.assignedTo && (!target || !['admin', 'supervisor', 'daf'].includes(target.role))) return send(res, 400, { error: 'Employé de l’administration invalide' });
      courrier.assignedTo = target ? target.id : null;
      courrier.assignedToName = target ? target.name : '';
      logActivity(db, user, 'courrier.assign', courrier.nom, { courrierId: courrier.id, to: courrier.assignedToName, by: user.name });
      await saveDB(db);
      // Notifier l'employé responsable par email (si Gmail configuré + email renseigné)
      if (target?.email) {
        sendNotificationEmail(
          target.email,
          `Nouveau courrier assigné — ${courrier.sujet || courrier.nom}`,
          `Bonjour ${target.name},\n\nLe courrier « ${courrier.sujet || courrier.nom} » vous a été assigné par ${user.name}.\nVous en êtes le responsable jusqu'à sa clôture.\n\nCordialement,\nBureau d'ordre DNA`
        );
      }
      return send(res, 200, { item: courrier });
    }
    // Two-step validation: a courrier is first validated by the DAF
    // (status daf_valide), then by the supervisor/admin (valide → letter).
    // An admin may do both steps at once.
    if (action === 'valide_daf' && courrier.status !== 'a_valider') {
      return send(res, 409, { error: courrier.status === 'daf_valide' ? 'Ce courrier a déjà été validé par le DAF' : 'Ce courrier a déjà été traité' });
    }
    if ((action === 'valide' || action === 'rejete') && !['a_valider', 'daf_valide'].includes(courrier.status)) {
      return send(res, 409, { error: courrier.status === 'valide' ? 'Ce courrier a déjà été validé' : 'Ce courrier a déjà été traité' });
    }
    if (action === 'valide_daf') {
      if (!(user.role === 'daf' || user.role === 'admin')) return send(res, 403, { error: 'Seul le DAF (ou l’administrateur) peut faire la première validation' });
      courrier.status = 'daf_valide';
      courrier.dafValidatedBy = user.id;
      courrier.dafValidatedByName = user.name;
      courrier.dafValidatedAt = new Date().toISOString();
      courrier.dafNote = clip(body.note, 5000);
      logActivity(db, user, 'courrier.validate_daf', courrier.nom, { courrierId: courrier.id, by: user.name });
      await saveDB(db);
      return send(res, 200, { item: courrier });
    }
    if (action === 'valide') {
      if (courrier.status === 'a_valider') {
        // Without the DAF step, only an admin may validate directly.
        if (user.role !== 'admin') return send(res, 409, { error: 'Ce courrier doit d’abord être validé par le DAF' });
        courrier.dafValidatedBy = user.id;
        courrier.dafValidatedByName = user.name;
        courrier.dafValidatedAt = new Date().toISOString();
        courrier.dafNote = clip(body.note, 5000);
      }
      // Step 2 (final validation → letter) always belongs to the supervisor or admin.
      if (user.role !== 'admin' && user.role !== 'supervisor') return send(res, 403, { error: 'Seul le superviseur ou l’administrateur peut faire la validation finale' });
      // auto-create a letter (status recu) with the PDF attached; the title is
      // the subject read from the PDF when available, else the file name.
      // OCR-extracted fields (expediteur, date, priorite, categorie, reference)
      // pre-fill the letter so the bureau only has to correct, not retype.
      const letter = {
        id: 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        ref: nextRef(db),
        numeroLettre: courrier.reference || courrier.nom,
        direction: courrier.direction === 'sortant' ? 'sortant' : 'entrant',
        type: 'courrier',
        categorie: courrier.categorie || 'administration',
        objet: clip(courrier.sujet || courrier.nom.replace(/\.pdf$/i, ''), 200),
        personneConcernee: '',
        resume: clip((courrier.reference ? 'Réf. ' + courrier.reference + '. ' : '') + (body.note || ''), 5000),
        priorite: Array.isArray(courrier.priorite) ? courrier.priorite : prioriteToArray(courrier.priorite),
        statut: 'recu',
        commission: null,
        assignedTo: courrier.assignedTo || body.assignedTo || null,
        commissionHisto: [],
        expediteur: courrier.direction === 'sortant' ? { nom: 'Direction Nationale d’Arbitrage', fonction: '', service: '' } : { nom: courrier.expediteur || courrier.uploadedByName || '', fonction: '', service: '' },
        destinataire: courrier.direction === 'sortant' ? { nom: courrier.expediteur || '', fonction: '', service: '' } : { nom: 'Bureau ordre', fonction: '', service: '' },
        dateEmission: courrier.dateEmission || courrier.uploadedAt,
        dateReception: courrier.direction === 'sortant' ? null : new Date().toISOString(),
        pieces: [{ id: 'p' + Date.now().toString(36), nom: courrier.nom, taille: courrier.taille, storedAs: courrier.storedAs, uploadedAt: courrier.uploadedAt }],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        createdBy: user.id,
      };
      letter.fromCourrier = courrier.id;
      db.letters.push(letter);
      courrier.status = 'valide';
      courrier.validatedBy = user.id;
      courrier.validatedAt = new Date().toISOString();
      courrier.note = clip(body.note, 5000);
      courrier.letterId = letter.id;
      logActivity(db, user, 'courrier.validate', courrier.nom, { courrierId: courrier.id, letterRef: letter.ref, by: user.name });
      await saveDB(db);
      // Notifier le responsable que sa lettre est validée et enregistrée
      const assignee = courrier.assignedTo ? db.users.find((u) => u.id === courrier.assignedTo) : null;
      if (assignee?.email) {
        sendNotificationEmail(
          assignee.email,
          `Lettre validée — ${letter.ref}`,
          `Bonjour ${assignee.name},\n\nLa lettre « ${letter.objet} » (réf. ${letter.ref}) a été validée et enregistrée. Vous en restez le responsable jusqu'à sa clôture.\n\nCordialement,\nBureau d'ordre DNA`
        );
      }
      return send(res, 200, { item: courrier, letter: letterView(user, letter) });
    }
    if (action === 'rejete') {
      courrier.status = 'rejete';
      courrier.validatedBy = user.id;
      courrier.validatedAt = new Date().toISOString();
      courrier.rejectionReason = clip(body.rejectionReason || body.note, 500);
      courrier.note = clip(body.note, 5000);
      // notify the sender
      db.notifications.push({
        id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        userId: courrier.uploadedBy,
        type: 'courrier_rejete',
        message: `Courrier "${courrier.nom}" rejeté: ${courrier.rejectionReason || 'non conforme'}`,
        courrierId: courrier.id,
        read: false,
        createdAt: new Date().toISOString(),
      });
      // cap: notifications must never grow unbounded in the shared state
      if (db.notifications.length > 500) db.notifications = db.notifications.slice(-500);
      logActivity(db, user, 'courrier.reject', courrier.nom, { courrierId: courrier.id, reason: courrier.rejectionReason || '', sender: courrier.uploadedByName || '', by: user.name });
      await saveDB(db);
      return send(res, 200, { item: courrier });
    }
    return send(res, 400, { error: 'Action invalide' });
  }

  const courrierFileMatch = /^\/api\/courriers\/([A-Za-z0-9_-]+)\/file$/.exec(pathname);
  if (courrierFileMatch && method === 'GET') {
    const db = getDB();
    const user = authUserForFile(req, res, 'courrier', courrierFileMatch[1], db);
    if (!user) return;
    const courrier = db.courriers.find((c) => c.id === courrierFileMatch[1]);
    if (!courrier || !courrier.storedAs) return send(res, 404, { error: 'Fichier non disponible' });
    // access: bureau or uploader
    if (!isBureauLike(user) && courrier.uploadedBy !== user.id) return send(res, 404, { error: 'Fichier non disponible' });
    // Log the view AFTER the file has streamed: a synchronous save here (a
    // database write) would delay the first byte of the PDF by ~1s.
    const logView = () => { try { logActivity(db, user, 'courrier.file.view', courrier.nom, { courrierId: courrier.id }); Promise.resolve(saveDB(db)).catch(() => {}); } catch { /* logging must never break the file */ } };
    if (process.env.VERCEL) {
      const { get } = await import('@vercel/blob');
      const blob = await get(courrier.storedAs, { access: 'private' });
      if (!blob || blob.statusCode !== 200) return send(res, 404, { error: 'Fichier non disponible' });
      const ext = path.extname(courrier.nom).toLowerCase();
      const mime = ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : 'application/octet-stream';
      res.writeHead(200, { ...FILE_RESPONSE_HEADERS, 'Content-Type': mime, 'Content-Disposition': fileDisposition(courrier.nom) });
      const { Readable } = await import('node:stream');
      Readable.fromWeb(blob.stream).pipe(res);
      res.on('finish', logView);
      return;
    }
    if (!storedNameOk(courrier.storedAs)) return send(res, 404, { error: 'Fichier non disponible' });
    const filePath = path.join(UPLOAD_DIR, courrier.storedAs);
    if (!fs.existsSync(filePath)) return send(res, 404, { error: 'Fichier non disponible' });
    const ext = path.extname(courrier.storedAs).toLowerCase();
    const mime = ext === '.pdf' ? 'application/pdf' : ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : 'application/octet-stream';
    const data = fs.readFileSync(filePath);
    res.writeHead(200, { ...FILE_RESPONSE_HEADERS, 'Content-Type': mime, 'Content-Length': data.length, 'Content-Disposition': fileDisposition(courrier.nom) });
    res.end(data);
    logView();
    return;
  }

  // ---- Courrier notifications (rejections) ----
  if (pathname === '/api/courrier-notifications' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    const items = (db.notifications || []).filter((n) => n.userId === user.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return send(res, 200, { items, unread: items.filter((n) => !n.read).length });
  }

  const notifMatch = /^\/api\/courrier-notifications\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (notifMatch && method === 'PATCH') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    const n = db.notifications.find((x) => x.id === notifMatch[1] && x.userId === user.id);
    if (!n) return send(res, 404, { error: 'Notification introuvable' });
    const body = await readBody(req);
    if (body.read !== undefined) n.read = !!body.read;
    await saveDB(db);
    return send(res, 200, { item: n });
  }

  // ---- Chat + online presence -----------------------------------------------------------
  // Channels: "general" (everyone), "comite:<id>" (bureau + that committee's
  // members), "dm:<idA>:<idB>" (sorted ids; the two participants, bureau can
  // open a DM with anyone). Poll-based: the client re-fetches every few seconds.
  const chatMatch = /^\/api\/chat$/.exec(pathname);
  if (chatMatch && (method === 'GET' || method === 'POST')) {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    if (!Array.isArray(db.chat)) db.chat = [];
    if (!db.presence || typeof db.presence !== 'object') db.presence = {};

    const channelAccess = (channel) => {
      if (channel === 'general') return true;
      const comite = /^comite:([A-Za-z0-9_-]+)$/.exec(channel);
      if (comite) {
        if (!(db.committees || []).some((c) => c.id === comite[1])) return false;
        return isBureauLike(user) || user.commission === comite[1];
      }
      const dm = /^dm:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(channel);
      if (dm) {
        const [a, b] = [dm[1], dm[2]].sort();
        if (`dm:${a}:${b}` !== channel) return false;
        return user.id === a || user.id === b;
      }
      return false;
    };

    const touchPresence = (target) => {
      const d = target || db;
      const now = Date.now();
      // Prune stale entries (older than ~2 minutes).
      for (const [uid, p] of Object.entries(d.presence)) {
        if (!p || !p.at || now - new Date(p.at).getTime() > 120000) delete d.presence[uid];
      }
      const prev = d.presence[user.id];
      const entry = { name: user.name, role: effectiveRole(user.role), commission: user.commission || null, at: new Date(now).toISOString() };
      const throttled = prev && now - new Date(prev.at).getTime() < 25000;
      d.presence[user.id] = entry;
      return !throttled;
    };

    // Per-user "last read" markers so unread badges survive reloads.
    const readMarkers = (target) => {
      const d = target || db;
      if (!d.chatRead || typeof d.chatRead !== 'object') d.chatRead = {};
      let mine = d.chatRead[user.id];
      if (!mine || typeof mine !== 'object') { mine = {}; d.chatRead[user.id] = mine; }
      return mine;
    };
    const unreadCount = (channel, mine, target) => {
      const d = target || db;
      const last = (d.chat || []).reduce((acc, m) => (m.channel === channel ? m : acc), null);
      if (!last) return 0;
      const readAt = mine[channel];
      if (last.userId === user.id) return 0;
      return !readAt || last.createdAt > readAt ? 1 : 0;
    };

    if (method === 'GET' && !url.searchParams.get('channel')) {
      // Channel summary: accessible channels with unread flags + online list.
      const shouldSave = touchPresence();
      const latest = shouldSave ? await updateDB((f) => { touchPresence(f); return f; }) : db;
      const mine = readMarkers(latest);
      const channels = [{ id: 'general', name: 'Général', type: 'general', unread: unreadCount('general', mine, latest) }];
      for (const c of latest.committees || []) {
        if (!isBureauLike(user) && user.commission !== c.id) continue;
        channels.push({ id: 'comite:' + c.id, name: c.nom, type: 'comite', unread: unreadCount('comite:' + c.id, mine, latest) });
      }
      // Direct messages: channels already present in the history.
      const dmSeen = new Set();
      for (const m of latest.chat) {
        const dm = /^dm:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(m.channel);
        if (!dm || dmSeen.has(m.channel)) continue;
        dmSeen.add(m.channel);
        const ids = [dm[1], dm[2]].sort();
        if (!ids.includes(user.id)) continue;
        const otherId = ids[0] === user.id ? ids[1] : ids[0];
        const other = (latest.users || []).find((u) => u.id === otherId);
        channels.push({ id: m.channel, name: other ? other.name : otherId, type: 'dm', unread: unreadCount(m.channel, mine, latest) });
      }
      const online = Object.entries(latest.presence).map(([uid, p]) => ({ userId: uid, name: p.name, role: p.role, commission: p.commission || null }));
      return send(res, 200, { channels, online });
    }

    if (method === 'GET') {
      const channel = url.searchParams.get('channel') || 'general';
      if (!channelAccess(channel)) return send(res, 403, { error: 'Canal non autorisé' });
      const after = url.searchParams.get('after') || '';
      const shouldSave = touchPresence();
      const latest = shouldSave ? await updateDB((f) => { touchPresence(f); return f; }) : db;
      const messages = (latest.chat || [])
        .filter((m) => m.channel === channel && (!after || m.createdAt > after))
        .slice(-200);
      const online = Object.entries(latest.presence).map(([uid, p]) => ({ userId: uid, name: p.name, role: p.role, commission: p.commission || null }));
      return send(res, 200, { messages, online });
    }

    // POST a message
    if (isReadOnly(user)) return denyReadOnly(user, res);
    const body = await readBody(req);
    const channel = String(body.channel || 'general');
    const text = clip(String(body.text || '').trim(), 2000);
    if (!text) return send(res, 400, { error: 'Message vide' });
    if (!channelAccess(channel)) return send(res, 403, { error: 'Canal non autorisé' });
    // Basic rate limit: 30 messages per minute per account (in-memory; enough
    // against runaway clients, not a hard security boundary).
    const now = Date.now();
    const bucket = CHAT_BUCKETS.get(user.id);
    if (!bucket || now > bucket.reset) CHAT_BUCKETS.set(user.id, { count: 1, reset: now + 60000 });
    else {
      bucket.count += 1;
      if (bucket.count > 30) return send(res, 429, { error: 'Trop de messages — ralentissez' });
    }
    const msg = {
      id: 'm' + now.toString(36) + Math.random().toString(36).slice(2, 7),
      channel,
      userId: user.id,
      userName: user.name,
      userRole: effectiveRole(user.role),
      commission: user.commission || null,
      text,
      createdAt: new Date(now).toISOString(),
    };
    const posted = await updateDB((f) => {
      if (!Array.isArray(f.chat)) f.chat = [];
      f.chat.push(msg);
      if (f.chat.length > 1500) f.chat = f.chat.slice(-1500);
      touchPresence(f);
      return msg;
    });
    return send(res, 201, { item: posted });
  }

  // Mark a chat channel as read (unread badges).
  if (pathname === '/api/chat/read' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    if (!Array.isArray(db.chat)) db.chat = [];
    const body = await readBody(req);
    const channel = String(body.channel || '');
    const valid = channel === 'general'
      || /^comite:[A-Za-z0-9_-]+$/.test(channel) || /^dm:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(channel);
    if (!valid) return send(res, 400, { error: 'Canal invalide' });
    await updateDB((f) => {
      if (!f.chatRead || typeof f.chatRead !== 'object') f.chatRead = {};
      let mine = f.chatRead[user.id];
      if (!mine || typeof mine !== 'object') { mine = {}; f.chatRead[user.id] = mine; }
      mine[channel] = new Date().toISOString();
      // Compact the markers once they grow.
      const keys = Object.keys(mine);
      if (keys.length > 60) f.chatRead[user.id] = Object.fromEntries(keys.slice(-30).map((k) => [k, mine[k]]));
      return true;
    });
    return send(res, 200, { ok: true });
  }

  // Directory of platform members for chat / DMs (any authenticated user).
  if (pathname === '/api/chat/directory' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const db = getDB();
    const items = (db.users || []).map((u) => ({
      id: u.id,
      name: u.name,
      role: effectiveRole(u.role),
      commission: u.commission || null,
    }));
    return send(res, 200, { items });
  }

  // ---- Settings (admin only) -------------------------------------------------------------
  if (pathname === '/api/settings' && (method === 'GET' || method === 'PUT')) {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isAdminLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    if (!db.settings || typeof db.settings !== 'object') db.settings = {};
    if (method === 'GET') {
      const g = db.settings.gmail || {};
      return send(res, 200, { gmail: { email: g.email || '', appPassword: g.appPassword ? '••••••••••••' : '', configured: !!(g.email && g.appPassword) } });
    }
    if (denyReadOnly(user, res)) return;
    const body = await readBody(req);
    const gmail = body.gmail || {};
    const email = clip(String(gmail.email || ''), 200).trim().toLowerCase();
    let pass = typeof gmail.appPassword === 'string' ? gmail.appPassword.replace(/\s+/g, '') : '';
    if (pass === '••••••••••••') pass = (db.settings.gmail || {}).appPassword || ''; // untouched masked value
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: 'Adresse Gmail invalide' });
    if (email && pass && pass.length < 8) return send(res, 400, { error: 'Mot de passe d’application trop court' });
    if (!email) {
      delete db.settings.gmail;
    } else {
      const prev = db.settings.gmail || {};
      db.settings.gmail = { email, appPassword: pass || prev.appPassword || '', lastSeenUid: prev.lastSeenUid || 0 };
    }
    logActivity(db, user, email ? 'settings.update' : 'settings.clear', 'gmail', { by: user.name });
    await saveDB(db);
    GMAIL_CACHE.at = 0; // force a re-fetch with the new credentials
    return send(res, 200, { gmail: { email, appPassword: '••••••••••••', configured: !!(email && db.settings.gmail?.appPassword) } });
  }

  // ---- Templates de courrier (modèles pré-remplis) ----
  const templatesMatch = /^\/api\/templates(?:\/([A-Za-z0-9_-]+))?$/.exec(pathname);
  if (templatesMatch && (method === 'GET' || method === 'POST' || method === 'PUT' || method === 'DELETE')) {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isAdminLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    if (!Array.isArray(db.templates)) db.templates = [];
    const templateId = templatesMatch[1];

    if (method === 'GET') {
      return send(res, 200, { items: db.templates.map((t) => ({ id: t.id, nom: t.nom, objet: t.objet, type: t.type, categorie: t.categorie, priorite: t.priorite, expediteurNom: t.expediteurNom, destinataireNom: t.destinataireNom, resume: t.resume, createdByName: t.createdByName })) });
    }

    const body = await readBody(req);
    const nom = clip(String(body.nom || '').trim(), 100);
    const objet = clip(String(body.objet || '').trim(), 200);
    const type = ['courrier', 'officielle', 'note', 'arrete', 'decret', 'mandat', 'autre'].includes(body.type) ? body.type : 'courrier';
    const categorie = ['administration', 'juridique', 'finances', 'rh', 'communication', 'securite', 'autre'].includes(body.categorie) ? body.categorie : 'administration';
    const priorite = isValidPriorite(body.priorite) ? prioriteToArray(body.priorite) : ['normale'];
    const expediteurNom = clip(String(body.expediteurNom || '').trim(), 120);
    const destinataireNom = clip(String(body.destinataireNom || '').trim(), 120);
    const resume = clip(String(body.resume || '').trim(), 5000);

    if (method === 'POST') {
      if (!nom || !objet) return send(res, 400, { error: 'Nom et objet requis' });
      const t = { id: 'tmpl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), nom, objet, type, categorie, priorite, expediteurNom, destinataireNom, resume, createdBy: user.id, createdByName: user.name, createdAt: new Date().toISOString() };
      db.templates.push(t);
      logActivity(db, user, 'template.create', nom, { templateId: t.id });
      await saveDB(db);
      return send(res, 201, { item: t });
    }

    if (method === 'PUT' || method === 'DELETE') {
      const idx = db.templates.findIndex((t) => t.id === templateId);
      if (idx < 0) return send(res, 404, { error: 'Modèle introuvable' });
      if (method === 'DELETE') {
        db.templates.splice(idx, 1);
        logActivity(db, user, 'template.delete', nom, { templateId });
        await saveDB(db);
        return send(res, 200, { ok: true });
      }
      // PUT
      const t = db.templates[idx];
      t.nom = nom || t.nom;
      t.objet = objet || t.objet;
      t.type = type;
      t.categorie = categorie;
      t.priorite = priorite;
      t.expediteurNom = expediteurNom;
      t.destinataireNom = destinataireNom;
      t.resume = resume;
      logActivity(db, user, 'template.update', nom, { templateId });
      await saveDB(db);
      return send(res, 200, { item: t });
    }
  }

  // ---- Gmail (IMAP via app password) ------------------------------------------------------
  const gmailListMatch = /^\/api\/gmail\/messages(?:\/([0-9]+))?$/.exec(pathname);
  if (gmailListMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const g = (db.settings || {}).gmail || {};
    if (!g.email || !g.appPassword) return send(res, 400, { error: 'Gmail non configuré — ajoutez l’adresse et le mot de passe d’application dans les réglages' });
    const uidOnly = gmailListMatch[1];

    const openGmail = async () => {
      const { ImapFlow } = await import('imapflow');
      const client = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: g.email, pass: g.appPassword }, logger: false });
      await client.connect();
      return client;
    };

    try {
      if (uidOnly) {
        // Full message body for one uid.
        const client = await openGmail();
        try {
          const lock = await client.getMailboxLock('INBOX');
          let source = null;
          try {
            for await (const msg of client.fetch(String(uidOnly), { uid: true, source: true }, { uid: true })) source = msg.source;
          } finally { lock.release(); }
          if (!source) return send(res, 404, { error: 'Message introuvable' });
          const { simpleParser } = await import('mailparser');
          const parsed = await simpleParser(source);
          return send(res, 200, {
            uid: Number(uidOnly),
            subject: parsed.subject || '',
            from: parsed.from?.text || '',
            date: parsed.date ? parsed.date.toISOString() : null,
            text: typeof parsed.text === 'string' ? parsed.text.slice(0, 200000) : '',
            html: typeof parsed.html === 'string' ? parsed.html.slice(0, 500000) : '',
          });
        } finally { client.logout().catch(() => {}); }
      }

      // List the last 20 INBOX messages (cached ~45s).
      const nowMs = Date.now();
      if (GMAIL_CACHE.data && nowMs - GMAIL_CACHE.at < 45000) {
        return send(res, 200, GMAIL_CACHE.data);
      }
      const client = await openGmail();
      try {
        const lock = await client.getMailboxLock('INBOX');
        const items = [];
        try {
          const total = (client.mailbox && client.mailbox.exists) || 0;
          const start = Math.max(1, total - 19);
          for await (const msg of client.fetch(`${start}:*`, { uid: true, envelope: true, flags: true }, { uid: true })) {
            items.push({
              uid: msg.uid,
              subject: msg.envelope?.subject || '(Sans objet)',
              from: msg.envelope?.from?.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', ') || '',
              date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : null,
              seen: (msg.flags || []).has('\\Seen'),
            });
          }
        } finally { lock.release(); }
        items.sort((a, b) => b.uid - a.uid);
        const lastSeenUid = g.lastSeenUid || 0;
        const data = { items, unread: items.filter((m) => m.uid > lastSeenUid && !m.seen).length, configured: true, email: g.email };
        GMAIL_CACHE.data = data;
        GMAIL_CACHE.at = nowMs;
        return send(res, 200, data);
      } finally { client.logout().catch(() => {}); }
    } catch (error) {
      return send(res, 502, { error: `Connexion Gmail impossible : ${error.message || 'erreur inconnue'}` });
    }
  }

  // Test de connexion Gmail (sans sauvegarder) : POST /api/gmail/test  { email, appPassword }
  if (pathname === '/api/gmail/test' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isAdminLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const pass = String(body.appPassword || '').trim().replace(/\s+/g, '');
    if (!email || !pass) return send(res, 400, { error: 'Adresse et mot de passe requis' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: 'Adresse Gmail invalide' });
    try {
      const { ImapFlow } = await import('imapflow');
      const client = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: email, pass }, logger: false });
      await client.connect();
      await client.logout();
      return send(res, 200, { ok: true, message: 'Connexion Gmail réussie.' });
    } catch (error) {
      return send(res, 502, { error: `Connexion échouée : ${error.message || 'erreur inconnue'}` });
    }
  }

  const gmailUnreadMatch = /^\/api\/gmail\/unread$/.exec(pathname);
  if (gmailUnreadMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isBureauLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const g = (getDB().settings || {}).gmail || {};
    return send(res, 200, { configured: !!(g.email && g.appPassword), count: GMAIL_CACHE.data && Date.now() - GMAIL_CACHE.at < 45000 ? GMAIL_CACHE.data.unread : null });
  }

  if (pathname === '/api/gmail/ack' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!isAdminLike(user)) return send(res, 403, { error: 'Droits insuffisants' });
    const db = getDB();
    const body = await readBody(req);
    const uid = parseInt(body.uid, 10) || 0;
    if (!uid) return send(res, 400, { error: 'UID invalide' });
    if (!db.settings) db.settings = {};
    if (!db.settings.gmail) db.settings.gmail = {};
    if (uid > (db.settings.gmail.lastSeenUid || 0)) db.settings.gmail.lastSeenUid = uid;
    await saveDB(db);
    if (GMAIL_CACHE.data) GMAIL_CACHE.data.unread = Math.max(0, GMAIL_CACHE.data.items.filter((m) => m.uid > uid && !m.seen).length);
    return send(res, 200, { ok: true, lastSeenUid: db.settings.gmail.lastSeenUid });
  }

  // Static client
  if (method === 'GET' && !pathname.startsWith('/api')) {
    let filePath = path.join(CLIENT_DIST, pathname === '/' ? 'index.html' : pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(CLIENT_DIST, 'index.html');
    }
    const ext = path.extname(filePath);
    const contentType = MIME[ext] || 'application/octet-stream';
    const data = fs.readFileSync(filePath);
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': contentType, 'Cache-Control': ext === '.html' || path.basename(filePath) === 'sw.js' ? 'no-cache' : 'public, max-age=3600' });
    res.end(data);
    return;
  }

  return send(res, 404, { error: 'Not found' });
}

if (!process.env.VERCEL) server.listen(PORT, () => {
  console.log(`Bureau Ordre server listening on http://localhost:${PORT}`);
});


export { route };
