/* =========================================================
   임용 준비 저장소 문지기 (Cloudflare Worker + R2)
   · 로그인: 구글 로그인(ID 토큰)을 확인하고, 30일짜리 로그인 표(세션)를 줌
   · 팀(스터디): 누구나 만들고, 초대 링크로 들어옴. 팀원만 그 팀 폴더를 읽고 씀
   · 공통 Q&A: 로그인한 사람은 모두 읽고, 관리자만 씀
   R2 안의 모양
     public/qna.json              공통 Q&A
     admin/messages.json          관리자가 팀장에게 보낸 메시지
     teams/<id>/qna.json          관리자가 그 스터디에만 답한 Q&A
     teams/<id>/share.json        문제나눔 글·댓글·답글 (사진은 files/imy/simg:<id>)
     users/<이메일>.json           {teams: [팀 id…]}
     teams/<id>/team.json         {id, name, leader, members, names, invite, used, byMember, created, updated, deleted?: {at, by}}
                                  deleted가 있으면 휴지통: 팀원에게는 없는 스터디, 파일은 그대로, 30일 뒤 진짜로 지움 (관리자가 되살릴 수 있음)
     teams/<id>/doc/<이름>.json    data(임용 준비 기록) · textbook(교과서 분석 기록)
     teams/<id>/files/<키>         영상 · PDF · 사진 · 메모장 (customMetadata.by = 올린 사람, 메모장은 올린 사람만 읽음)
   각자 기록: doc 안의 imy:ann@<나>:… · tbl:mine@<나>:… 는 주인만 봄 (관리자 형광펜 메모는 같은 스터디원도 봄)
   환경 값 (wrangler.toml): CLIENT_ID, ADMIN_EMAILS, ORIGINS / 비밀 값: SESSION_SECRET, NTFY_TOPIC(관리자 휴대폰 알림 채널, 없으면 알림 안 보냄)
   ========================================================= */

const SESSION_DAYS = 30;
let CTX = null;
// 관리자 휴대폰 알림 (ntfy.sh): 올린 사람의 구글 이름만 넣음 (이메일·글 내용은 넣지 않음). 응답을 기다리지 않고, 실패해도 요청·질문 저장에는 영향 없음
const APP_URL = 'https://kimminjae13579-netizen.github.io/imyong-prep/';
function notifyAdmin(env, me, title, hash) {
  if (!env.NTFY_TOPIC || isAdmin(env, me.email)) return;   // 관리자 자신이 보낸 것은 알리지 않음
  const who = String(me.name || '').trim().slice(0, 30) || '스터디원';
  const p = fetch('https://ntfy.sh/', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({topic: env.NTFY_TOPIC, title: `${title} · ${who}`, message: `${who} 님이 올렸어요. 임용 준비 앱에서 확인해 주세요.`, click: APP_URL + hash, tags: ['bell']})}).catch(() => {});
  if (CTX) CTX.waitUntil(p);
}
// 제한 (0 = 제한 없음). 나중에 필요하면 숫자만 바꾸면 됨
const TEAM_QUOTA_BYTES = 20 * 1024 ** 3;   // 팀(스터디)당 용량: 20GB
const TEAMS_PER_USER = 0;        // 한 사람이 만들 수 있는 팀 수
const DOC_NAMES = new Set(['data', 'textbook']);
const KEY_RE = /^[\w:.\-\/]{1,200}$/;

export default {
  async fetch(req, env, ctx) {
    CTX = ctx;
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: cors});
    let res;
    try { res = await handle(req, env); }
    catch (e) { res = e instanceof Response ? e : json({error: '서버 오류: ' + (e.message || e)}, 500); }
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors)) h.set(k, v);
    return new Response(res.body, {status: res.status, headers: h});
  },
  // 매일 새벽 3시(한국 시간): 휴지통에 30일 넘게 있던 스터디를 진짜로 지움
  async scheduled(ev, env, ctx) { ctx.waitUntil(purgeTrash(env)); }
};

function corsHeaders(req, env) {
  const o = req.headers.get('Origin') || '', ok = (env.ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return ok.includes(o) ? {
    'Access-Control-Allow-Origin': o, 'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-Match',
    'Access-Control-Expose-Headers': 'X-Etag, X-Size, X-Type',
    'Access-Control-Max-Age': '86400'
  } : {'Vary': 'Origin'};
}
const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), {status, headers: {'Content-Type': 'application/json; charset=utf-8', ...headers}});
const fail = (msg, status = 400) => { throw json({error: msg}, status); };

async function handle(req, env) {
  const url = new URL(req.url), p = url.pathname.replace(/\/+$/, '').split('/').slice(1).map(decodeURIComponent), m = req.method;
  if (p[0] === 'auth' && m === 'POST') return auth(req, env);
  if (p[0] === '' || p.length === 0) return json({ok: true});
  const me = await session(req, env);
  if (p[0] === 'me' && m === 'GET') return json(await meInfo(env, me));
  if (p[0] === 'qna') return qna(req, env, me, p.slice(1));
  if (p[0] === 'req') return requests(req, env, me, p.slice(1));
  if (p[0] === 'msg') return messages(req, env, me, p.slice(1));
  if (p[0] === 'admin' && p[1] === 'teams' && m === 'GET' && !p[2]) return adminTeams(env, me);
  if (p[0] === 'admin' && p[1] === 'send-doc' && m === 'POST') return sendDoc(req, env, me);
  if (p[0] === 'admin' && p[1] === 'teams' && p[2]) return adminTrash(req, env, me, p[2], p[3] || '');
  if (p[0] === 'teams' && m === 'POST' && p.length === 1) return createTeam(req, env, me);
  if (p[0] === 'join' && m === 'POST') return joinTeam(req, env, me);
  if (p[0] === 't' && p[1]) return teamRoute(req, env, me, p.slice(1), url);
  fail('없는 주소예요.', 404);
}

/* ---------- 로그인 ---------- */
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const enc = new TextEncoder(), dec = new TextDecoder();
let googleKeys = null, googleKeysAt = 0;
async function googleKey(kid) {
  if (!googleKeys || Date.now() - googleKeysAt > 3600e3 || !googleKeys[kid]) {
    const j = await (await fetch('https://www.googleapis.com/oauth2/v3/certs')).json();
    googleKeys = {}; googleKeysAt = Date.now();
    for (const k of j.keys) googleKeys[k.kid] = await crypto.subtle.importKey('jwk', k, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['verify']);
  }
  return googleKeys[kid];
}
async function verifyGoogle(token, env) {
  const [h, b, s] = String(token || '').split('.'); if (!s) fail('로그인 정보가 이상해요.', 401);
  const head = JSON.parse(dec.decode(unb64u(h))), body = JSON.parse(dec.decode(unb64u(b)));
  const key = await googleKey(head.kid); if (!key) fail('로그인 정보를 확인하지 못했어요.', 401);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64u(s), enc.encode(h + '.' + b));
  if (!ok) fail('로그인 정보가 이상해요.', 401);
  if (body.aud !== env.CLIENT_ID) fail('이 앱의 로그인이 아니에요.', 401);
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(body.iss)) fail('구글 로그인이 아니에요.', 401);
  if (body.exp * 1000 < Date.now()) fail('로그인 시간이 지났어요. 다시 로그인해 주세요.', 401);
  if (!body.email || body.email_verified === false) fail('이메일이 확인된 구글 계정만 쓸 수 있어요.', 401);
  return {email: body.email.toLowerCase(), name: body.name || body.email.split('@')[0]};
}
async function hmac(env, data) {
  if (!env.SESSION_SECRET) fail('서버 설정(SESSION_SECRET)이 없어요.', 500);
  const k = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}
async function auth(req, env) {
  const {credential} = await req.json().catch(() => ({}));
  const u = await verifyGoogle(credential, env);
  const payload = b64u(enc.encode(JSON.stringify({e: u.email, n: u.name, x: Date.now() + SESSION_DAYS * 864e5})));
  const token = payload + '.' + await hmac(env, payload);
  return json({token, ...(await meInfo(env, u))});
}
async function session(req, env) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, ''), [payload, sig] = t.split('.');
  if (!payload || !sig || sig !== await hmac(env, payload)) fail('로그인이 필요해요.', 401);
  const o = JSON.parse(dec.decode(unb64u(payload)));
  if (o.x < Date.now()) fail('로그인한 지 오래돼서 다시 로그인해야 해요.', 401);
  return {email: o.e, name: o.n};
}
const isAdmin = (env, email) => (env.ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).includes(email);

/* ---------- R2 도우미 ---------- */
const getJSON = async (env, key) => { const o = await env.BUCKET.get(key); return o ? {v: await o.json(), etag: o.etag} : null; };
// 읽고 고쳐서 쓰기: 그사이 다른 사람이 고쳤으면 다시 읽어서 다시 고침
async function mutate(env, key, fn) {
  for (let i = 0; i < 8; i++) {
    const cur = await getJSON(env, key), nv = await fn(cur ? cur.v : null);
    if (nv === undefined) return cur ? cur.v : null;
    if (nv === null) { await env.BUCKET.delete(key); return null; }
    const r = await env.BUCKET.put(key, JSON.stringify(nv), {httpMetadata: {contentType: 'application/json'}, ...(cur ? {onlyIf: {etagMatches: cur.etag}} : {})});
    if (r) return nv;
  }
  fail('동시에 고치는 사람이 많아요. 잠시 뒤 다시 해 주세요.', 409);
}
const userKey = email => `users/${email}.json`;
const teamKey = id => `teams/${id}/team.json`;
const rid = n => { const a = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789', r = crypto.getRandomValues(new Uint8Array(n)); return Array.from(r, x => a[x % a.length]).join(''); };
const addUserTeam = (env, email, id) => mutate(env, userKey(email), u => { u = u || {teams: []}; if (u.teams.includes(id)) return undefined; u.teams.push(id); return u; });
const delUserTeam = (env, email, id) => mutate(env, userKey(email), u => { if (!u || !u.teams.includes(id)) return undefined; u.teams = u.teams.filter(x => x !== id); return u; });
const teamView = (t, me) => ({id: t.id, name: t.name, leader: t.leader, members: t.members, names: t.names || {}, used: t.used || 0, byMember: t.byMember || {},
  quota: TEAM_QUOTA_BYTES, created: t.created, updated: t.updated, invite: t.id + '.' + t.invite, isLeader: t.leader === me.email});

async function meInfo(env, me) {
  const u = (await getJSON(env, userKey(me.email)))?.v || {teams: []}, teams = [];
  for (const id of u.teams) { const t = (await getJSON(env, teamKey(id)))?.v; if (t && !t.deleted && t.members.includes(me.email)) teams.push({id, name: t.name, leader: t.leader}); }
  return {email: me.email, name: me.name, admin: isAdmin(env, me.email), teams};
}

/* ---------- 팀 ---------- */
async function createTeam(req, env, me) {
  const {name} = await req.json().catch(() => ({}));
  const nm = String(name || '').trim().slice(0, 40); if (!nm) fail('스터디 이름을 써 주세요.');
  if (TEAMS_PER_USER) {
    const u = (await getJSON(env, userKey(me.email)))?.v || {teams: []}; let mine = 0;
    for (const id of u.teams) if ((await getJSON(env, teamKey(id)))?.v?.leader === me.email) mine++;
    if (mine >= TEAMS_PER_USER) fail(`한 사람이 만들 수 있는 스터디는 ${TEAMS_PER_USER}개까지예요.`);
  }
  const id = rid(10), now = Date.now();
  const t = {id, name: nm, leader: me.email, members: [me.email], names: {[me.email]: me.name}, invite: rid(16), used: 0, byMember: {}, created: now, updated: now};
  await env.BUCKET.put(teamKey(id), JSON.stringify(t), {httpMetadata: {contentType: 'application/json'}});
  await addUserTeam(env, me.email, id);
  return json(teamView(t, me));
}
async function joinTeam(req, env, me) {
  const {invite} = await req.json().catch(() => ({}));
  const [id, code] = String(invite || '').split('.');
  if (!id || !code) fail('초대 링크가 이상해요. 다시 받아 주세요.');
  let bad = false;
  const t = await mutate(env, teamKey(id), t => {
    if (!t || t.deleted || t.invite !== code) { bad = true; return undefined; }
    if (t.members.includes(me.email)) return undefined;
    t.members.push(me.email); t.names = {...(t.names || {}), [me.email]: me.name}; t.updated = Date.now(); return t;
  });
  if (bad || !t) fail('초대 링크가 바뀌었거나 없어진 스터디예요. 팀장에게 새 링크를 받아 주세요.', 404);
  await addUserTeam(env, me.email, id);
  return json(teamView(t, me));
}
async function loadTeam(env, id, me) {
  const t = (await getJSON(env, teamKey(id)))?.v;
  if (!t || t.deleted) fail('없는 스터디예요.', 404);
  if (!t.members.includes(me.email)) fail('이 스터디의 팀원이 아니에요.', 403);
  return t;
}
/* ---------- 휴지통 ---------- */
const TRASH_DAYS = 30;
// 지우기 = 휴지통으로: 파일은 그대로 두고 표시만, 팀원들의 스터디 목록에서 빼고 초대 링크도 바꿈
async function trashTeam(env, t, me) {
  await mutate(env, teamKey(t.id), x => { if (!x || x.deleted) return undefined; x.deleted = {at: Date.now(), by: me.email}; x.invite = rid(16); return x; });
  for (const e of t.members) await delUserTeam(env, e, t.id);
}
async function purgeTrash(env) {
  for (const t of await allTeams(env)) if (t.deleted && Date.now() - t.deleted.at > TRASH_DAYS * 864e5) await deleteTeam(env, t);
}
// 관리자: 되살리기 (POST …/restore) · 바로 진짜로 지우기 (DELETE)
async function adminTrash(req, env, me, id, what) {
  if (!isAdmin(env, me.email)) fail('관리자만 할 수 있어요.', 403);
  if (!/^[\w]{6,20}$/.test(id)) fail('없는 스터디예요.', 404);
  const t = (await getJSON(env, teamKey(id)))?.v;
  if (!t || !t.deleted) fail('휴지통에 없는 스터디예요.', 404);
  if (what === 'restore' && req.method === 'POST') {
    const nt = await mutate(env, teamKey(id), x => { if (!x || !x.deleted) return undefined; delete x.deleted; x.updated = Date.now(); return x; });
    for (const e of nt.members) await addUserTeam(env, e, id);
    return json({ok: true});
  }
  if (!what && req.method === 'DELETE') { await deleteTeam(env, t); return json({ok: true}); }
  fail('없는 주소예요.', 404);
}
// 진짜로 지우기: 그 스터디의 모든 파일
async function deleteTeam(env, t) {
  let cursor;
  do {
    const l = await env.BUCKET.list({prefix: `teams/${t.id}/`, cursor, limit: 1000});
    if (l.objects.length) await env.BUCKET.delete(l.objects.map(o => o.key));
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  for (const e of t.members) await delUserTeam(env, e, t.id);
}

async function teamRoute(req, env, me, p, url) {
  const id = p[0], m = req.method, what = p[1] || '';
  if (!/^[\w]{6,20}$/.test(id)) fail('없는 스터디예요.', 404);
  // 팀 삭제는 관리자도 할 수 있음 (팀원이 아니어도)
  if (!what && m === 'DELETE') {
    const t = (await getJSON(env, teamKey(id)))?.v; if (!t) fail('없는 스터디예요.', 404);
    if (t.deleted) fail('이미 지운 스터디예요.', 404);
    if (t.leader !== me.email && !isAdmin(env, me.email)) fail('팀장만 스터디를 지울 수 있어요.', 403);
    await trashTeam(env, t, me); return json({ok: true});
  }
  const t = await loadTeam(env, id, me), leader = t.leader === me.email;
  if (!what && m === 'GET') return json(teamView(t, me));
  if (m === 'POST' && ['invite', 'kick', 'leader', 'rename', 'leave'].includes(what)) {
    const body = await req.json().catch(() => ({}));
    if (what === 'leave') {
      if (leader && t.members.length > 1) fail('팀장은 먼저 다른 팀원에게 팀장을 넘겨야 나갈 수 있어요.');
      if (leader) { await trashTeam(env, t, me); return json({ok: true, deleted: true}); }
      await mutate(env, teamKey(id), t => { t.members = t.members.filter(e => e !== me.email); t.updated = Date.now(); return t; });
      await delUserTeam(env, me.email, id); return json({ok: true});
    }
    if (!leader) fail('팀장만 할 수 있어요.', 403);
    const who = String(body.email || '').toLowerCase();
    const nt = await mutate(env, teamKey(id), t => {
      if (what === 'invite') t.invite = rid(16);
      if (what === 'rename') { const nm = String(body.name || '').trim().slice(0, 40); if (!nm) fail('스터디 이름을 써 주세요.'); t.name = nm; }
      if (what === 'kick') { if (who === t.leader) fail('팀장은 내보낼 수 없어요.'); t.members = t.members.filter(e => e !== who); }
      if (what === 'leader') { if (!t.members.includes(who)) fail('팀원에게만 넘길 수 있어요.'); t.leader = who; }
      t.updated = Date.now(); return t;
    });
    if (what === 'kick') await delUserTeam(env, who, id);
    return json(teamView(nt, me));
  }
  if (what === 'qna' && m === 'GET') return json((await getJSON(env, `teams/${id}/qna.json`))?.v || []);
  if (what === 'share') return share(req, env, me, t, p.slice(2));
  if (what === 'doc') return teamDoc(req, env, me, t, p[2]);
  if (what === 'f') return teamFile(req, env, me, t, p.slice(2).join('/'));
  if (what === 'mp') return teamMultipart(req, env, me, t, p.slice(2).join('/'), url);
  fail('없는 주소예요.', 404);
}

/* ---------- 문제나눔 (스터디원끼리 글·사진·댓글·답글, 밴드처럼) ----------
   teams/<id>/share.json = [{id, by, name, text, pics:[사진 id], at, edited?, comments:[{id, by, name, text, at, parent?}]}]
   사진 파일은 팀 파일(files/imy/simg:<id>)로 따로 올림. 앱에는 이메일(by)을 보내지 않고 mine·canDel만 붙임.
   댓글·답글이 달리면 관리자 휴대폰 알림 (이름·내용은 안 보냄) */
const SHARE_TEXT = 5000, SHARE_PICS = 20, SHARE_CMT = 2000;
const shareCat = v => v === 'intv' ? 'intv' : 'plan';   // 지도안·수업실연(plan) · 면접(intv), 예전 글은 plan
const shareKey = id => `teams/${id}/share.json`;
const sharePic = v => (Array.isArray(v) ? v : []).map(String).filter(x => /^[\w-]{4,40}$/.test(x)).slice(0, SHARE_PICS);
function shareView(env, me, L) {
  const adm = isAdmin(env, me.email);
  return (L || []).map(p => ({
    id: p.id, cat: shareCat(p.cat), name: p.name, text: p.text, pics: p.pics || [], at: p.at, edited: p.edited || 0,
    mine: p.by === me.email, canDel: p.by === me.email || adm,
    comments: (p.comments || []).map(c => ({id: c.id, name: c.name, text: c.text, at: c.at, edited: c.edited || 0, parent: c.parent || '', mine: c.by === me.email, canDel: c.by === me.email || adm}))
  }));
}
async function share(req, env, me, t, sub) {
  const m = req.method, key = shareKey(t.id), [pid, what, cid] = sub;
  const body = m === 'POST' || m === 'PUT' ? await req.json().catch(() => ({})) : {};
  const out = async () => json(shareView(env, me, (await getJSON(env, key))?.v));
  if (!pid && m === 'GET') return out();
  if (!pid && m === 'POST') {   // 새 글
    const text = String(body.text || '').trim().slice(0, SHARE_TEXT), pics = sharePic(body.pics);
    if (!text && !pics.length) fail('글을 쓰거나 사진을 넣어 주세요.');
    const id = /^[\w-]{4,40}$/.test(String(body.id || '')) ? String(body.id) : rid(12);
    await mutate(env, key, L => { L = L || []; if (L.some(x => x.id === id)) return undefined; return [{id, cat: shareCat(body.cat), by: me.email, name: me.name || '', text, pics, at: Date.now(), comments: []}, ...L]; });
    return out();
  }
  if (pid && !what && m === 'PUT') {   // 내 글 고치기 (글과 사진 목록)
    const text = String(body.text || '').trim().slice(0, SHARE_TEXT);
    await mutate(env, key, L => {
      const p = (L || []).find(x => x.id === pid); if (!p) fail('지워진 글이에요.', 404);
      if (p.by !== me.email) fail('내가 쓴 글만 고칠 수 있어요.', 403);
      const pics = body.pics ? sharePic(body.pics) : p.pics || [];
      if (!text && !pics.length) fail('글을 쓰거나 사진을 넣어 주세요.');
      p.text = text; p.pics = pics; if (body.cat) p.cat = shareCat(body.cat); p.edited = Date.now(); return L;
    });
    return out();
  }
  if (pid && !what && m === 'DELETE') {
    await mutate(env, key, L => {
      const p = (L || []).find(x => x.id === pid); if (!p) return undefined;
      if (p.by !== me.email && !isAdmin(env, me.email)) fail('내가 쓴 글만 지울 수 있어요.', 403);
      return L.filter(x => x !== p);
    });
    return out();
  }
  if (pid && what === 'c' && !cid && m === 'POST') {   // 댓글 · 답글 (답글의 답글은 같은 댓글 아래로)
    const text = String(body.text || '').trim().slice(0, SHARE_CMT); if (!text) fail('댓글을 써 주세요.');
    await mutate(env, key, L => {
      const p = (L || []).find(x => x.id === pid); if (!p) fail('지워진 글이에요.', 404);
      const C = p.comments = p.comments || [];
      let parent = String(body.parent || '');
      if (parent) { const pc = C.find(x => x.id === parent); if (!pc) fail('지워진 댓글이에요.', 404); parent = pc.parent || pc.id; }
      if (C.length >= 500) fail('댓글이 너무 많아요.');
      C.push({id: rid(10), by: me.email, name: me.name || '', text, at: Date.now(), ...(parent ? {parent} : {})}); return L;
    });
    // 관리자가 팀원으로 들어가 있는 스터디의 댓글만 알림 (다른 스터디 댓글은 알리지 않음)
    if (t.members.some(e => isAdmin(env, e))) notifyAdmin(env, me, '💬 문제나눔에 새 댓글이 달렸어요', '#share');
    return out();
  }
  if (pid && what === 'c' && cid && m === 'PUT') {   // 내 댓글 · 답글 고치기
    const text = String(body.text || '').trim().slice(0, SHARE_CMT); if (!text) fail('댓글을 써 주세요.');
    await mutate(env, key, L => {
      const p = (L || []).find(x => x.id === pid), c = p?.comments?.find(x => x.id === cid); if (!c) fail('지워진 댓글이에요.', 404);
      if (c.by !== me.email) fail('내가 쓴 댓글만 고칠 수 있어요.', 403);
      c.text = text; c.edited = Date.now(); return L;
    });
    return out();
  }
  if (pid && what === 'c' && cid && m === 'DELETE') {   // 댓글을 지우면 그 답글도
    await mutate(env, key, L => {
      const p = (L || []).find(x => x.id === pid), c = p?.comments?.find(x => x.id === cid); if (!c) return undefined;
      if (c.by !== me.email && !isAdmin(env, me.email)) fail('내가 쓴 댓글만 지울 수 있어요.', 403);
      p.comments = p.comments.filter(x => x.id !== cid && x.parent !== cid); return L;
    });
    return out();
  }
  fail('없는 주소예요.', 404);
}

/* ---------- 각자 기록: 같은 스터디원이어도 본인만 봄 ----------
   글 기록 이름에 주인 표시가 있으면(imy:ann@<나>:… · tbl:mine@<나>:…) 주인만 읽고 씀.
   단, 관리자의 형광펜 메모(imy:ann@ · tbl:mine@)는 같은 스터디원에게 보임 (고치는 것은 관리자만) */
const userTag = email => String(email || '').replace(/[^\w.-]/g, '_');
const PRIV_RE = /^[a-z]+:[A-Za-z]+@([\w.-]+):/;
const ADMIN_SHARE_RE = /^(imy:ann|tbl:mine)@/;
const privOwner = k => { const m = PRIV_RE.exec(k); return m ? m[1] : null; };
const adminTags = env => new Set((env.ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean).map(userTag));
const kvMine = (me, k) => { const o = privOwner(k); return o === null || o === userTag(me.email); };
const kvSee = (env, me, k) => kvMine(me, k) || (ADMIN_SHARE_RE.test(k) && adminTags(env).has(privOwner(k)));

/* ---------- 팀 기록 (data.json · textbook.json): 내가 읽은 뒤로 안 바뀌었을 때만 저장 ---------- */
async function teamDoc(req, env, me, t, name) {
  if (!DOC_NAMES.has(name)) fail('없는 기록이에요.', 404);
  const key = `teams/${t.id}/doc/${name}.json`;
  if (req.method === 'GET') {
    const o = await env.BUCKET.get(key);
    if (!o) return new Response('{}', {headers: {'Content-Type': 'application/json', 'X-Etag': ''}});
    const doc = await o.json().catch(() => ({}));
    if (doc.kv) for (const k of Object.keys(doc.kv)) if (!kvSee(env, me, k)) delete doc.kv[k];   // 남의 각자 기록은 빼고 보냄
    return new Response(JSON.stringify(doc), {headers: {'Content-Type': 'application/json', 'X-Etag': o.etag}});
  }
  if (req.method === 'PUT') {
    const want = req.headers.get('If-Match') || '', body = await req.arrayBuffer();
    if (body.byteLength > 20e6) fail('기록이 너무 커요.', 413);
    let doc; try { doc = JSON.parse(dec.decode(body)); } catch { fail('기록 모양이 이상해요.'); }
    const cur = await env.BUCKET.get(key);
    if (want ? !cur || cur.etag !== want : !!cur) return json({error: 'changed'}, 412);
    // 남의 각자 기록은 보낸 것을 무시하고 저장소에 있던 그대로 둠
    const old = cur ? await cur.json().catch(() => ({})) : {}, kv = {};
    for (const [k, v] of Object.entries(doc.kv || {})) if (kvMine(me, k)) kv[k] = v;
    for (const [k, v] of Object.entries(old.kv || {})) if (!kvMine(me, k)) kv[k] = v;
    doc.kv = kv;
    const r = await env.BUCKET.put(key, JSON.stringify(doc), {httpMetadata: {contentType: 'application/json'}, ...(cur ? {onlyIf: {etagMatches: cur.etag}} : {})});
    if (!r) return json({error: 'changed'}, 412);
    return json({etag: r.etag}, 200, {'X-Etag': r.etag});
  }
  fail('없는 주소예요.', 405);
}

/* ---------- 큰 파일 ---------- */
const fileKey = (t, k) => { if (!KEY_RE.test(k) || k.includes('..')) fail('파일 이름이 이상해요.'); return `teams/${t.id}/files/${k}`; };
// 용량 기록: 사람별로 더하고 빼기
async function account(env, t, addBy, addSize, subBy, subSize) {
  if (!addSize && !subSize) return;
  await mutate(env, teamKey(t.id), x => {
    if (!x) return undefined;
    const b = x.byMember = x.byMember || {};
    if (subBy && subSize) b[subBy] = Math.max(0, (b[subBy] || 0) - subSize);
    if (addBy && addSize) b[addBy] = (b[addBy] || 0) + addSize;
    for (const k of Object.keys(b)) if (!b[k]) delete b[k];
    x.used = Math.max(0, (x.used || 0) + (addSize || 0) - (subSize || 0)); return x;
  });
}
const QUOTA_MSG = () => `스터디 저장 공간(${TEAM_QUOTA_BYTES / 1024 ** 3}GB)이 가득 찼어요. 필요 없는 영상·파일을 지워 주세요.`;
const quotaCheck = (t, more, less = 0) => { if (TEAM_QUOTA_BYTES && (t.used || 0) - less + more > TEAM_QUOTA_BYTES) fail(QUOTA_MSG(), 413); };
// 다 올린 뒤 실제 크기로 한 번 더: 넘으면 방금 올린 파일을 지우고 거절 (덮어쓴 예전 파일은 이미 없어졌으므로 그만큼 사용량에서 뺌)
async function quotaAfter(env, t, key, size, old) {
  if (!TEAM_QUOTA_BYTES || (t.used || 0) - (old?.size || 0) + size <= TEAM_QUOTA_BYTES) return;
  await env.BUCKET.delete(key);
  if (old) await account(env, t, null, 0, old.customMetadata?.by, old.size);
  fail(QUOTA_MSG(), 413);
}
// 메모장(pad:…)은 올린 사람만 읽고 고침 (같은 스터디원이어도)
const isPad = k => /^(imy|tb)\/pad:/.test(k);
const padOther = (o, me) => !!o && !!o.customMetadata?.by && o.customMetadata.by !== me.email;
async function teamFile(req, env, me, t, k) {
  const key = fileKey(t, k), m = req.method;
  if (isPad(k) && padOther(await env.BUCKET.head(key), me)) {
    if (m === 'DELETE') return json({ok: true});   // 남의 메모장은 지우지 않음
    fail('다른 사람의 메모장은 볼 수 없어요.', 403);
  }
  if (m === 'GET') {
    const o = await env.BUCKET.get(key); if (!o) fail('파일이 없어요.', 404);
    return new Response(o.body, {headers: {'Content-Type': o.httpMetadata?.contentType || 'application/octet-stream', 'Content-Length': String(o.size), 'X-Size': String(o.size), 'X-Type': o.customMetadata?.type || ''}});
  }
  if (m === 'PUT') {
    if (!req.headers.get('Content-Length')) fail('파일 크기를 알 수 없어서 올리지 못했어요. 다시 올려 주세요.', 411);   // 저장소(R2)도 크기 모르는 파일은 안 받음
    const size = +req.headers.get('Content-Length') || 0;
    const old = await env.BUCKET.head(key), type = req.headers.get('Content-Type') || 'application/octet-stream';
    quotaCheck(t, size, old?.size || 0);
    const r = await env.BUCKET.put(key, req.body, {httpMetadata: {contentType: type}, customMetadata: {by: me.email, type}});
    await quotaAfter(env, t, key, r.size, old);
    await account(env, t, me.email, r.size, old?.customMetadata?.by, old?.size || 0);
    return json({size: r.size});
  }
  if (m === 'DELETE') {
    const old = await env.BUCKET.head(key); if (!old) return json({ok: true});
    await env.BUCKET.delete(key); await account(env, t, null, 0, old.customMetadata?.by, old.size);
    return json({ok: true});
  }
  fail('없는 주소예요.', 405);
}
// 100MB가 넘는 영상: 나눠서 올리기 (Worker는 한 번에 100MB까지만 받음)
async function teamMultipart(req, env, me, t, k, url) {
  const key = fileKey(t, k), a = url.searchParams.get('a'), up = url.searchParams.get('u');
  if (isPad(k) && padOther(await env.BUCKET.head(key), me)) fail('다른 사람의 메모장은 고칠 수 없어요.', 403);
  if (a === 'create') {
    const {type, size} = await req.json().catch(() => ({})); quotaCheck(t, +size || 0);
    const mp = await env.BUCKET.createMultipartUpload(key, {httpMetadata: {contentType: type || 'application/octet-stream'}, customMetadata: {by: me.email, type: type || ''}});
    return json({uploadId: mp.uploadId});
  }
  if (!up) fail('올리기 정보가 없어요.');
  const mp = env.BUCKET.resumeMultipartUpload(key, up);
  if (a === 'part') { const part = await mp.uploadPart(+url.searchParams.get('n'), req.body); return json(part); }
  if (a === 'done') {
    const {parts} = await req.json(), old = await env.BUCKET.head(key);
    const o = await mp.complete(parts);
    await quotaAfter(env, t, key, o.size, old);
    await account(env, t, me.email, o.size, old?.customMetadata?.by, old?.size || 0);
    return json({size: o.size});
  }
  if (a === 'abort') { await mp.abort(); return json({ok: true}); }
  fail('없는 주소예요.', 404);
}

/* ---------- 관리자에게 요청: 보낸 사람과 관리자만 봄 (admin/requests.json) ---------- */
const REQ_KEY = 'admin/requests.json', REQ_MAX = 30;
async function requests(req, env, me, sub) {
  const m = req.method, what = sub[0] || '', adm = isAdmin(env, me.email);
  const mineView = ({id, text, at, reply, repliedAt}) => ({id, text, at, reply: reply || '', repliedAt: repliedAt || 0});
  if (what === 'mine' && m === 'GET') return json(((await getJSON(env, REQ_KEY))?.v || []).filter(x => x.by === me.email).map(mineView));
  if (what === 'mine' && m === 'POST') {
    const {id, text} = await req.json().catch(() => ({})), t = String(text || '').trim().slice(0, 4000);
    if (!t) fail('요청 내용을 써 주세요.');
    const rqid = /^[\w-]{4,40}$/.test(String(id || '')) ? String(id) : rid(12);
    let added = false;
    await mutate(env, REQ_KEY, L => {
      L = L || [];
      if (L.some(x => x.id === rqid)) return undefined;
      added = true;
      if (L.filter(x => x.by === me.email && !x.reply).length >= REQ_MAX) fail(`답을 기다리는 요청이 ${REQ_MAX}개예요. 답이 온 뒤에 더 보내 주세요.`, 429);
      L.push({id: rqid, text: t, by: me.email, name: me.name || '', at: Date.now(), reply: '', repliedAt: 0}); return L;
    });
    if (added) notifyAdmin(env, me, '📮 새 요청이 왔어요', '#msg');
    return json({id: rqid});
  }
  if (what === 'mine' && m === 'DELETE' && sub[1]) {   // 내 요청 지우기
    await mutate(env, REQ_KEY, L => L && L.some(x => x.id === sub[1] && x.by === me.email) ? L.filter(x => !(x.id === sub[1] && x.by === me.email)) : undefined);
    return json({ok: true});
  }
  if (what === 'all') {
    if (!adm) fail('관리자만 볼 수 있어요.', 403);
    if (m === 'GET') return json((await getJSON(env, REQ_KEY))?.v || []);
    if (m === 'DELETE' && sub[1]) { await mutate(env, REQ_KEY, L => L && L.some(x => x.id === sub[1]) ? L.filter(x => x.id !== sub[1]) : undefined); return json({ok: true}); }
  }
  if (what === 'reply' && m === 'POST') {
    if (!adm) fail('관리자만 답할 수 있어요.', 403);
    const {id, reply} = await req.json().catch(() => ({})), r = String(reply || '').trim().slice(0, 8000);
    if (!r) fail('답을 써 주세요.');
    let found = false;
    await mutate(env, REQ_KEY, L => { const x = (L || []).find(y => y.id === id); if (!x) return undefined; found = true; x.reply = r; x.repliedAt = Date.now(); x.repliedBy = me.email; return L; });
    if (!found) fail('지워졌거나 없는 요청이에요.', 404);
    return json({ok: true});
  }
  fail('없는 주소예요.', 404);
}

/* ---------- 관리자 → 팀장 메시지 (admin/messages.json): 받는 팀장과 관리자만 봄 ---------- */
const MSG_KEY = 'admin/messages.json', MSG_MAX = 300;
async function allTeams(env) {
  const out = []; let cursor;
  do {
    const l = await env.BUCKET.list({prefix: 'teams/', delimiter: '/', cursor});
    for (const pre of l.delimitedPrefixes) { const t = (await getJSON(env, pre + 'team.json'))?.v; if (t) out.push(t); }   // 휴지통 것도 포함
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  return out;
}
async function messages(req, env, me, sub) {
  const m = req.method, what = sub[0] || '';
  if (what === 'mine' && m === 'GET')
    return json(((await getJSON(env, MSG_KEY))?.v || []).filter(x => x.to.some(r => r.email === me.email)).map(({id, text, at}) => ({id, text, at})));
  if (!isAdmin(env, me.email)) fail('관리자만 할 수 있어요.', 403);
  if (what === 'all' && m === 'GET') return json((await getJSON(env, MSG_KEY))?.v || []);
  if (what === 'all' && m === 'DELETE' && sub[1]) { await mutate(env, MSG_KEY, L => L && L.some(x => x.id === sub[1]) ? L.filter(x => x.id !== sub[1]) : undefined); return json({ok: true}); }
  if (what === 'send' && m === 'POST') {
    const {teams, text} = await req.json().catch(() => ({})), t = String(text || '').trim().slice(0, 4000);
    if (!t) fail('메시지를 써 주세요.');
    const all = (await allTeams(env)).filter(x => !x.deleted), pick = teams === 'all' ? all : all.filter(x => (Array.isArray(teams) ? teams : []).includes(x.id));
    if (!pick.length) fail('받을 스터디를 골라 주세요.');
    const to = [];
    for (const x of pick) if (!to.some(r => r.email === x.leader)) to.push({email: x.leader, name: (x.names || {})[x.leader] || '', team: x.name});
    const msg = {id: rid(12), text: t, at: Date.now(), to};
    await mutate(env, MSG_KEY, L => [...(L || []), msg].slice(-MSG_MAX));
    return json(msg);
  }
  fail('없는 주소예요.', 404);
}

/* ---------- 공통 Q&A ---------- */
// 관리자에게 묻기: 질문함(public/qna-inbox.json)에 쌓이고, 관리자가 답하면 공통 Q&A로 옮겨 모두에게 (익명으로) 보임
const INBOX = 'public/qna-inbox.json', ASK_MAX = 20;
async function qna(req, env, me, sub = []) {
  const m = req.method, what = sub[0] || '';
  if (what === 'ask' && m === 'POST') {
    const {id, q, team} = await req.json().catch(() => ({})), text = String(q || '').trim().slice(0, 2000);
    if (!text) fail('질문을 써 주세요.');
    const qid = /^[\w-]{4,40}$/.test(String(id || '')) ? String(id) : rid(12);
    let tm = null;   // 답을 우리 스터디원에게만 보일 질문
    if (team) { const t = await loadTeam(env, String(team), me); tm = {id: t.id, name: t.name}; }
    let added = false;
    await mutate(env, INBOX, L => {
      L = L || [];
      if (L.some(x => x.id === qid)) return undefined;
      added = true;
      if (L.filter(x => x.by === me.email).length >= ASK_MAX) fail(`답변을 기다리는 질문이 ${ASK_MAX}개예요. 답이 달린 뒤에 더 물어봐 주세요.`, 429);
      L.push({id: qid, q: text, by: me.email, name: me.name || '', at: Date.now(), ...(tm ? {team: tm.id, teamName: tm.name} : {})}); return L;
    });
    if (added) notifyAdmin(env, me, tm ? '💬 새 질문이 왔어요 (스터디에만 공개)' : '💬 새 질문이 왔어요 (모두에게 공개)', '#qna');
    return json({id: qid});
  }
  if (what === 'mine' && m === 'GET') {
    const L = (await getJSON(env, INBOX))?.v || [];
    return json(L.filter(x => x.by === me.email).map(({id, q, at, team, teamName}) => ({id, q, at, team: team || '', teamName: teamName || ''})));
  }
  if (what === 'mine' && m === 'DELETE' && sub[1]) {   // 내 질문 거두기 (답이 달리기 전)
    await mutate(env, INBOX, L => { if (!L || !L.some(x => x.id === sub[1] && x.by === me.email)) return undefined; return L.filter(x => !(x.id === sub[1] && x.by === me.email)); });
    return json({ok: true});
  }
  if (what === 'inbox') {
    if (!isAdmin(env, me.email)) fail('관리자만 볼 수 있어요.', 403);
    if (m === 'GET') return json((await getJSON(env, INBOX))?.v || []);
    if (m === 'DELETE' && sub[1]) { await mutate(env, INBOX, L => L && L.some(x => x.id === sub[1]) ? L.filter(x => x.id !== sub[1]) : undefined); return json({ok: true}); }
  }
  if (what === 'answer' && m === 'POST') {
    if (!isAdmin(env, me.email)) fail('관리자만 답할 수 있어요.', 403);
    const {id, q, a} = await req.json().catch(() => ({})), ans = String(a || '').trim();
    if (!ans) fail('답변을 써 주세요.');
    let item = null;
    await mutate(env, INBOX, L => { item = (L || []).find(x => x.id === id) || null; return item ? L.filter(x => x.id !== id) : undefined; });
    if (!item) fail('이미 답했거나 지워진 질문이에요.', 404);
    const qa = {id: item.id, q: String(q || item.q).trim().slice(0, 2000), a: ans.slice(0, 20000), asked: true, at: Date.now()};
    // 스터디에만 답하는 질문은 그 스터디의 qna.json으로 (스터디가 없어졌으면 그냥 버림)
    if (item.team && !(await env.BUCKET.head(teamKey(item.team)))) return json(qa);
    await mutate(env, item.team ? `teams/${item.team}/qna.json` : 'public/qna.json', L => { L = L || []; return L.some(x => x.id === qa.id) ? undefined : [...L, qa]; });
    return json(qa);
  }
  if (what) fail('없는 주소예요.', 404);
  if (req.method === 'GET') { const o = await getJSON(env, 'public/qna.json'); return json(o?.v || []); }
  if (req.method === 'PUT') {
    if (!isAdmin(env, me.email)) fail('공통 Q&A는 관리자만 고칠 수 있어요.', 403);
    const list = await req.json(); if (!Array.isArray(list)) fail('Q&A 목록이 이상해요.');
    await env.BUCKET.put('public/qna.json', JSON.stringify(list), {httpMetadata: {contentType: 'application/json'}});
    return json({ok: true});
  }
  fail('없는 주소예요.', 405);
}

/* ---------- 관리자: 자료실 PDF + 관리자 형광펜 메모를 다른 스터디로 보내기 (복사) ----------
   POST /admin/send-doc {from, doc, to:[스터디 id]} → 받는 스터디의 files/imy/file:<같은 id>로 PDF 복사,
   그 스터디 data.json의 자료 목록(imy:docs, 맨 바깥)과 관리자 메모(imy:ann@<관리자>:<id>)를 넣음. 다시 보내면 덮어씀(고친 메모 반영) */
async function sendDoc(req, env, me) {
  if (!isAdmin(env, me.email)) fail('관리자만 보낼 수 있어요.', 403);
  const {from, doc, to} = await req.json().catch(() => ({}));
  const src = await loadTeam(env, String(from || ''), me), id = String(doc || '');
  if (!/^[\w-]{4,40}$/.test(id)) fail('자료가 이상해요.');
  const sdoc = (await getJSON(env, `teams/${src.id}/doc/data.json`))?.v || {}, skv = sdoc.kv || {};
  let d; try { d = (JSON.parse(skv['imy:docs'] || '[]') || []).find(x => String(x.id) === id); } catch {}
  if (!d) fail('그 자료를 찾지 못했어요. 잠시 뒤(저장이 끝난 뒤) 다시 해 주세요.', 404);
  const fk = 'file:' + id, annK = `imy:ann@${userTag(me.email)}:${id}`, meta = (sdoc.blobs || {})[fk];
  const obj = await env.BUCKET.get(`teams/${src.id}/files/imy/${fk}`); if (!obj) fail('PDF 파일이 저장소에 아직 없어요. 잠시 뒤 다시 해 주세요.', 404);
  const buf = await obj.arrayBuffer(), type = obj.httpMetadata?.contentType || 'application/pdf';
  const done = [], bad = [];
  for (const tid of (Array.isArray(to) ? to : []).map(String).filter(x => /^\w{6,20}$/.test(x) && x !== src.id).slice(0, 50)) {
    try {
      const t = (await getJSON(env, teamKey(tid)))?.v; if (!t || t.deleted) throw 0;
      const key = `teams/${tid}/files/imy/${fk}`, old = await env.BUCKET.head(key);
      quotaCheck(t, buf.byteLength, old?.size || 0);
      const r = await env.BUCKET.put(key, buf, {httpMetadata: {contentType: type}, customMetadata: {by: me.email, type}});
      await account(env, t, me.email, r.size, old?.customMetadata?.by, old?.size || 0);
      await mutate(env, `teams/${tid}/doc/data.json`, x => {
        x = x || {format: 'imyong-r2', version: 1}; const kv = x.kv = x.kv || {}, blobs = x.blobs = x.blobs || {};
        let L = []; try { L = JSON.parse(kv['imy:docs'] || '[]') || []; } catch {}
        const prev = L.find(y => String(y.id) === id);
        kv['imy:docs'] = JSON.stringify([{...d, folder: prev ? prev.folder ?? null : null, sent: Date.now()}, ...L.filter(y => String(y.id) !== id)]);
        if (skv[annK]) kv[annK] = skv[annK];
        blobs[fk] = meta || {kind: 'b', type, size: r.size, at: Date.now()};
        x.at = Date.now(); return x;
      });
      done.push(t.name || tid);
    } catch (e) { bad.push(tid); if (e instanceof Response && e.status === 413) bad.push('(저장 공간 가득)'); }
  }
  return json({done, bad});
}

/* ---------- 관리자: 모든 팀 ---------- */
async function adminTeams(env, me) {
  if (!isAdmin(env, me.email)) fail('관리자만 볼 수 있어요.', 403);
  await purgeTrash(env);   // 30일 지난 휴지통은 여기서도 정리
  const out = []; let cursor, total = 0;
  do {
    const l = await env.BUCKET.list({prefix: 'teams/', delimiter: '/', cursor});
    for (const pre of l.delimitedPrefixes) {
      const t = (await getJSON(env, pre + 'team.json'))?.v; if (!t) continue;
      out.push({id: t.id, name: t.name, leader: t.leader, members: t.members.length,
        people: t.members.map(e => ({email: e, name: (t.names || {})[e] || '', used: (t.byMember || {})[e] || 0, leader: e === t.leader})), used: t.used || 0, created: t.created, updated: t.updated,
        deleted: t.deleted ? {...t.deleted, until: t.deleted.at + TRASH_DAYS * 864e5} : null});
      total += t.used || 0;
    }
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  return json({teams: out, total});
}
