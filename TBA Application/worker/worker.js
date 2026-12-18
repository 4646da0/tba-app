const ROBLOX_AUTH = "https://apis.roblox.com/oauth/v1/authorize";
const ROBLOX_TOKEN = "https://apis.roblox.com/oauth/v1/token";
const ROBLOX_ME = "https://apis.roblox.com/oauth/v1/userinfo";
const STEP_SECONDS = 600;
const SESSION_SECONDS = 7 * 24 * 3600;
const TOP_USER_ID = "4749868254";

const TIER_LABELS_DEFAULT = ["Low Rank", "Middle Rank", "High Rank", "High Command"];
const TIER_LABELS_MIS = ["Low Access", "Middle Access", "High Access", "CLASSIFIED Access"];
const tierLabelsFor = (special) => (special === "mis" ? TIER_LABELS_MIS : TIER_LABELS_DEFAULT);
const regTypesFor = (special) => (special === "mis" ? ["documents", "cases", "announcements"] : ["documents", "announcements", "events"]);

const DEFAULT_CONFIG = {
  mainGroup: 566379169,
  perms: {
    hq: { min: 27, max: 30 },
    defence: { min: 31, max: 32 },
    developer: { min: 35, max: 36 },
    ownership: { min: 37, max: 38 },
  },
  regiments: {
    "34690756": { name: "1st Ground Forces Division", postRank: 225, viewRank: 1 },
    "32986921": { name: "Grenadier Guards", postRank: 20, viewRank: 3 },
    "33524876": { name: "16 Air Assault Brigade", postRank: 240, viewRank: 10 },
    "208895209": { name: "Army Air Corps", postRank: 244, viewRank: 1 },
    "33518829": { name: "Parachute Regiment", postRank: 226, viewRank: 1 },
    "33532268": { name: "Royal Military Police", postRank: 229, viewRank: 1 },
    "33419327": { name: "United Kingdom Special Forces", postRank: 244, viewRank: 136 },
    "16357276": { name: "Education and Training Services", postRank: 170, viewRank: 2 },
    "33464201": { name: "Foreign Affairs", postRank: 10, viewRank: 2 },
    "199317696": { name: "Military Intelligence Services", postRank: 255, viewRank: 1, special: "mis" },
  },
};

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const now = () => Math.floor(Date.now() / 1000);
const int = (v, d = 0) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function sign(env, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_SECRET), enc.encode(body));
  return body + "." + b64url(sig);
}

async function verify(env, token) {
  try {
    if (!token || !token.includes(".")) return null;
    const [body, sig] = token.split(".");
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env.SESSION_SECRET), fromB64url(sig), enc.encode(body));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (!payload.exp || payload.exp < now()) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function backToSite(env, hash) {
  return Response.redirect(env.SITE_URL + "#" + hash, 302);
}

function fail(env, message) {
  return backToSite(env, "autherr=" + encodeURIComponent(message));
}

async function fb(env, method, path, body) {
  const res = await fetch(env.FIREBASE_URL + "/" + path + ".json?auth=" + encodeURIComponent(env.FIREBASE_SECRET), {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new HttpError(502, "Database error " + res.status);
  return res.json();
}

async function getConfig(env) {
  const saved = (await fb(env, "GET", "config")) || {};
  const cfg = structuredClone(DEFAULT_CONFIG);
  if (saved.perms) for (const k of Object.keys(cfg.perms)) if (saved.perms[k]) cfg.perms[k] = { min: int(saved.perms[k].min), max: int(saved.perms[k].max) };
  if (saved.regiments) {
    for (const [gid, r] of Object.entries(saved.regiments)) {
      if (!r) continue;
      cfg.regiments[gid] = {
        name: String(r.name || cfg.regiments[gid]?.name || gid),
        postRank: int(r.postRank, 255),
        viewRank: int(r.viewRank, 1),
        special: cfg.regiments[gid]?.special || "",
      };
    }
  }
  return cfg;
}

async function getRanks(userId) {
  const res = await fetch("https://groups.roblox.com/v2/users/" + userId + "/groups/roles", {
    headers: { Accept: "application/json", "User-Agent": "TBA-Portal/1.0" },
  });
  if (!res.ok) throw new HttpError(502, "Could not read Roblox groups (" + res.status + ")");
  const data = await res.json();
  const ranks = {};
  for (const g of data.data || []) ranks[String(g.group.id)] = { rank: g.role.rank, role: g.role.name };
  return ranks;
}

async function getIcons(ids) {
  try {
    const res = await fetch("https://thumbnails.roblox.com/v1/groups/icons?groupIds=" + ids.join(",") + "&size=150x150&format=Png&isCircular=false", {
      headers: { Accept: "application/json", "User-Agent": "TBA-Portal/1.0" },
    });
    if (!res.ok) return {};
    const data = await res.json();
    const out = {};
    for (const t of data.data || []) if (t.state === "Completed" && t.imageUrl) out[String(t.targetId)] = t.imageUrl;
    return out;
  } catch (e) {
    return {};
  }
}

function inRange(rank, r) {
  return rank >= r.min && rank <= r.max;
}

function access(cfg, ranks, userId, roles) {
  roles = roles || {};
  const mainRank = ranks[String(cfg.mainGroup)]?.rank || 0;
  const top = String(userId) === TOP_USER_ID;
  const perms = {
    top,
    ownership: top || inRange(mainRank, cfg.perms.ownership),
    developer: top || inRange(mainRank, cfg.perms.developer),
    defence: top || inRange(mainRank, cfg.perms.defence),
    hq: top || inRange(mainRank, cfg.perms.hq),
  };
  const isAdmin = perms.ownership || perms.developer || perms.defence || perms.hq;
  const regiments = {};
  for (const [gid, r] of Object.entries(cfg.regiments)) {
    const mine = ranks[gid];
    const rank = mine?.rank || 0;
    const special = r.special || "";
    let via = "";
    if (perms.ownership) via = "Ownership";
    else if (perms.developer) via = "Developer";
    else if (perms.defence) via = "Defence Council";
    else if (perms.hq) via = "Headquarters";
    const member = rank > 0;
    const canView = !!via || (member && rank >= r.viewRank);
    const rr = roles[gid] || {};
    const director = isAdmin || !!rr.director;
    const tier = isAdmin || rr.director ? 4 : Math.min(Math.max(int(rr.tier, 0), 0), 4);
    const instructor = special === "mis" ? false : director || !!rr.instructor;
    regiments[gid] = {
      id: gid,
      name: r.name,
      rank,
      role: mine?.role || "",
      member,
      viewRank: r.viewRank,
      special,
      tierLabels: tierLabelsFor(special),
      via,
      seeAll: !!via,
      canView,
      myTier: tier,
      director: !!rr.director,
      isDirector: director,
      instructor,
      canManageRoles: director,
      canPostDoc: director || tier >= 4,
      canPostEvent: special === "mis" ? false : director || instructor,
      canCreateCase: special === "mis" ? director : false,
      listed: member || !!via,
    };
  }
  return { mainRank, perms, regiments };
}

async function whoami(env, req) {
  const auth = req.headers.get("Authorization") || "";
  const session = await verify(env, auth.replace(/^Bearer\s+/i, ""));
  if (!session || !session.roblox) throw new HttpError(401, "Please sign in again.");
  const [cfg, ranks, record, allRoles] = await Promise.all([getConfig(env), getRanks(session.roblox.id), fb(env, "GET", "users/" + session.roblox.id), fb(env, "GET", "regimentRoles")]);
  const isTop = String(session.roblox.id) === TOP_USER_ID;
  if (record && record.blocked && !isTop) throw new HttpError(403, "Your access has been blocked by an administrator.");
  if (!isTop && record && record.revokedAt && (session.iat || 0) * 1000 < record.revokedAt) throw new HttpError(401, "You were signed out by an administrator.");
  const myRoles = {};
  for (const [gid, members] of Object.entries(allRoles || {})) if (members && members[session.roblox.id]) myRoles[gid] = members[session.roblox.id];
  const acc = access(cfg, ranks, session.roblox.id, myRoles);
  acc.perms.admin = acc.perms.ownership || acc.perms.developer || acc.perms.defence || acc.perms.hq;
  acc.perms.manageMembers = acc.perms.ownership || acc.perms.developer || acc.perms.defence;
  return { user: session.roblox, cfg, ranks, ...acc };
}

function canSeePost(reg, post, userId) {
  if (!reg.canView) return false;
  if (post.authorId === userId) return true;
  const t = post.type;
  if (t === "documents" || t === "cases") return reg.myTier >= int(post.tier, 1);
  return true;
}

function cleanText(v, max) {
  return String(v ?? "").replace(/\r\n/g, "\n").slice(0, max).trim();
}

const FILE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf"];
const MAX_FILE_B64 = 3000000;
const MAX_FILES = 4;

const PERM_LEVEL = (p) => (p.top ? 5 : p.ownership ? 4 : p.developer ? 3 : p.defence ? 2 : p.hq ? 1 : 0);
const STATUSES = ["pending", "accepted", "denied"];

async function groupRoles(gid) {
  const res = await fetch("https://groups.roblox.com/v1/groups/" + gid + "/roles", { headers: { "User-Agent": "TBA-Portal/1.0" } });
  if (!res.ok) throw new HttpError(502, "Could not read roles.");
  const data = await res.json();
  return (data.roles || []).filter((r) => r.rank > 0).map((r) => ({ id: String(r.id), name: r.name, rank: r.rank }));
}

const lowestPermRank = (cfg) => Math.min(...Object.values(cfg.perms).map((p) => p.min));

async function resolveUsername(username) {
  const name = String(username || "").trim();
  if (!name) throw new HttpError(400, "Please enter a username.");
  const res = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "TBA-Portal/1.0" },
    body: JSON.stringify({ usernames: [name], excludeBannedUsers: false }),
  });
  if (!res.ok) throw new HttpError(502, "Could not look up that username.");
  const u = ((await res.json()).data || [])[0];
  if (!u) throw new HttpError(404, 'No Roblox user found called "' + name + '".');
  return { id: String(u.id), username: u.name };
}

async function autoRank(env, cfg, userId, rank, prevRoleId) {
  if (!env.ROBLOX_API_KEY) return { ranked: false, warning: "AutoRank is not set up yet (ROBLOX_API_KEY is missing), so the Roblox rank was not changed." };
  const gid = cfg.mainGroup;
  const roles = await groupRoles(gid);
  const role = roles.find((r) => r.rank === rank);
  if (!prevRoleId) prevRoleId = roles.find((r) => r.rank === 1)?.id || "";
  if (!role) throw new HttpError(400, "That paygrade role no longer exists in the group.");
  const base = "https://apis.roblox.com/cloud/v2/";
  const headers = { "x-api-key": env.ROBLOX_API_KEY, "Content-Type": "application/json" };
  const filter = encodeURIComponent("user == 'users/" + userId + "'");
  const mRes = await fetch(base + "groups/" + gid + "/memberships?maxPageSize=1&filter=" + filter, { headers });
  if (!mRes.ok) throw new HttpError(502, "AutoRank could not read the group (" + mRes.status + "). Check the API key.");
  const membership = ((await mRes.json()).groupMemberships || [])[0];
  if (!membership) throw new HttpError(400, "This member is not in The British Army group, so they cannot be ranked.");
  const aRes = await fetch(base + membership.path + ":assignRole", { method: "POST", headers, body: JSON.stringify({ role: "groups/" + gid + "/roles/" + role.id }) });
  if (!aRes.ok) throw new HttpError(502, "AutoRank could not give the role (" + aRes.status + "): " + (await aRes.text()).slice(0, 200));
  let removed = false;
  if (prevRoleId && prevRoleId !== role.id) {
    const uRes = await fetch(base + membership.path + ":unassignRole", { method: "POST", headers, body: JSON.stringify({ role: "groups/" + gid + "/roles/" + prevRoleId }) }).catch(() => null);
    removed = !!(uRes && uRes.ok);
  }
  return { ranked: true, roleId: role.id, roleName: role.name, removedPrevious: removed };
}

async function readJson(req) {
  try {
    return await req.json();
  } catch (e) {
    throw new HttpError(400, "Bad request.");
  }
}

async function api(env, req, url) {
  const parts = url.pathname.split("/").filter(Boolean).slice(1);
  const me = await whoami(env, req);

  if (parts[0] === "me" && req.method === "GET") {
    await fb(env, "PATCH", "users/" + me.user.id, {
      robloxName: me.user.username || "",
      displayName: me.user.name || me.user.username || "",
      avatar: me.user.avatar || "",
      lastSeen: { ".sv": "timestamp" },
    }).catch(() => {});
    const listed = Object.values(me.regiments).filter((r) => r.listed);
    const icons = listed.length ? await getIcons(listed.map((r) => r.id)) : {};
    return {
      user: me.user,
      mainRank: me.mainRank,
      perms: me.perms,
      regiments: listed.map((r) => ({ ...r, icon: icons[r.id] || "" })),
    };
  }

  if (parts[0] === "regiment" && parts[1]) {
    const gid = parts[1];
    const reg = me.regiments[gid];
    if (!reg) throw new HttpError(404, "Unknown regiment.");
    const types = regTypesFor(reg.special);

    if (parts[2] === "roles" && req.method === "GET") {
      return { roles: await groupRoles(gid) };
    }

    if (parts[2] === "posts") {
      if (req.method === "GET") {
        if (!reg.canView) throw new HttpError(403, "You do not have access to this regiment.");
        const all = (await fb(env, "GET", "regimentPosts/" + gid)) || {};
        const posts = Object.entries(all)
          .map(([id, p]) => ({ id, ...p }))
          .filter((p) => canSeePost(reg, p, me.user.id))
          .map((p) => ({ ...p, canDelete: p.authorId === me.user.id || me.perms.ownership || me.perms.developer, canComplete: p.type === "cases" && reg.canCreateCase }))
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        return { regiment: reg, posts };
      }

      if (parts[3] && parts[4] === "complete" && req.method === "POST") {
        if (!reg.canCreateCase) throw new HttpError(403, "Only a Director or Admin can update cases.");
        const id = parts[3].replace(/[^A-Za-z0-9_-]/g, "");
        const post = await fb(env, "GET", "regimentPosts/" + gid + "/" + id);
        if (!post || post.type !== "cases") throw new HttpError(404, "Case not found.");
        const b = await readJson(req);
        const done = b.action !== "reopen";
        await fb(env, "PATCH", "regimentPosts/" + gid + "/" + id, done ? { status: "complete", completedBy: me.user.username, completedAt: Date.now() } : { status: "open", completedBy: null, completedAt: null });
        return { ok: true };
      }

      if (req.method === "POST" && !parts[3]) {
        const b = await readJson(req);
        const type = String(b.type || "");
        if (!types.includes(type)) throw new HttpError(400, "Unknown post type.");
        const allowed = type === "cases" ? reg.canCreateCase : type === "events" ? reg.canPostEvent : reg.canPostDoc;
        if (!allowed) throw new HttpError(403, "You cannot post this here.");
        const title = cleanText(b.title, 120);
        const body = cleanText(b.body, 10000);
        if (!title) throw new HttpError(400, "Please add a title.");
        const post = { type, title, body, authorId: me.user.id, authorName: me.user.username, createdAt: Date.now() };
        if (type === "documents" || type === "cases") post.tier = Math.min(Math.max(int(b.tier, 1), 1), 4);
        if (type === "events") {
          const t = Date.parse(b.eventAt);
          if (!Number.isFinite(t)) throw new HttpError(400, "Please set the event date and time.");
          post.eventAt = t;
        }
        if (type === "cases") {
          const t = Date.parse(b.caseAt);
          if (!Number.isFinite(t)) throw new HttpError(400, "Please set the case date and time.");
          post.caseAt = t;
          post.status = "open";
        }
        const fileIds = Array.isArray(b.files) ? [...new Set(b.files.map((f) => String(f).replace(/[^a-f0-9]/g, "")))].filter(Boolean) : [];
        if (fileIds.length > MAX_FILES) throw new HttpError(400, "Too many files.");
        const files = [];
        for (const fid of fileIds) {
          const m = await fb(env, "GET", "fileMeta/" + fid);
          if (!m || m.userId !== me.user.id) throw new HttpError(400, "One of the files could not be found. Please attach it again.");
          files.push({ id: fid, name: m.name, type: m.type, size: m.size });
        }
        if (files.length) post.files = files;
        const res = await fb(env, "POST", "regimentPosts/" + gid, post);
        return { ok: true, id: res.name };
      }

      if (req.method === "DELETE" && parts[3]) {
        const id = parts[3].replace(/[^A-Za-z0-9_-]/g, "");
        const post = await fb(env, "GET", "regimentPosts/" + gid + "/" + id);
        if (!post) throw new HttpError(404, "Post not found.");
        if (!(post.authorId === me.user.id || me.perms.ownership || me.perms.developer)) throw new HttpError(403, "You cannot delete this post.");
        await fb(env, "DELETE", "regimentPosts/" + gid + "/" + id);
        return { ok: true };
      }
    }

    if (parts[2] === "members") {
      if (!reg.canManageRoles) throw new HttpError(403, "Only this regiment's Director or an Admin can manage roles.");

      if (req.method === "GET") {
        const all = (await fb(env, "GET", "regimentRoles/" + gid)) || {};
        const members = Object.entries(all)
          .filter(([, v]) => v && (v.tier || v.instructor || v.director))
          .map(([uid, v]) => ({ userId: uid, username: v.username || "", tier: int(v.tier, 0), instructor: !!v.instructor, director: !!v.director }))
          .sort((a, b) => (b.director - a.director) || (b.tier - a.tier) || a.username.localeCompare(b.username));
        return { members, special: reg.special, tierLabels: reg.tierLabels, instructorEnabled: reg.special !== "mis", isAdmin: me.perms.admin };
      }

      if (req.method === "POST" && !parts[3]) {
        const b = await readJson(req);
        const target = b.userId ? { id: String(b.userId).replace(/\D/g, ""), username: cleanText(b.username, 40) } : await resolveUsername(b.username);
        if (!target.id) throw new HttpError(400, "Bad member.");
        const tRank = (await getRanks(target.id))[gid]?.rank || 0;
        if (!(tRank > 0 && tRank >= me.cfg.regiments[gid].viewRank)) throw new HttpError(400, "That person is not in this regiment (or their rank is too low to view it).");
        const existing = (await fb(env, "GET", "regimentRoles/" + gid + "/" + target.id)) || {};
        if (existing.director && !me.perms.admin) throw new HttpError(403, "You cannot change another Director. Ask an Admin.");
        const rec = {
          tier: Math.min(Math.max(int(b.tier, 0), 0), 4),
          instructor: reg.special === "mis" ? false : !!b.instructor,
          username: target.username || existing.username || "",
          by: me.user.username,
          at: Date.now(),
        };
        if (existing.director) rec.director = true;
        await fb(env, "PUT", "regimentRoles/" + gid + "/" + target.id, rec);
        return { ok: true, userId: target.id, username: rec.username };
      }

      if (req.method === "DELETE" && parts[3]) {
        const uid = parts[3].replace(/\D/g, "");
        const existing = (await fb(env, "GET", "regimentRoles/" + gid + "/" + uid)) || {};
        if (existing.director && !me.perms.admin) throw new HttpError(403, "You cannot remove a Director. Ask an Admin.");
        if (existing.director) await fb(env, "PUT", "regimentRoles/" + gid + "/" + uid, { director: true, username: existing.username || "", tier: 0, instructor: false });
        else await fb(env, "DELETE", "regimentRoles/" + gid + "/" + uid);
        return { ok: true };
      }
    }
  }

  if (parts[0] === "paygrades" && req.method === "GET") {
    const top = lowestPermRank(me.cfg);
    return { roles: (await groupRoles(me.cfg.mainGroup)).filter((r) => r.rank < top) };
  }

  if (parts[0] === "files") {
    if (req.method === "POST" && !parts[1]) {
      const type = url.searchParams.get("type") || "";
      const name = cleanText(url.searchParams.get("name"), 120) || "file";
      if (!FILE_TYPES.includes(type)) throw new HttpError(400, "Only images (PNG, JPG, WEBP, GIF) and PDF files can be uploaded.");
      const len = int(req.headers.get("Content-Length"), 0);
      if (len > MAX_FILE_B64 + 2) throw new HttpError(413, "That file is too big. Please keep each file under 2 MB.");
      const text = await req.text();
      if (text.length < 3 || text.length > MAX_FILE_B64 + 2 || text[0] !== '"' || text[text.length - 1] !== '"') throw new HttpError(400, "Bad file upload.");
      const id = crypto.randomUUID().replace(/-/g, "");
      const put = await fetch(env.FIREBASE_URL + "/fileData/" + id + ".json?auth=" + encodeURIComponent(env.FIREBASE_SECRET), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: text,
      });
      if (!put.ok) throw new HttpError(400, "The file could not be saved.");
      const meta = { name, type, size: Math.floor(((text.length - 2) * 3) / 4), userId: me.user.id, createdAt: Date.now() };
      await fb(env, "PUT", "fileMeta/" + id, meta);
      return { id, name, type, size: meta.size };
    }
    if (req.method === "GET" && parts[1]) {
      const id = parts[1].replace(/[^a-f0-9]/g, "");
      const meta = await fb(env, "GET", "fileMeta/" + id);
      if (!meta) throw new HttpError(404, "File not found.");
      if (meta.userId !== me.user.id && !me.perms.admin) throw new HttpError(403, "You cannot open this file.");
      const res = await fetch(env.FIREBASE_URL + "/fileData/" + id + ".json?auth=" + encodeURIComponent(env.FIREBASE_SECRET));
      if (!res.ok) throw new HttpError(502, "Could not load the file.");
      return new Response(res.body, { headers: { "Content-Type": "application/json", "X-File-Type": meta.type, "X-File-Name": encodeURIComponent(meta.name) } });
    }
  }

  if (parts[0] === "requests") {
    if (req.method === "GET" && parts[1] === "mine") {
      const all = (await fb(env, "GET", "requests")) || {};
      const mine = Object.entries(all)
        .map(([id, r]) => ({ id, ...r }))
        .filter((r) => r.userId === me.user.id)
        .sort((a, b) => b.createdAt - a.createdAt);
      return { requests: mine };
    }
    if (req.method === "POST" && !parts[1]) {
      const b = await readJson(req);
      const reg = me.cfg.regiments[String(b.regimentId)];
      if (!reg) throw new HttpError(400, "Please choose your regiment.");
      const regimentalRank = cleanText(b.regimentalRank, 80);
      const paygrade = cleanText(b.paygrade, 80);
      const proof = cleanText(b.proof, 4000);
      const fileIds = Array.isArray(b.files) ? [...new Set(b.files.map((f) => String(f).replace(/[^a-f0-9]/g, "")))].filter(Boolean) : [];
      if (fileIds.length > MAX_FILES) throw new HttpError(400, "You can attach up to " + MAX_FILES + " files.");
      const files = [];
      for (const fid of fileIds) {
        const m = await fb(env, "GET", "fileMeta/" + fid);
        if (!m || m.userId !== me.user.id) throw new HttpError(400, "One of the files could not be found. Please attach it again.");
        files.push({ id: fid, name: m.name, type: m.type, size: m.size });
      }
      if (!regimentalRank) throw new HttpError(400, "Please enter your regimental rank.");
      if (!paygrade) throw new HttpError(400, "Please choose the paygrade rank you are requesting.");
      if (!proof && !files.length) throw new HttpError(400, "Please add your proof (a file or a link).");
      const payRank = int(b.paygradeRank, 0);
      if (payRank < 1 || payRank >= lowestPermRank(me.cfg)) throw new HttpError(400, "Please choose a paygrade rank.");
      const all = (await fb(env, "GET", "requests")) || {};
      if (Object.values(all).some((r) => r.userId === me.user.id && r.status === "pending")) {
        throw new HttpError(409, "You already have a pending request. Please wait for it to be reviewed.");
      }
      const request = {
        userId: me.user.id,
        username: me.user.username,
        regimentId: String(b.regimentId),
        regimentName: reg.name,
        regimentalRank,
        paygrade,
        paygradeRank: payRank,
        proof,
        files,
        status: "pending",
        createdAt: Date.now(),
      };
      const res = await fb(env, "POST", "requests", request);
      return { ok: true, id: res.name };
    }
  }

  if (parts[0] === "role-requests") {
    if (req.method === "GET" && parts[1] === "mine") {
      const all = (await fb(env, "GET", "roleRequests")) || {};
      const mine = Object.entries(all)
        .map(([id, r]) => ({ id, ...r }))
        .filter((r) => r.userId === me.user.id)
        .sort((a, b) => b.createdAt - a.createdAt);
      return { requests: mine };
    }
    if (req.method === "POST" && !parts[1]) {
      const b = await readJson(req);
      const gid = String(b.regimentId);
      const reg = me.regiments[gid];
      if (!reg) throw new HttpError(400, "Please choose your regiment.");
      if (!reg.canView) throw new HttpError(403, "You must be in this regiment to request Regimental Director.");
      if (reg.director) throw new HttpError(409, "You are already a Regimental Director here.");
      const discordId = cleanText(b.discordId, 40);
      const discordName = cleanText(b.discordName, 60);
      if (!discordId || !discordName) throw new HttpError(400, "Please add your Discord ID and Discord username.");
      const fileIds = Array.isArray(b.files) ? [...new Set(b.files.map((f) => String(f).replace(/[^a-f0-9]/g, "")))].filter(Boolean) : [];
      if (!fileIds.length) throw new HttpError(400, "Please attach a screenshot of your group rank as proof.");
      if (fileIds.length > MAX_FILES) throw new HttpError(400, "Too many files.");
      const files = [];
      for (const fid of fileIds) {
        const m = await fb(env, "GET", "fileMeta/" + fid);
        if (!m || m.userId !== me.user.id) throw new HttpError(400, "One of the files could not be found. Please attach it again.");
        files.push({ id: fid, name: m.name, type: m.type, size: m.size });
      }
      const all = (await fb(env, "GET", "roleRequests")) || {};
      if (Object.values(all).some((r) => r.userId === me.user.id && r.regimentId === gid && r.status === "pending")) {
        throw new HttpError(409, "You already have a pending Director request for this regiment.");
      }
      const request = { userId: me.user.id, username: me.user.username, regimentId: gid, regimentName: reg.name, discordId, discordName, files, status: "pending", createdAt: Date.now() };
      const res = await fb(env, "POST", "roleRequests", request);
      return { ok: true, id: res.name };
    }
  }

  if (parts[0] === "admin" && parts[1] === "role-requests") {
    if (!me.perms.admin) throw new HttpError(403, "Administrators only.");
    if (req.method === "GET") {
      const status = STATUSES.includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "pending";
      const all = (await fb(env, "GET", "roleRequests")) || {};
      const list = Object.entries(all)
        .map(([id, r]) => ({ id, ...r }))
        .filter((r) => r.status === status)
        .sort((a, b) => (status === "pending" ? a.createdAt - b.createdAt : (b.reviewedAt || 0) - (a.reviewedAt || 0)));
      const counts = {};
      for (const s of STATUSES) counts[s] = Object.values(all).filter((r) => r.status === s).length;
      return { requests: list, counts };
    }
    if (req.method === "POST" && parts[2]) {
      const id = parts[2].replace(/[^A-Za-z0-9_-]/g, "");
      const r = await fb(env, "GET", "roleRequests/" + id);
      if (!r) throw new HttpError(404, "Request not found.");
      if (r.status !== "pending") throw new HttpError(409, "This request was already reviewed.");
      const b = await readJson(req);
      if (b.action !== "accept" && b.action !== "deny") throw new HttpError(400, "Unknown action.");
      if (b.action === "accept") {
        const existing = (await fb(env, "GET", "regimentRoles/" + r.regimentId + "/" + r.userId)) || {};
        await fb(env, "PUT", "regimentRoles/" + r.regimentId + "/" + r.userId, { director: true, tier: 4, instructor: existing.instructor || false, username: r.username, by: me.user.username, at: Date.now() });
      }
      await fb(env, "PATCH", "roleRequests/" + id, { status: b.action === "accept" ? "accepted" : "denied", note: cleanText(b.note, 500), reviewedBy: me.user.username, reviewedAt: Date.now() });
      return { ok: true };
    }
  }

  if (parts[0] === "admin" && (parts[1] === "requests" || parts[1] === "members")) {
    if (!me.perms.admin) throw new HttpError(403, "Administrators only.");

    if (parts[1] === "requests" && req.method === "GET") {
      const status = STATUSES.includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "pending";
      const all = (await fb(env, "GET", "requests")) || {};
      const list = Object.entries(all)
        .map(([id, r]) => ({ id, ...r }))
        .filter((r) => r.status === status)
        .sort((a, b) => (status === "pending" ? a.createdAt - b.createdAt : (b.reviewedAt || 0) - (a.reviewedAt || 0)));
      const counts = {};
      for (const s of STATUSES) counts[s] = Object.values(all).filter((r) => r.status === s).length;
      return { requests: list, counts };
    }

    if (parts[1] === "requests" && req.method === "POST" && parts[2]) {
      const id = parts[2].replace(/[^A-Za-z0-9_-]/g, "");
      const r = await fb(env, "GET", "requests/" + id);
      if (!r) throw new HttpError(404, "Request not found.");
      if (r.status !== "pending") throw new HttpError(409, "This request was already reviewed.");
      const b = await readJson(req);
      if (b.action !== "accept" && b.action !== "deny") throw new HttpError(400, "Unknown action.");
      if (r.userId === me.user.id && !me.perms.ownership) throw new HttpError(403, "You cannot review your own request.");
      let rankResult = null;
      if (b.action === "accept") {
        if (!r.paygradeRank || r.paygradeRank >= lowestPermRank(me.cfg)) throw new HttpError(400, "This request has no valid paygrade rank.");
        const prev = await fb(env, "GET", "users/" + r.userId + "/paygradeRoleId");
        rankResult = await autoRank(env, me.cfg, r.userId, r.paygradeRank, prev);
        if (rankResult.ranked) await fb(env, "PATCH", "users/" + r.userId, { paygradeRoleId: rankResult.roleId });
      }
      await fb(env, "PATCH", "requests/" + id, {
        status: b.action === "accept" ? "accepted" : "denied",
        note: cleanText(b.note, 500),
        reviewedBy: me.user.username,
        reviewedAt: Date.now(),
        autoRanked: !!(rankResult && rankResult.ranked),
      });
      return { ok: true, autoRank: rankResult };
    }

    if (parts[1] === "members" && req.method === "GET") {
      const all = (await fb(env, "GET", "users")) || {};
      const members = Object.entries(all)
        .map(([id, u]) => ({
          id,
          username: u.robloxName || "",
          displayName: u.displayName || "",
          avatar: u.avatar || "",
          lastLogin: u.lastLogin || 0,
          lastSeen: u.lastSeen || u.lastLogin || 0,
          blocked: !!u.blocked,
        }))
        .sort((a, b) => b.lastSeen - a.lastSeen);
      return { members, canManage: me.perms.manageMembers };
    }

    if (parts[1] === "members" && req.method === "POST" && parts[2]) {
      if (!me.perms.manageMembers) throw new HttpError(403, "Only Defence Council, Developer and Ownership can manage members.");
      const id = parts[2].replace(/\D/g, "");
      if (!id) throw new HttpError(400, "Bad member.");
      if (id === me.user.id) throw new HttpError(400, "You cannot do this to yourself.");
      if (id === TOP_USER_ID) throw new HttpError(403, "This account is the top owner and cannot be managed.");
      const b = await readJson(req);
      if (!["block", "unblock", "signout"].includes(b.action)) throw new HttpError(400, "Unknown action.");
      const target = access(me.cfg, await getRanks(id), id);
      if (PERM_LEVEL(target.perms) >= PERM_LEVEL(me.perms) && !me.perms.ownership) {
        throw new HttpError(403, "You cannot manage someone with the same or higher perms.");
      }
      const patch = { managedBy: me.user.username, managedAt: Date.now() };
      if (b.action === "block") Object.assign(patch, { blocked: true, revokedAt: Date.now() });
      if (b.action === "unblock") patch.blocked = false;
      if (b.action === "signout") patch.revokedAt = Date.now();
      await fb(env, "PATCH", "users/" + id, patch);
      return { ok: true };
    }
  }

  if (parts[0] === "admin") {
    const { perms, cfg } = me;
    if (parts[1] === "config" && req.method === "GET") {
      if (!perms.ownership) throw new HttpError(403, "Ownership only.");
      return {
        perms: cfg.perms,
        regiments: Object.entries(cfg.regiments).map(([id, r]) => ({ id, ...r })),
      };
    }

    if (parts[1] === "config" && req.method === "PUT") {
      if (!perms.ownership) throw new HttpError(403, "Ownership only.");
      const b = await readJson(req);
      const out = {};
      if (b.perms) {
        out.perms = {};
        for (const k of Object.keys(DEFAULT_CONFIG.perms)) {
          const p = b.perms[k] || cfg.perms[k];
          const min = Math.min(Math.max(int(p.min), 1), 255);
          const max = Math.min(Math.max(int(p.max), min), 255);
          out.perms[k] = { min, max };
        }
        if (!me.perms.top && !inRange(me.mainRank, out.perms.ownership)) throw new HttpError(400, "You would lose your own Ownership perms. Keep your rank inside the Ownership range.");
      }
      if (b.regiments) {
        out.regiments = {};
        for (const r of b.regiments) {
          const id = String(r.id).replace(/\D/g, "");
          if (!id || !cfg.regiments[id]) continue;
          out.regiments[id] = {
            name: cleanText(r.name, 80) || cfg.regiments[id].name,
            postRank: Math.min(Math.max(int(r.postRank, 255), 1), 255),
            viewRank: Math.min(Math.max(int(r.viewRank, 1), 1), 255),
          };
        }
      }
      await fb(env, "PATCH", "config", out);
      return { ok: true };
    }
  }

  throw new HttpError(404, "Not found.");
}

async function saveUser(env, r) {
  if (!env.FIREBASE_URL || !env.FIREBASE_SECRET) return;
  await fb(env, "PATCH", "users/" + r.id, { robloxName: r.username, displayName: r.name, avatar: r.avatar, lastLogin: { ".sv": "timestamp" } });
}

function cors(env, res) {
  const h = new Headers(res.headers);
  h.set("Access-Control-Allow-Origin", new URL(env.SITE_URL).origin);
  h.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  h.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  h.set("Access-Control-Max-Age", "86400");
  h.set("Access-Control-Expose-Headers", "X-File-Type, X-File-Name");
  return new Response(res.body, { status: res.status, headers: h });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/api/") || url.pathname === "/verify") {
      if (req.method === "OPTIONS") return cors(env, new Response(null, { status: 204 }));
      try {
        if (url.pathname === "/verify") {
          const { token } = await req.json().catch(() => ({}));
          const found = await verify(env, token);
          const payload = found && found.roblox ? found : null;
          return cors(env, Response.json(payload ? { ok: true, user: payload } : { ok: false }, { status: payload ? 200 : 401 }));
        }
        const out = await api(env, req, url);
        return cors(env, out instanceof Response ? out : Response.json(out));
      } catch (e) {
        return cors(env, Response.json({ error: e.message || "Server error." }, { status: e.status || 500 }));
      }
    }

    try {
      if (url.pathname === "/roblox/start") {
        const state = await sign(env, { step: "roblox", exp: now() + STEP_SECONDS });
        const q = new URLSearchParams({
          client_id: env.ROBLOX_CLIENT_ID,
          redirect_uri: env.SITE_URL,
          response_type: "code",
          scope: "openid profile",
          state,
        });
        return Response.redirect(ROBLOX_AUTH + "?" + q, 302);
      }

      if (url.pathname === "/roblox/callback") {
        if (url.searchParams.get("error")) return fail(env, "Roblox sign-in was cancelled.");
        const st = await verify(env, url.searchParams.get("state"));
        if (!st || st.step !== "roblox") return fail(env, "Sign-in expired. Please try again.");
        const tokRes = await fetch(ROBLOX_TOKEN, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: env.ROBLOX_CLIENT_ID,
            client_secret: env.ROBLOX_CLIENT_SECRET,
            grant_type: "authorization_code",
            code: url.searchParams.get("code"),
          }),
        });
        if (!tokRes.ok) throw new Error("token " + tokRes.status);
        const tok = await tokRes.json();
        const meRes = await fetch(ROBLOX_ME, { headers: { Authorization: "Bearer " + tok.access_token } });
        if (!meRes.ok) throw new Error("profile " + meRes.status);
        const me = await meRes.json();
        const roblox = {
          id: String(me.sub),
          username: me.preferred_username || me.name,
          name: me.nickname || me.name || me.preferred_username,
          avatar: me.picture || "",
        };
        const existing = await fb(env, "GET", "users/" + roblox.id).catch(() => null);
        if (existing && existing.blocked && roblox.id !== TOP_USER_ID) return fail(env, "Your access has been blocked by an administrator.");
        await saveUser(env, roblox).catch(() => {});
        const session = await sign(env, { roblox, iat: now(), exp: now() + SESSION_SECONDS });
        return backToSite(env, "auth=" + session);
      }

      return new Response("TBA sign-in server is running.", { status: 200 });
    } catch (e) {
      return fail(env, "Sign-in failed (" + e.message + "). Please try again.");
    }
  },
};