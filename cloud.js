// Compte Supabase : connexion, jeton, échanges avec la base. Aucune bibliothèque, seulement fetch.
// La clé ci-dessous est la clé publique du projet (faite pour être dans l'appli) : les règles RLS de la base
// limitent chacun à ses propres lignes. La clé secrète n'est jamais ici.

const BASE = 'https://fdrhfqrsdftnlxhvhiqb.supabase.co';
const KEY = 'sb_publishable_NKDXacftT82_WeHzGqzUQQ_JxP9IcYr';
const SESSION_KEY = 'pointage:session';
const PAGE = 1000;

export class CloudError extends Error {
  constructor(message, { status = 0, offline = false, auth = false } = {}) {
    super(message);
    this.status = status;
    this.offline = offline;
    this.auth = auth;
  }
}

// --- Session gardée sur le téléphone -----------------------------------------------

export function getSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
    return s?.refresh_token && s?.user?.id ? s : null;
  } catch {
    return null;
  }
}

function setSession(s) {
  try {
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // stockage plein : la session ne survivra pas à la fermeture
  }
  if (s?.user?.email) rememberEmail(s.user.email);
}

// Comptes déjà connectés sur ce téléphone : un mauvais mot de passe n'y est pas pris pour une première connexion
// (sinon chaque faute compterait parmi les essais de code, limités à 30 par heure pour tout le monde).
const KNOWN_KEY = 'pointage:comptes';
const knownEmails = () => {
  try {
    const list = JSON.parse(localStorage.getItem(KNOWN_KEY) ?? '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};
const norm = (email) => String(email).trim().toLowerCase();
export const isKnownEmail = (email) => knownEmails().includes(norm(email));

function rememberEmail(email) {
  const e = norm(email);
  const list = knownEmails();
  if (list.includes(e)) return;
  try { localStorage.setItem(KNOWN_KEY, JSON.stringify([...list, e])); } catch { /* stockage plein */ }
}

export function updateSession(fields) {
  const s = getSession();
  if (s) setSession({ ...s, ...fields });
}

function decodeJwt(token) {
  try {
    const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = decodeURIComponent(atob(b64).split('').map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''));
    return JSON.parse(json);
  } catch {
    return {};
  }
}

function sessionFrom(data, extra = {}) {
  const claims = decodeJwt(data.access_token);
  const expiresAt = Number(data.expires_at) || Math.floor(Date.now() / 1000) + (Number(data.expires_in) || 3600);
  const prev = getSession();
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: expiresAt,
    user: { id: data.user?.id ?? claims.sub, email: data.user?.email ?? claims.email ?? '' },
    admin: prev?.user?.id === (data.user?.id ?? claims.sub) ? prev.admin : false,
    ...extra,
  };
}

// --- Requêtes ---------------------------------------------------------------------

async function call(path, { method = 'GET', body, token, headers = {}, timeout = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      signal: ctrl.signal,
      headers: {
        apikey: KEY,
        ...(token && { Authorization: 'Bearer ' + token }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new CloudError('Pas de connexion', { offline: true });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = data?.error_description || data?.msg || data?.message || data?.error || `Erreur ${res.status}`;
    throw new CloudError(String(msg), { status: res.status, auth: res.status === 401 });
  }
  return { data, headers: res.headers };
}

// Jeton valide (renouvelé une minute avant expiration). Session refusée par le serveur : déconnexion.
// Un seul renouvellement à la fois : deux appels simultanés attendent le même.
let refreshing = null;
export async function token() {
  const s = getSession();
  if (!s) throw new CloudError('Non connecté', { auth: true });
  if (s.expires_at - 60 > Date.now() / 1000) return s.access_token;
  refreshing ??= renew(s).finally(() => { refreshing = null; });
  return refreshing;
}

async function renew(s) {
  try {
    const { data } = await call('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: s.refresh_token } });
    setSession(sessionFrom(data));
    return data.access_token;
  } catch (err) {
    if (!err.offline && err.status >= 400 && err.status < 500) {
      setSession(null);
      throw new CloudError('Session terminée : reconnecte-toi.', { status: err.status, auth: true });
    }
    throw err;
  }
}

const authed = async (path, opts = {}) => call(path, { ...opts, token: await token() });

// --- Connexion --------------------------------------------------------------------

const AUTH_MESSAGES = {
  'Invalid login credentials': 'E-mail ou mot de passe incorrect.',
  'User is banned': 'Ton accès a été coupé. Contacte l’administrateur.',
};

export async function signIn(email, password) {
  try {
    const { data } = await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: email.trim(), password } });
    setSession(sessionFrom(data));
    return getSession();
  } catch (err) {
    if (err.offline) throw new CloudError('Pas de connexion internet : réessaie quand tu as du réseau.', { offline: true });
    const out = new CloudError(AUTH_MESSAGES[err.message] ?? 'Connexion impossible pour le moment.', { status: err.status });
    out.invalid = err.message === 'Invalid login credentials';
    throw out;
  }
}

// Première connexion : e-mail + code donné par l'admin. Le compte est créé, ce code devient le mot de passe.
export async function claimAccess(email, code) {
  try {
    await call('/functions/v1/invite', { method: 'POST', body: { action: 'claim', email: email.trim(), code }, timeout: 30000 });
  } catch (err) {
    if (err.offline) throw new CloudError('Pas de connexion internet : réessaie quand tu as du réseau.', { offline: true });
    const known = err.status === 400 || err.status === 429;
    throw new CloudError(known ? err.message : 'Connexion impossible pour le moment.', { status: err.status });
  }
}

export async function signOut() {
  const s = getSession();
  setSession(null);
  if (s) call('/auth/v1/logout', { method: 'POST', token: s.access_token }).catch(() => {});
}

// --- Jours et profils ---------------------------------------------------------------

export async function pushDays(rows) {
  for (let i = 0; i < rows.length; i += 500) {
    await authed('/rest/v1/days?on_conflict=user_id,day', {
      method: 'POST',
      body: rows.slice(i, i + 500),
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    });
  }
}

// Lignes d'un utilisateur modifiées depuis `since` (toutes si absent), par pages.
export async function pullDays(userId, since = null) {
  const out = [];
  const filter = since ? `&synced_at=gt.${encodeURIComponent(since)}` : '';
  for (let offset = 0; ; offset += PAGE) {
    const { data } = await authed(
      `/rest/v1/days?select=day,place,chantier,heures,leave,synced_at&user_id=eq.${userId}${filter}&order=synced_at.asc,day.asc&limit=${PAGE}&offset=${offset}`,
    );
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) return out;
  }
}

export async function getProfile(userId) {
  const { data } = await authed(`/rest/v1/profiles?select=id,email,name,home_address&id=eq.${userId}`);
  return data?.[0] ?? null;
}

export async function updateProfile(userId, fields) {
  await authed(`/rest/v1/profiles?id=eq.${userId}`, {
    method: 'PATCH',
    body: { ...fields, updated_at: new Date().toISOString() },
    headers: { Prefer: 'return=minimal' },
  });
}

export async function checkAdmin() {
  const { data } = await authed('/rest/v1/rpc/is_admin', { method: 'POST', body: {} });
  const admin = data === true;
  updateSession({ admin });
  return admin;
}

// --- Notifications de rappel (fonction « rappel ») -------------------------------------

export async function pushKey() {
  const { data } = await call('/functions/v1/rappel', { method: 'POST', body: { action: 'key' }, timeout: 30000 });
  if (!data?.key) throw new CloudError('Clé de notification indisponible');
  return data.key;
}
export const savePush = (endpoint, time) =>
  authed('/functions/v1/rappel', { method: 'POST', body: { action: 'subscribe', endpoint, time }, timeout: 30000 });
export const deletePush = (endpoint) =>
  authed('/functions/v1/rappel', { method: 'POST', body: { action: 'unsubscribe', endpoint }, timeout: 30000 });

// --- Espace admin -------------------------------------------------------------------

export async function listProfiles() {
  const { data } = await authed('/rest/v1/profiles?select=id,email,name,home_address&order=name.asc');
  return data ?? [];
}

async function adminAction(body) {
  const { data } = await authed('/functions/v1/invite', { method: 'POST', body, timeout: 30000 });
  return data;
}

// Comptes et places en attente (codes pas encore utilisés).
export const listAccounts = async () => {
  const data = await adminAction({ action: 'list' });
  return { users: data?.users ?? [], codes: data?.codes ?? [] };
};
export const newAccessCode = () => adminAction({ action: 'newcode' });
export const cancelAccessCode = (id) => adminAction({ action: 'cancelcode', id });
export const setUserPassword = (userId, password) => adminAction({ action: 'password', userId, password });
export const revokeUser = (userId) => adminAction({ action: 'revoke', userId });
export const restoreUser = (userId) => adminAction({ action: 'restore', userId });
