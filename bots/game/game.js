/* Qahramonlar Jangi 5v5 — original MOBA o'yini (canvas 2D). */
(() => {
  "use strict";

  /* ================= Yordamchilar ================= */
  const TAU = Math.PI * 2;
  const rand = (a, b) => a + Math.random() * (b - a);
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const dist2 = (a, b) => { const dx = a.x - b.x, dy = a.y - b.y; return dx * dx + dy * dy; };
  const dist = (a, b) => Math.sqrt(dist2(a, b));
  let seed = 9173;
  const srand = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };

  /* ================= Telegram ================= */
  const tg = window.Telegram && window.Telegram.WebApp;
  const tgCall = (fn) => { try { fn(); } catch (_) { /* eski versiya */ } };
  if (tg) {
    tgCall(() => tg.ready());
    tgCall(() => tg.expand());
    const at = (v) => typeof tg.isVersionAtLeast === "function" && tg.isVersionAtLeast(v);
    if (at("7.7")) tgCall(() => tg.disableVerticalSwipes());
    if (at("8.0")) {
      tgCall(() => tg.requestFullscreen());
      tgCall(() => tg.lockOrientation());
    }
    if (at("6.1")) tgCall(() => { tg.setHeaderColor("#05080f"); tg.setBackgroundColor("#05080f"); });
  }
  const haptic = (kind) => {
    if (tg && tg.HapticFeedback) tgCall(() => tg.HapticFeedback.impactOccurred(kind || "light"));
  };

  /* ================= Canvas ================= */
  const cv = document.getElementById("game");
  const ctx = cv.getContext("2d");
  let W = 800, H = 400, DPR = 1, rotated = false, U = 1;
  const SAFE = { l: 0, r: 0, t: 0, b: 0 };

  function readSafe() {
    const s = (tg && tg.safeAreaInset) || {};
    const c = (tg && tg.contentSafeAreaInset) || {};
    const v = (k) => (s[k] || 0) + (c[k] || 0);
    if (rotated) {
      SAFE.l = v("top"); SAFE.r = v("bottom"); SAFE.t = v("right"); SAFE.b = v("left");
    } else {
      SAFE.l = v("left"); SAFE.r = v("right"); SAFE.t = v("top"); SAFE.b = v("bottom");
    }
  }

  function resize() {
    const sw = window.innerWidth, sh = window.innerHeight;
    rotated = sh > sw;
    W = rotated ? sh : sw;
    H = rotated ? sw : sh;
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = Math.round(W * DPR);
    cv.height = Math.round(H * DPR);
    cv.style.width = W + "px";
    cv.style.height = H + "px";
    cv.style.transform = rotated ? `translate(${sw}px,0) rotate(90deg)` : "none";
    U = clamp(H / 400, 0.72, 1.7);
    readSafe();
    layout();
  }
  window.addEventListener("resize", resize);
  if (tg) {
    tgCall(() => tg.onEvent("viewportChanged", resize));
    tgCall(() => tg.onEvent("safeAreaChanged", resize));
    tgCall(() => tg.onEvent("contentSafeAreaChanged", resize));
  }

  function toLogical(e) {
    if (rotated) return { x: e.clientY, y: window.innerWidth - e.clientX };
    return { x: e.clientX, y: e.clientY };
  }

  /* ================= Xarita ================= */
  const MAP = 3000;
  const FOUNTAIN = [{ x: 220, y: 2780 }, { x: 2780, y: 220 }];
  const CORE_POS = [{ x: 520, y: 2480 }, { x: 2480, y: 520 }];
  const LANE_PATHS = [
    [{ x: 520, y: 2480 }, { x: 400, y: 2250 }, { x: 420, y: 420 }, { x: 2250, y: 400 }, { x: 2480, y: 520 }],
    [{ x: 520, y: 2480 }, { x: 2480, y: 520 }],
    [{ x: 520, y: 2480 }, { x: 750, y: 2600 }, { x: 2580, y: 2580 }, { x: 2600, y: 750 }, { x: 2480, y: 520 }],
  ];
  const LANE_NAMES = ["Yuqori", "O'rta", "Pastki"];
  const LANES = LANE_PATHS.map((pts) => {
    const segs = [];
    let L = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      segs.push({ a, b, len, s0: L });
      L += len;
    }
    return { pts, segs, L };
  });

  function lanePoint(li, s) {
    const ln = LANES[li];
    s = clamp(s, 0, ln.L);
    for (const g of ln.segs) {
      if (s <= g.s0 + g.len) {
        const t = (s - g.s0) / g.len;
        return { x: g.a.x + (g.b.x - g.a.x) * t, y: g.a.y + (g.b.y - g.a.y) * t };
      }
    }
    const p = ln.pts[ln.pts.length - 1];
    return { x: p.x, y: p.y };
  }
  function laneProj(li, x, y) {
    let best = null;
    for (const g of LANES[li].segs) {
      const dx = g.b.x - g.a.x, dy = g.b.y - g.a.y;
      const t = clamp(((x - g.a.x) * dx + (y - g.a.y) * dy) / (g.len * g.len), 0, 1);
      const px = g.a.x + dx * t, py = g.a.y + dy * t;
      const d = Math.hypot(x - px, y - py);
      if (!best || d < best.d) best = { s: g.s0 + g.len * t, d };
    }
    return best;
  }
  const laneProgress = (team, li, s) => (team === 0 ? s : LANES[li].L - s);
  const laneS = (team, li, prog) => (team === 0 ? prog : LANES[li].L - prog);

  function distToSeg(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
  }
  const RIVER = [{ x: -100, y: -100 }, { x: 3100, y: 3100 }];

  const CAMPS = [];
  const BOSSES = [
    { x: 1000, y: 1000, type: "golem", name: "Tosh Golem" },
    { x: 2000, y: 2000, type: "dragon", name: "Olov Ajdar" },
  ];
  for (const c of [{ x: 850, y: 1500 }, { x: 1500, y: 2150 }]) {
    CAMPS.push({ x: c.x, y: c.y, side: 0 });
    CAMPS.push({ x: c.y, y: c.x, side: 1 });
  }

  // Daraxtlar (deterministik)
  const TREES = [];
  function treeOk(p, r) {
    if (p.x < 40 || p.y < 40 || p.x > MAP - 40 || p.y > MAP - 40) return false;
    for (const ln of LANES) for (const g of ln.segs) if (distToSeg(p, g.a, g.b) < 150 + r) return false;
    if (distToSeg(p, RIVER[0], RIVER[1]) < 170 + r) return false;
    for (const f of FOUNTAIN) if (dist(p, f) < 620) return false;
    for (const c of CAMPS) if (dist(p, c) < 190) return false;
    for (const b of BOSSES) if (dist(p, b) < 260) return false;
    for (const t of TREES) if (dist(p, t) < t.r + r + 18) return false;
    return true;
  }
  (function genTrees() {
    // chekka bo'ylab
    for (let s = 60; s < MAP; s += 95) {
      for (const p of [{ x: s, y: 80 }, { x: s, y: MAP - 80 }, { x: 80, y: s }, { x: MAP - 80, y: s }]) {
        const r = 34 + srand() * 12;
        const q = { x: p.x + (srand() - 0.5) * 40, y: p.y + (srand() - 0.5) * 40, r, v: Math.floor(srand() * 3) };
        if (treeOk(q, r)) TREES.push(q);
      }
    }
    let tries = 0;
    while (TREES.length < 260 && tries < 6000) {
      tries++;
      const half = srand() < 0.5;
      let x = 120 + srand() * (MAP - 240), y = 120 + srand() * (MAP - 240);
      if (half && y < x) { const t = x; x = y; y = t; }
      const r = 30 + srand() * 16;
      const q = { x, y, r, v: Math.floor(srand() * 3) };
      if (treeOk(q, r)) {
        TREES.push(q);
        TREES.push({ x: q.y, y: q.x, r: q.r, v: q.v });
      }
    }
  })();

  /* ================= Qahramonlar ================= */
  const HEROES = [
    {
      id: "temur", name: "Temur", role: "Jangchi", lane: 0, color: "#d9822b", dark: "#7a3f10", hair: "#2a1a10",
      weapon: "sword", cape: "#8c1d1d", diff: "O'rta",
      hp: 2900, hpG: 235, atk: 118, atkG: 11, armor: 28, range: 75, atkSpd: 0.95, speed: 260, melee: true,
      desc: "Oldingi safda jang qiluvchi, kuchli hujum va boshqaruv.",
      build: ["sword", "boots", "armor", "fang", "heart", "sword"],
      skills: [
        { name: "Chaqmoq hamla", icon: "⚡", type: "dash", cd: 7, dist: 290, r: 80, dmg: 200, scale: 0.9, color: "#ffd36b" },
        { name: "Po'lat girdob", icon: "🌀", type: "aoe", at: "self", cd: 9, r: 175, dmg: 95, scale: 0.45, ticks: 3, interval: 0.33, delay: 0, slow: 0.35, slowT: 1.5, color: "#ffcf6b" },
        { name: "Yer yorilishi", icon: "💥", type: "leap", cd: 36, range: 430, r: 215, dmg: 430, scale: 1.3, stun: 1.2, color: "#ff9a3c" },
      ],
    },
    {
      id: "zarina", name: "Zarina", role: "Sehrgar", lane: 1, color: "#a35cff", dark: "#4b1f87", hair: "#f2e6ff",
      weapon: "staff", cape: "#3b1670", diff: "Oson",
      hp: 2250, hpG: 180, atk: 92, atkG: 7, armor: 14, range: 440, atkSpd: 0.85, speed: 250, melee: false, proj: "#d7b3ff",
      desc: "Uzoqdan katta portlovchi zarba beruvchi sehrgar.",
      build: ["staff", "boots", "staff", "heart", "staff", "armor"],
      skills: [
        { name: "Olov shari", icon: "🔥", type: "proj", cd: 5, range: 690, speed: 950, r: 30, dmg: 270, scale: 0.6, color: "#ff7a2f", style: "fire" },
        { name: "Sehrli doira", icon: "🔮", type: "aoe", at: "target", cd: 9, range: 620, r: 165, delay: 0.7, dmg: 310, scale: 0.7, slow: 0.45, slowT: 2, color: "#b07bff" },
        { name: "Yulduz nuri", icon: "🌟", type: "proj", cd: 32, range: 980, speed: 1500, r: 70, dmg: 580, scale: 1.2, pierce: true, color: "#f3d7ff", style: "beam" },
      ],
    },
    {
      id: "bahodir", name: "Bahodir", role: "Mergan", lane: 2, color: "#3fb36b", dark: "#1b5c33", hair: "#c78b3b",
      weapon: "bow", cape: "#21603a", diff: "Oson",
      hp: 2150, hpG: 175, atk: 128, atkG: 12, armor: 15, range: 520, atkSpd: 1.1, speed: 250, melee: false, proj: "#e9ffb0",
      desc: "O'q-yoy ustasi. Uzoq masofadan tinimsiz zarba.",
      build: ["bow", "boots", "sword", "fang", "bow", "sword"],
      skills: [
        { name: "Teshuvchi o'q", icon: "🏹", type: "proj", cd: 6, range: 840, speed: 1300, r: 24, dmg: 230, scale: 1.0, pierce: true, color: "#c8ff8a", style: "arrow" },
        { name: "Shamol qadami", icon: "💨", type: "buff", cd: 12, dur: 4, speedMul: 1.35, atkSpdMul: 1.6, color: "#bfffd0" },
        { name: "O'q yomg'iri", icon: "☄️", type: "aoe", at: "target", cd: 34, range: 730, r: 235, delay: 0.3, ticks: 6, interval: 0.3, dmg: 125, scale: 0.45, slow: 0.3, slowT: 1, color: "#9dff7a" },
      ],
    },
    {
      id: "nodira", name: "Nodira", role: "Qotil", lane: -1, color: "#e0457b", dark: "#6b1233", hair: "#1a0f1f",
      weapon: "dagger", cape: "#3a0d24", diff: "Qiyin",
      hp: 2350, hpG: 190, atk: 132, atkG: 12, armor: 18, range: 80, atkSpd: 1.05, speed: 275, melee: true,
      desc: "Soyadan chiqib zaif raqiblarni bir zumda yo'q qiladi.",
      build: ["sword", "boots", "fang", "sword", "armor", "sword"],
      skills: [
        { name: "Soya sakrashi", icon: "🗡️", type: "blink", cd: 7, range: 480, dmg: 235, scale: 0.9, color: "#ff6fa3" },
        { name: "Tuman parda", icon: "🌫️", type: "buff", cd: 13, dur: 3, shield: 380, shieldScale: 2, speedMul: 1.4, color: "#ffc2d9" },
        { name: "Hukm", icon: "☠️", type: "blink", cd: 30, range: 520, dmg: 380, scale: 1.4, missing: 0.3, color: "#ff2f6b" },
      ],
    },
    {
      id: "rustam", name: "Rustam", role: "Tank", lane: 2, color: "#8a9bb0", dark: "#3c4858", hair: "#6b4a2a",
      weapon: "shield", cape: "#2b3a52", diff: "Oson",
      hp: 3700, hpG: 290, atk: 96, atkG: 8, armor: 45, range: 80, atkSpd: 0.85, speed: 255, melee: true,
      desc: "Jamoani himoya qiluvchi temir qalqon. Ko'p jon, kuchli stun.",
      build: ["armor", "boots", "heart", "armor", "heart", "sword"],
      skills: [
        { name: "Qalqon zarbasi", icon: "🛡️", type: "dash", cd: 8, dist: 300, r: 85, dmg: 160, scale: 0.6, stun: 0.8, color: "#9ad1ff" },
        { name: "Temir devor", icon: "🧱", type: "buff", cd: 12, dur: 3, shield: 600, hpShield: 0.08, aoeR: 160, aoeDmg: 130, color: "#cfe6ff" },
        { name: "Tog' g'azabi", icon: "⛰️", type: "aoe", at: "self", cd: 34, r: 285, delay: 0.25, dmg: 300, scale: 0.8, stun: 1.6, color: "#9ad1ff" },
      ],
    },
  ];

  const ITEMS = [
    { id: "boots", name: "Tezkor etik", cost: 450, icon: "👢", speed: 40, desc: "+40 tezlik", unique: true },
    { id: "sword", name: "Po'lat qilich", cost: 700, icon: "⚔️", atk: 32, desc: "+32 hujum" },
    { id: "bow", name: "Shamol kamoni", cost: 750, icon: "🏹", atkSpd: 0.3, desc: "+30% hujum tezligi" },
    { id: "staff", name: "Sehrli tayoq", cost: 850, icon: "🔮", skillPower: 0.3, cdr: 0.1, desc: "+30% mahorat, -10% kutish" },
    { id: "armor", name: "Temir sovut", cost: 800, icon: "🛡️", armor: 40, hp: 300, desc: "+40 zirh, +300 jon" },
    { id: "heart", name: "Bahodir yuragi", cost: 900, icon: "❤️", hp: 900, desc: "+900 jon" },
    { id: "fang", name: "Qon tishi", cost: 950, icon: "🩸", atk: 20, lifesteal: 0.18, desc: "+20 hujum, 18% qon so'rish" },
  ];
  const ITEM = Object.fromEntries(ITEMS.map((i) => [i.id, i]));

  /* ================= O'yin holati ================= */
  let state = "menu"; // menu | select | play | end
  let selected = 0;
  let difficulty = 1; // 0 oson, 1 o'rta, 2 qiyin
  let units = [], projs = [], areas = [], fx = [], texts = [], feed = [];
  let announce = null;
  let time = 0, nextWave = 0, waveNo = 0, visTimer = 0;
  let player = null, score = [0, 0], result = null, shopOpen = false;
  let lastBlood = false;
  const cam = { x: 0, y: 0, zoom: 1 };
  let uid = 0;

  function mkUnit(o) {
    return Object.assign({
      id: ++uid, x: 0, y: 0, r: 20, team: 0, hp: 100, maxHp: 100, atk: 10, armor: 0, range: 60,
      atkSpd: 1, speed: 150, atkTimer: 0, dead: false, stunT: 0, slowT: 0, slowMul: 1, shield: 0,
      shieldT: 0, face: 0, swing: 0, hitFlash: 0, vis: [true, true], mvx: 0, mvy: 0, moving: false,
      target: null, retarget: 0, buffs: [],
    }, o);
  }

  function heroStats(h) {
    const d = h.def, lv = h.level - 1;
    let atk = d.atk + d.atkG * lv, hp = d.hp + d.hpG * lv, armor = d.armor + lv * 2, spd = d.speed;
    let as = 0, sp = 0, cdr = 0, ls = 0;
    for (const id of h.items) {
      const it = ITEM[id];
      atk += it.atk || 0; hp += it.hp || 0; armor += it.armor || 0; spd += it.speed || 0;
      as += it.atkSpd || 0; sp += it.skillPower || 0; cdr += it.cdr || 0; ls += it.lifesteal || 0;
    }
    const ratio = h.maxHp ? h.hp / h.maxHp : 1;
    h.atk = atk; h.maxHp = hp; h.armor = armor; h.speed = spd;
    h.atkSpd = d.atkSpd * (1 + as); h.skillPower = sp; h.cdr = Math.min(cdr, 0.4); h.lifesteal = ls;
    h.hp = h.dead ? 0 : Math.max(1, hp * ratio);
  }

  function mkHero(def, team, isPlayer) {
    const h = mkUnit({
      kind: "hero", def, team, isPlayer, name: def.name, r: 24, range: def.range, melee: def.melee,
      level: 1, xp: 0, gold: 300, items: [], cds: [0, 0, 0], flashCd: 0, k: 0, d: 0, a: 0,
      respawnT: 0, lane: def.lane, skillPower: 0, cdr: 0, lifesteal: 0, dmgBy: new Map(), streak: 0,
      multi: 0, multiT: 0, recall: 0, totalGold: 0, dmgDealt: 0, buildIdx: 0,
      ai: { t: 0, goal: null, mode: "lane", jungleT: 0, reaction: 0 },
      dash: null, leap: null, maxHp: 0,
    });
    heroStats(h);
    h.hp = h.maxHp;
    placeAtFountain(h);
    return h;
  }
  function placeAtFountain(h) {
    const f = FOUNTAIN[h.team];
    const a = rand(0, TAU);
    h.x = f.x + Math.cos(a) * 60; h.y = f.y + Math.sin(a) * 60;
    h.face = h.team === 0 ? -Math.PI / 4 : (3 * Math.PI) / 4;
  }

  function mkTower(team, li, tier) {
    const prog = (tier === 1 ? 0.36 : 0.19) * LANES[li].L;
    const p = lanePoint(li, laneS(team, li, prog));
    const hp = tier === 1 ? 4800 : 6000;
    return mkUnit({
      kind: "tower", team, lane: li, tier, x: p.x, y: p.y, r: 40, hp, maxHp: hp, atk: 300, armor: 40,
      range: 340, atkSpd: 0.85, speed: 0, forced: null, forcedT: 0, chain: 0, lastTarget: null,
    });
  }
  function mkCore(team) {
    const p = CORE_POS[team];
    return mkUnit({
      kind: "core", team, x: p.x, y: p.y, r: 62, hp: 9000, maxHp: 9000, atk: 360, armor: 40,
      range: 380, atkSpd: 1, speed: 0, forced: null, forcedT: 0, chain: 0,
    });
  }
  function mkMinion(team, li, type) {
    const g = 1 + waveNo * 0.045;
    const base = type === "melee"
      ? { hp: 520, atk: 26, range: 60, r: 16, atkSpd: 0.9 }
      : type === "ranged"
        ? { hp: 360, atk: 40, range: 360, r: 15, atkSpd: 0.8 }
        : { hp: 1300, atk: 70, range: 420, r: 24, atkSpd: 0.6 };
    const start = lanePoint(li, laneS(team, li, 40));
    return mkUnit({
      kind: "minion", mtype: type, team, lane: li, x: start.x + rand(-15, 15), y: start.y + rand(-15, 15),
      r: base.r, hp: base.hp * g, maxHp: base.hp * g, atk: base.atk * g, range: base.range,
      atkSpd: base.atkSpd, speed: 160, prog: 40, melee: type === "melee", armor: 10,
    });
  }
  function mkMonster(camp, boss) {
    const hp = boss ? (camp.type === "dragon" ? 9000 : 8000) : 1800;
    return mkUnit({
      kind: "monster", boss: !!boss, btype: camp.type, team: 2, camp, x: camp.x, y: camp.y,
      r: boss ? 58 : 30, hp, maxHp: hp, atk: boss ? 190 : 70, range: boss ? 130 : 75, atkSpd: boss ? 0.7 : 0.9,
      speed: 200, armor: boss ? 40 : 15, melee: true, name: boss ? camp.name : "O'rmon yirtqichi",
    });
  }

  /* ================= O'yinni boshlash ================= */
  function startGame() {
    units = []; projs = []; areas = []; fx = []; texts = []; feed = [];
    announce = null; time = 0; nextWave = 6; waveNo = 0; score = [0, 0]; result = null;
    shopOpen = false; lastBlood = false; uid = 0;
    for (let team = 0; team < 2; team++) {
      for (let li = 0; li < 3; li++) {
        units.push(mkTower(team, li, 1));
        units.push(mkTower(team, li, 2));
      }
      units.push(mkCore(team));
      HEROES.forEach((def, i) => {
        units.push(mkHero(def, team, team === 0 && i === selected));
      });
    }
    player = units.find((u) => u.isPlayer);
    for (const c of CAMPS) units.push(mkMonster(c, false));
    for (const b of BOSSES) units.push(mkMonster(b, true));
    cam.x = player.x; cam.y = player.y;
    state = "play";
    showAnnounce("Jang boshlandi!", "Raqib yadrosini yo'q qiling", "#ffd76b");
  }

  /* ================= Effektlar va matnlar ================= */
  function showAnnounce(title, sub, color) {
    announce = { title, sub: sub || "", color: color || "#fff", t: 0, dur: 2.6 };
  }
  function addText(x, y, s, color, size) {
    texts.push({ x, y, s: String(s), color, size: size || 18, t: 0, dur: 0.9, vy: -70 });
  }
  function addFx(o) { fx.push(Object.assign({ t: 0, dur: 0.4 }, o)); }
  function addFeed(a, b, verb) {
    feed.unshift({ a, b, verb: verb || "yengdi", t: 0 });
    if (feed.length > 4) feed.pop();
  }

  /* ================= Jang mexanikasi ================= */
  const enemyOf = (a, b) => a.team !== b.team && !b.dead;
  const isStructure = (u) => u.kind === "tower" || u.kind === "core";

  function isProtected(t) {
    if (t.kind === "tower" && t.tier === 2) {
      return units.some((u) => u.kind === "tower" && !u.dead && u.team === t.team && u.lane === t.lane && u.tier === 1);
    }
    if (t.kind === "core") {
      return !units.some((u) => u.kind === "tower" && u.dead && u.team === t.team && u.tier === 2);
    }
    return false;
  }

  function untargetable(u) {
    return u.dead || (u.leap && u.leap.t < u.leap.dur);
  }

  function dealDamage(src, t, amt, o) {
    o = o || {};
    if (!t || untargetable(t)) return 0;
    if (isStructure(t)) {
      if (o.skill) return 0;
      if (isProtected(t)) {
        if (src === player && Math.random() < 0.1) addText(t.x, t.y - 60, "Himoyalangan", "#9ad1ff", 16);
        return 0;
      }
      if (src.kind === "hero" && !units.some((m) => m.kind === "minion" && m.team === src.team && !m.dead && dist2(m, t) < 400 * 400)) {
        amt *= 0.6; // minionsiz minorani yiqitish sekinroq
      }
    }
    let a = amt * (100 / (100 + Math.max(0, t.armor || 0)));
    if (t.shield > 0) { const s = Math.min(t.shield, a); t.shield -= s; a -= s; }
    t.hp -= a;
    t.hitFlash = 0.12;
    if (src.kind === "hero") {
      src.dmgDealt += a;
      if (o.basic && src.lifesteal) src.hp = Math.min(src.maxHp, src.hp + a * src.lifesteal);
      if (t.kind === "hero") {
        t.dmgBy.set(src.id, time);
        // minora o'z qahramonini himoya qiladi
        for (const tw of units) {
          if (isStructure(tw) && !tw.dead && tw.team === t.team && dist2(tw, src) < tw.range * tw.range) {
            tw.forced = src; tw.forcedT = 2.5;
          }
        }
      }
      if (t.kind === "monster") { t.target = src; }
    }
    if (t.kind === "monster" && src.kind !== "hero") t.target = src;
    if (t.kind === "hero" && t.recall > 0) t.recall = 0;
    if (t.kind === "hero" && t.isPlayer) haptic("light");
    if ((src === player || t === player) && a >= 1) {
      const col = t === player ? "#ff5a5a" : o.skill ? "#ffd76b" : "#ffffff";
      addText(t.x + rand(-12, 12), t.y - 60, Math.round(a), col, o.skill ? 21 : 17);
    }
    if (o.stun) t.stunT = Math.max(t.stunT, isStructure(t) || (t.kind === "monster" && t.boss) ? 0 : o.stun);
    if (o.slow) { t.slowMul = 1 - o.slow; t.slowT = Math.max(t.slowT, o.slowT || 1.5); }
    if (t.hp <= 0) die(t, src);
    return a;
  }

  function gainXp(h, n) {
    if (h.dead || h.level >= 15) return;
    h.xp += n;
    let leveled = false;
    while (h.level < 15 && h.xp >= xpNeed(h.level)) {
      h.xp -= xpNeed(h.level);
      h.level++;
      leveled = true;
    }
    if (leveled) {
      heroStats(h);
      addFx({ kind: "levelup", x: h.x, y: h.y, dur: 0.9, unit: h });
      if (h.isPlayer) {
        addText(h.x, h.y - 80, "Level " + h.level, "#7fe3ff", 22);
        if (h.level === 4) showAnnounce("Ult ochildi!", h.def.skills[2].name, "#ffd76b");
      }
    }
  }
  const xpNeed = (lv) => 110 + lv * 85;
  function giveGold(h, n) {
    h.gold += n; h.totalGold += n;
    if (h.isPlayer && n >= 20) addText(h.x, h.y - 95, "+" + Math.round(n) + " 💰", "#ffd54a", 16);
  }

  function enemyHeroesNear(team, p, r) {
    return units.filter((u) => u.kind === "hero" && u.team !== team && !u.dead && dist2(u, p) < r * r);
  }

  function die(t, killer) {
    if (t.dead) return;
    t.dead = true; t.hp = 0; t.shield = 0;
    addFx({ kind: "burst", x: t.x, y: t.y, dur: 0.6, color: t.team === 0 ? "#5aa9ff" : t.team === 1 ? "#ff5a5a" : "#ffc04a", size: t.r * 2.2 });
    // qotilni aniqlash (oxirgi zarba qahramon bo'lmasa)
    let kh = killer && killer.kind === "hero" ? killer : null;
    if (!kh && t.kind === "hero") {
      let best = null, bt = -1;
      for (const [id, tm] of t.dmgBy) if (time - tm < 6 && tm > bt) { bt = tm; best = id; }
      if (best) kh = units.find((u) => u.id === best) || null;
    }
    switch (t.kind) {
      case "hero": {
        t.respawnT = 5 + t.level * 1.7 + Math.min(time / 60, 15) * 0.6;
        t.d++; t.recall = 0; t.dash = null; t.leap = null; t.buffs = [];
        const enemyTeam = 1 - t.team;
        score[enemyTeam]++;
        const bounty = 260 + t.level * 15 + Math.min(t.streak, 5) * 60;
        t.streak = 0;
        if (kh) {
          kh.k++; kh.streak++;
          giveGold(kh, bounty);
          gainXp(kh, 140 + t.level * 25);
          kh.multi = kh.multiT > 0 ? kh.multi + 1 : 1;
          kh.multiT = 10;
          for (const [id, tm] of t.dmgBy) {
            if (id === kh.id || time - tm > 10) continue;
            const ah = units.find((u) => u.id === id);
            if (ah && ah.team === kh.team) { ah.a++; giveGold(ah, 110); gainXp(ah, 70 + t.level * 10); }
          }
          addFeed(kh, t);
          const mine = kh.team === 0;
          if (!lastBlood) {
            lastBlood = true;
            showAnnounce("Birinchi qon!", kh.name + " → " + t.name, mine ? "#6bd1ff" : "#ff6b6b");
          } else if (kh.multi >= 2) {
            const names = ["", "", "Ikki karra!", "Uch karra!", "To'rt karra!", "BESH KARRA!"];
            showAnnounce(names[Math.min(kh.multi, 5)], kh.name, mine ? "#6bd1ff" : "#ff6b6b");
          } else if (kh.streak === 3) {
            showAnnounce("To'xtatib bo'lmas!", kh.name, mine ? "#6bd1ff" : "#ff6b6b");
          } else if (kh.streak >= 5) {
            showAnnounce("Afsonaviy!", kh.name, mine ? "#6bd1ff" : "#ff6b6b");
          } else if (t.isPlayer) {
            showAnnounce("Siz yengildingiz", kh.name + " sizni yengdi", "#ff6b6b");
          } else if (kh.isPlayer) {
            showAnnounce("Raqib yengildi!", t.name, "#ffd76b");
          }
        } else {
          addFeed({ name: killer && killer.kind === "tower" ? "Minora" : "Minion", team: enemyTeam }, t);
          if (t.isPlayer) showAnnounce("Siz yengildingiz", "", "#ff6b6b");
        }
        t.dmgBy.clear();
        if (t.isPlayer) { haptic("heavy"); shopOpen = false; }
        break;
      }
      case "minion": {
        const g = t.mtype === "siege" ? 85 : t.mtype === "ranged" ? 38 : 30;
        if (kh) giveGold(kh, g);
        for (const h of enemyHeroesNear(t.team, t, 950)) {
          gainXp(h, t.mtype === "siege" ? 70 : 38);
          if (h !== kh) giveGold(h, g * 0.35);
        }
        break;
      }
      case "monster": {
        t.respawnT = t.boss ? 150 : 60;
        if (kh) {
          giveGold(kh, t.boss ? 300 : 120);
          for (const h of enemyHeroesNear(2, t, 1000)) if (h.team === kh.team) gainXp(h, t.boss ? 300 : 110);
          if (t.boss) {
            const mine = kh.team === 0;
            if (t.btype === "dragon") {
              for (const h of units) if (h.kind === "hero" && h.team === kh.team) {
                h.buffs = h.buffs.filter((b) => b.id !== "dragon");
                h.buffs.push({ id: "dragon", t: 90, atkMul: 1.25 });
              }
              showAnnounce(mine ? "Olov Ajdar yengildi!" : "Raqib Ajdarni oldi!", "Jamoa hujumi +25% (90 s)", mine ? "#ffb04a" : "#ff6b6b");
            } else {
              for (const h of units) if (h.kind === "hero" && h.team === kh.team) giveGold(h, 250);
              showAnnounce(mine ? "Tosh Golem yengildi!" : "Raqib Golemni oldi!", "Har bir qahramonga +250 oltin", mine ? "#ffd76b" : "#ff6b6b");
            }
          }
        }
        break;
      }
      case "tower": {
        const enemyTeam = 1 - t.team;
        for (const h of units) if (h.kind === "hero" && h.team === enemyTeam) giveGold(h, 200);
        showAnnounce(t.team === 1 ? "Raqib minorasi qulatildi!" : "Bizning minora quladi!", LANE_NAMES[t.lane] + " yo'lak", t.team === 1 ? "#6bd1ff" : "#ff6b6b");
        break;
      }
      case "core": {
        result = { win: t.team === 1, t: 0 };
        haptic("heavy");
        break;
      }
      default:
    }
  }

  function atkSpdMul(u) {
    let m = 1;
    for (const b of u.buffs) if (b.atkSpdMul) m *= b.atkSpdMul;
    return m;
  }
  function atkMul(u) {
    let m = 1;
    for (const b of u.buffs) if (b.atkMul) m *= b.atkMul;
    return m;
  }
  function speedOf(u) {
    if (u.stunT > 0) return 0;
    let s = u.speed;
    if (u.slowT > 0) s *= u.slowMul;
    for (const b of u.buffs) if (b.speedMul) s *= b.speedMul;
    if (u.kind === "hero" && u.recall > 0) s = 0;
    return s;
  }

  function inAttackRange(u, t, extra) {
    const r = u.range + u.r + t.r + (extra || 0);
    return dist2(u, t) <= r * r;
  }

  function doAttack(u, t) {
    if (u.atkTimer > 0 || u.stunT > 0) return false;
    u.face = Math.atan2(t.y - u.y, t.x - u.x);
    u.swing = 0.28;
    u.atkTimer = 1 / (u.atkSpd * atkSpdMul(u));
    let dmg = u.atk * atkMul(u);
    if (isStructure(u)) {
      if (t.kind === "minion") dmg = t.maxHp * 0.36;
      else if (t.kind === "hero") {
        u.chain = u.lastTarget === t ? Math.min(u.chain + 1, 4) : 0;
        dmg = (u.atk + time * 0.6) * (1 + u.chain * 0.25);
      }
      u.lastTarget = t;
      projs.push({ x: u.x, y: u.y - (u.kind === "core" ? 110 : 95), target: t, speed: 900, dmg, owner: u, team: u.team, homing: true, color: u.team === 0 ? "#7fd0ff" : "#ff8a7a", r: 13, style: "orb" });
      return true;
    }
    if (u.kind === "hero" && u.recall > 0) u.recall = 0;
    if (u.melee) {
      dealDamage(u, t, dmg, { basic: true });
      addFx({ kind: "slash", x: t.x, y: t.y, ang: u.face, dur: 0.2, color: u.kind === "hero" ? u.def.color : "#fff", size: u.kind === "monster" && u.boss ? 80 : 40 });
    } else {
      const col = u.kind === "hero" ? u.def.proj : u.team === 0 ? "#8fd3ff" : "#ff9c8f";
      projs.push({ x: u.x, y: u.y - 30, target: t, speed: 1000, dmg, owner: u, team: u.team, homing: true, color: col, r: u.kind === "hero" ? 8 : 6, style: u.kind === "hero" && u.def.weapon === "bow" ? "arrow" : "orb", basic: true });
    }
    return true;
  }

  function moveToward(u, x, y, stopAt) {
    const dx = x - u.x, dy = y - u.y;
    const d = Math.hypot(dx, dy);
    if (d <= (stopAt || 4)) { u.mvx = 0; u.mvy = 0; return true; }
    u.mvx = dx / d; u.mvy = dy / d;
    return false;
  }

  function chaseAttack(u, t) {
    if (inAttackRange(u, t)) {
      u.mvx = 0; u.mvy = 0;
      doAttack(u, t);
    } else {
      moveToward(u, t.x, t.y);
    }
  }

  /* ---------- Mahoratlar ---------- */
  function canTargetBySkill(u) {
    return !untargetable(u) && !isStructure(u);
  }
  function autoTarget(h, range, preferHero) {
    let best = null, bd = Infinity;
    for (const u of units) {
      if (!enemyOf(h, u) || !canTargetBySkill(u) || !u.vis[h.team]) continue;
      const d = dist(h, u);
      if (d > range) continue;
      const score = d + (u.kind === "hero" ? (preferHero ? -2000 : -400) : 0) - (u.kind === "hero" ? (1 - u.hp / u.maxHp) * 300 : 0);
      if (score < bd) { bd = score; best = u; }
    }
    return best;
  }
  function skillRange(sk) {
    return sk.range || sk.dist || sk.r || 200;
  }

  function castSkill(h, idx, aim) {
    const sk = h.def.skills[idx];
    if (h.dead || h.cds[idx] > 0 || h.stunT > 0 || h.dash || h.leap) return false;
    if (idx === 2 && h.level < 4) return false;
    const range = skillRange(sk);
    let target = aim && aim.unit ? aim.unit : null;
    if (!aim) {
      target = autoTarget(h, range + 60, true);
      aim = target ? { x: target.x, y: target.y } : { x: h.x + Math.cos(h.face) * range, y: h.y + Math.sin(h.face) * range };
    }
    if (sk.type === "blink" && !target) {
      // nishon nuqtasiga eng yaqin dushman
      let best = null, bd = Infinity;
      for (const u of units) {
        if (!enemyOf(h, u) || !canTargetBySkill(u) || !u.vis[h.team]) continue;
        if (dist(h, u) > range + 40) continue;
        const d = dist(u, aim) + (u.kind === "hero" ? -150 : 0);
        if (d < bd) { bd = d; best = u; }
      }
      target = best;
      if (!target) {
        if (h.isPlayer) addText(h.x, h.y - 80, "Nishon yo'q", "#ff9c9c", 16);
        return false;
      }
    }
    const ang = Math.atan2(aim.y - h.y, aim.x - h.x);
    h.face = ang;
    h.recall = 0;
    h.swing = 0.3;
    const power = 1 + h.skillPower;
    const dmg = (sk.dmg + h.atk * atkMul(h) * (sk.scale || 0)) * power;
    const cs = Math.cos(ang), sn = Math.sin(ang);
    switch (sk.type) {
      case "proj":
        projs.push({
          x: h.x + cs * 20, y: h.y + sn * 20 - 25, vx: cs * sk.speed, vy: sn * sk.speed, travel: 0, range: sk.range,
          r: sk.r, dmg, owner: h, team: h.team, pierce: !!sk.pierce, hit: new Set(), color: sk.color,
          style: sk.style, skill: true, stun: sk.stun, slow: sk.slow, slowT: sk.slowT,
        });
        break;
      case "dash":
        h.dash = { vx: cs, vy: sn, left: sk.dist, speed: 1300, dmg, r: sk.r, hit: new Set(), stun: sk.stun, color: sk.color };
        break;
      case "leap": {
        const d = Math.min(range, Math.hypot(aim.x - h.x, aim.y - h.y));
        h.leap = { sx: h.x, sy: h.y, ex: h.x + cs * d, ey: h.y + sn * d, t: 0, dur: 0.5, dmg, r: sk.r, stun: sk.stun, color: sk.color };
        break;
      }
      case "aoe": {
        let x = h.x, y = h.y;
        if (sk.at === "target") {
          const d = Math.min(range, Math.hypot(aim.x - h.x, aim.y - h.y));
          x = h.x + cs * d; y = h.y + sn * d;
        }
        areas.push({
          x, y, r: sk.r, delay: sk.delay || 0, t: 0, ticks: sk.ticks || 1, interval: sk.interval || 0,
          tickT: 0, done: 0, dmg: sk.ticks ? dmg : dmg, owner: h, team: h.team, stun: sk.stun,
          slow: sk.slow, slowT: sk.slowT, color: sk.color, follow: sk.at === "self" && sk.ticks ? h : null,
        });
        break;
      }
      case "buff": {
        const b = { id: "s" + idx, t: sk.dur, speedMul: sk.speedMul, atkSpdMul: sk.atkSpdMul, color: sk.color };
        h.buffs = h.buffs.filter((x) => x.id !== b.id);
        h.buffs.push(b);
        if (sk.shield) {
          h.shield = sk.shield + (sk.shieldScale ? h.atk * sk.shieldScale * 0.5 : 0) + (sk.hpShield ? h.maxHp * sk.hpShield : 0);
          h.shieldT = sk.dur;
        }
        if (sk.aoeR) {
          for (const u of units) {
            if (enemyOf(h, u) && canTargetBySkill(u) && dist(u, h) < sk.aoeR + u.r) {
              dealDamage(h, u, (sk.aoeDmg + h.atk * 0.3) * power, { skill: true });
            }
          }
          addFx({ kind: "ring", x: h.x, y: h.y, dur: 0.45, color: sk.color, size: sk.aoeR });
        }
        addFx({ kind: "buff", x: h.x, y: h.y, unit: h, dur: 0.7, color: sk.color });
        break;
      }
      case "blink": {
        const ba = Math.atan2(target.y - h.y, target.x - h.x);
        h.x = target.x + Math.cos(ba) * (target.r + 26);
        h.y = target.y + Math.sin(ba) * (target.r + 26);
        h.face = ba + Math.PI;
        let dd = dmg;
        if (sk.missing) dd += (target.maxHp - target.hp) * sk.missing;
        addFx({ kind: "blink", x: h.x, y: h.y, dur: 0.4, color: sk.color });
        addFx({ kind: "slash", x: target.x, y: target.y, ang: h.face, dur: 0.3, color: sk.color, size: 70 });
        dealDamage(h, target, dd, { skill: true });
        break;
      }
      default:
    }
    h.cds[idx] = sk.cd * (1 - h.cdr);
    return true;
  }

  function castFlash(h, dirx, diry) {
    if (h.dead || h.flashCd > 0 || h.stunT > 0 || h.leap) return false;
    let dx = dirx, dy = diry;
    if (!dx && !dy) { dx = Math.cos(h.face); dy = Math.sin(h.face); }
    const d = Math.hypot(dx, dy) || 1;
    dx /= d; dy /= d;
    addFx({ kind: "blink", x: h.x, y: h.y, dur: 0.4, color: "#fff6b0" });
    h.x = clamp(h.x + dx * 260, 60, MAP - 60);
    h.y = clamp(h.y + dy * 260, 60, MAP - 60);
    h.face = Math.atan2(dy, dx);
    h.recall = 0;
    addFx({ kind: "blink", x: h.x, y: h.y, dur: 0.4, color: "#fff6b0" });
    h.flashCd = 75;
    return true;
  }

  function startRecall(h) {
    if (h.dead || h.recall > 0 || h.stunT > 0) return;
    h.recall = 0.001;
  }

  function buyItem(h, id) {
    const it = ITEM[id];
    if (!it || h.items.length >= 6 || h.gold < it.cost) return false;
    if (it.unique && h.items.includes(id)) return false;
    h.gold -= it.cost;
    h.items.push(id);
    heroStats(h);
    if (h.isPlayer) { addText(h.x, h.y - 90, it.icon + " " + it.name, "#ffe27a", 17); haptic("medium"); }
    return true;
  }

  /* ================= Sun'iy intellekt ================= */
  const AI_LEVEL = [
    { react: 0.55, skillChance: 0.35, aggression: 0.75 },
    { react: 0.3, skillChance: 0.65, aggression: 1 },
    { react: 0.12, skillChance: 0.95, aggression: 1.2 },
  ];
  function aiCfg(h) {
    // ittifoqchilar doim o'rta darajada, raqiblar tanlangan darajada
    return h.team === 0 ? AI_LEVEL[1] : AI_LEVEL[difficulty];
  }

  function teamStructuresAlive(team, li) {
    return units.filter((u) => u.kind === "tower" && u.team === team && u.lane === li && !u.dead);
  }

  function unsafeTower(h, x, y) {
    // (x,y) nuqtasi xavfli dushman minorasi ostidami?
    for (const t of units) {
      if (!isStructure(t) || t.dead || t.team === h.team) continue;
      const rr = t.range + 70;
      if ((x - t.x) ** 2 + (y - t.y) ** 2 > rr * rr) continue;
      const tankers = units.some((m) => m.kind === "minion" && m.team === h.team && !m.dead && dist2(m, t) < (t.range - 20) ** 2);
      if (!tankers || t.target === h || t.forced === h) return t;
    }
    return null;
  }

  function laneFront(h, li) {
    let best = null, bp = -1;
    for (const m of units) {
      if (m.kind !== "minion" || m.dead || m.team !== h.team || m.lane !== li) continue;
      if (m.prog > bp) { bp = m.prog; best = m; }
    }
    return best;
  }

  function aiHero(h, dt) {
    const ai = h.ai;
    const cfg = aiCfg(h);
    ai.t -= dt;
    if (h.recall > 0) {
      if (enemyHeroesNear(h.team, h, 500).length) h.recall = 0;
      else { h.mvx = 0; h.mvy = 0; return; }
    }
    const hpR = h.hp / h.maxHp;
    const fountain = FOUNTAIN[h.team];
    const atFountain = dist(h, fountain) < 360;

    // xarid
    if (atFountain && h.buildIdx < h.def.build.length) {
      const id = h.def.build[h.buildIdx];
      if (h.gold >= ITEM[id].cost) { if (buyItem(h, id) || h.items.length >= 6) h.buildIdx++; }
    }

    if (ai.mode === "heal") {
      if (hpR > 0.92) ai.mode = "lane";
      else {
        if (!atFountain) {
          const threat = enemyHeroesNear(h.team, h, 700).length;
          if (!threat && dist(h, fountain) > 900 && h.recall <= 0 && h.stunT <= 0) startRecall(h);
          else moveToward(h, fountain.x, fountain.y);
        } else { h.mvx = 0; h.mvy = 0; }
        if (h.recall > 0) { h.mvx = 0; h.mvy = 0; }
        // qochayotganda ham yaqin dushmanga mahorat
        const near = autoTarget(h, 300, true);
        if (near && near.kind === "hero" && Math.random() < 0.02) castSkill(h, 1, null);
        return;
      }
    }
    if (hpR < 0.27 && !atFountain) { ai.mode = "heal"; return; }

    if (ai.t > 0 && ai.target && !ai.target.dead && ai.target.vis[h.team]) {
      // davom etish
    } else {
      ai.t = cfg.react + rand(0, 0.15);
      ai.target = null;
      ai.goal = null;
      const enemiesH = units.filter((u) => u.kind === "hero" && u.team !== h.team && !u.dead && u.vis[h.team] && dist2(u, h) < 820 * 820);
      const alliesH = units.filter((u) => u.kind === "hero" && u.team === h.team && !u.dead && dist2(u, h) < 820 * 820);
      const pow = (arr) => arr.reduce((s, u) => s + (u.hp / u.maxHp) * (0.6 + u.level * 0.08), 0);
      const my = pow(alliesH) * cfg.aggression, their = pow(enemiesH);
      let bestH = null, bs = Infinity;
      for (const e of enemiesH) {
        const sc = dist(h, e) * 0.6 + (e.hp / e.maxHp) * 500;
        if (sc < bs) { bs = sc; bestH = e; }
      }
      if (bestH && (my >= their * 0.85 || bestH.hp / bestH.maxHp < 0.3)) {
        const tw = unsafeTower(h, bestH.x, bestH.y);
        if (!tw || (bestH.hp / bestH.maxHp < 0.18 && hpR > 0.6)) ai.target = bestH;
      } else if (enemiesH.length && their > my * 1.3 && hpR < 0.65) {
        ai.mode = "retreat";
        ai.retreatT = 2.5;
      }
      if (!ai.target) {
        // ferma: minion/monstr/minora
        let best = null, bd = Infinity;
        const jungler = h.lane === -1 && time < 600;
        for (const u of units) {
          if (u.dead || u.team === h.team || u.kind === "hero" || !u.vis[h.team]) continue;
          if (u.kind === "monster" && !(jungler || (u.boss && alliesH.length >= 2 && time > 240) || dist2(u, h) < 350 * 350)) continue;
          if (u.kind === "monster" && u.boss && !(alliesH.length >= 2 || h.level >= 9)) continue;
          if (isStructure(u)) {
            if (isProtected(u)) continue;
            const tankers = units.some((m) => m.kind === "minion" && m.team === h.team && !m.dead && dist2(m, u) < (u.range - 20) ** 2);
            if (!tankers && !(enemiesH.length === 0 && hpR > 0.8 && u.hp / u.maxHp < 0.2)) continue;
          }
          const d = dist(h, u) + (u.kind === "monster" && jungler ? -300 : 0) + (isStructure(u) ? -150 : 0);
          if (d < bd && d < (jungler ? 1400 : 700)) { bd = d; best = u; }
        }
        if (best && !(unsafeTower(h, best.x, best.y) && !isStructure(best))) ai.target = best;
      }
    }

    if (ai.mode === "retreat") {
      ai.retreatT -= dt;
      if (ai.retreatT <= 0) ai.mode = "lane";
      const li = h.lane >= 0 ? h.lane : 1;
      const own = teamStructuresAlive(h.team, li).sort((a, b) => dist2(a, h) - dist2(b, h))[0] || CORE_POS[h.team];
      moveToward(h, own.x, own.y, 60);
      if (Math.random() < 0.03) {
        const e = autoTarget(h, 260, true);
        if (e && e.kind === "hero") castSkill(h, 0, null);
      }
      return;
    }

    const t = ai.target;
    if (t && !t.dead) {
      if (t.kind === "hero" || (t.kind === "minion" && Math.random() < 0.004) || (t.kind === "monster" && Math.random() < 0.01)) {
        for (let i = 2; i >= 0; i--) {
          if (h.cds[i] > 0 || (i === 2 && h.level < 4)) continue;
          if (t.kind !== "hero" && i === 2) continue;
          const sk = h.def.skills[i];
          const rng = skillRange(sk);
          if (sk.type === "buff") {
            if (dist(h, t) < h.range + 260 && Math.random() < cfg.skillChance * 0.1) castSkill(h, i, { x: t.x, y: t.y, unit: t });
            continue;
          }
          if (dist(h, t) > rng + (sk.type === "aoe" && sk.at === "self" ? 0 : 40)) continue;
          if (Math.random() > cfg.skillChance * 0.12) continue;
          const lead = sk.type === "proj" ? dist(h, t) / sk.speed : 0;
          const ax = t.x + t.mvx * speedOf(t) * lead, ay = t.y + t.mvy * speedOf(t) * lead;
          if (castSkill(h, i, { x: ax, y: ay, unit: sk.type === "blink" ? t : null })) break;
        }
      }
      if (!h.dash && !h.leap) chaseAttack(h, t);
      return;
    }

    // yo'lakka borish
    if (h.lane === -1) {
      // o'rmonchi: yaqin bo'sh ittifoqchi yo'lakka yordam
      const li = Math.floor(time / 40) % 3;
      laneMove(h, li);
    } else laneMove(h, h.lane);
  }

  function laneMove(h, li) {
    const front = laneFront(h, li);
    let goal;
    if (front) {
      const s = laneS(h.team, li, Math.max(0, front.prog - 140));
      goal = lanePoint(li, s);
    } else {
      const towers = teamStructuresAlive(h.team, li);
      let far = null, fp = -1;
      for (const t of towers) {
        const p = laneProgress(h.team, li, laneProj(li, t.x, t.y).s);
        if (p > fp) { fp = p; far = t; }
      }
      const s = laneS(h.team, li, Math.max(0, fp + 60));
      goal = far ? lanePoint(li, s) : CORE_POS[h.team];
    }
    const off = ((h.id * 37) % 80) - 40;
    goal = { x: goal.x + off, y: goal.y - off };
    if (unsafeTower(h, goal.x, goal.y)) {
      const tw = unsafeTower(h, goal.x, goal.y);
      const a = Math.atan2(h.y - tw.y, h.x - tw.x);
      goal = { x: tw.x + Math.cos(a) * (tw.range + 120), y: tw.y + Math.sin(a) * (tw.range + 120) };
    }
    moveToward(h, goal.x, goal.y, 30);
  }

  function aiMinion(m, dt) {
    m.retarget -= dt;
    const valid = (t) => t && !t.dead && !untargetable(t) && dist2(t, m) < 650 * 650 && !(isStructure(t) && isProtected(t));
    if (m.retarget <= 0 || !valid(m.target)) {
      m.retarget = 0.35 + Math.random() * 0.15;
      let best = null, bs = Infinity;
      for (const u of units) {
        if (u.team === m.team || u.team === 2 || u.dead || untargetable(u)) continue;
        const d = dist(m, u);
        if (d > 420) continue;
        if (isStructure(u) && isProtected(u)) continue;
        const sc = d + (u.kind === "hero" ? 160 : 0) + (isStructure(u) ? 60 : 0);
        if (sc < bs) { bs = sc; best = u; }
      }
      m.target = best;
    }
    if (m.target) { chaseAttack(m, m.target); return; }
    // yo'lak bo'ylab
    const lp = laneProj(m.lane, m.x, m.y);
    m.prog = laneProgress(m.team, m.lane, lp.s);
    const goal = lanePoint(m.lane, laneS(m.team, m.lane, m.prog + 120));
    moveToward(m, goal.x, goal.y);
  }

  function aiTower(t, dt) {
    t.forcedT -= dt;
    if (t.forcedT <= 0) t.forced = null;
    const inR = (u) => u && !u.dead && !untargetable(u) && u.team !== t.team && u.team !== 2 && dist2(u, t) <= (t.range + u.r) ** 2;
    if (t.forced && inR(t.forced)) t.target = t.forced;
    else if (!inR(t.target)) {
      let best = null, bs = Infinity;
      for (const u of units) {
        if (!inR(u) || isStructure(u)) continue;
        const sc = dist(t, u) + (u.kind === "hero" ? 400 : 0);
        if (sc < bs) { bs = sc; best = u; }
      }
      t.target = best;
    }
    if (t.target) doAttack(t, t.target);
    else t.chain = 0;
  }

  function aiMonster(mo, dt) {
    const home = mo.camp;
    const leash = mo.boss ? 520 : 430;
    if (mo.target && (mo.target.dead || untargetable(mo.target) || dist(home, mo.target) > leash + 150 || dist(home, mo) > leash)) {
      mo.target = null;
      mo.returning = true;
    }
    if (mo.returning) {
      mo.hp = Math.min(mo.maxHp, mo.hp + mo.maxHp * 0.25 * dt);
      if (moveToward(mo, home.x, home.y, 10)) mo.returning = false;
      return;
    }
    if (mo.target) chaseAttack(mo, mo.target);
    else {
      mo.mvx = 0; mo.mvy = 0;
      mo.hp = Math.min(mo.maxHp, mo.hp + mo.maxHp * 0.05 * dt);
      mo.face += dt * 0.3;
    }
  }

  /* ================= O'yinchi boshqaruvi ================= */
  const joy = { active: false, id: null, cx: 0, cy: 0, dx: 0, dy: 0, mag: 0 };
  const keys = new Set();
  let atkHold = false, atkHoldT = 0, playerTarget = null;
  const aiming = { active: false, id: null, idx: -1, ax: 0, ay: 0, mag: 0, valid: false, kind: "skill" };

  function playerControl(h, dt) {
    let mx = 0, my = 0;
    if (joy.active && joy.mag > 0.12) { mx = joy.dx; my = joy.dy; }
    let kx = 0, ky = 0;
    if (keys.has("KeyW") || keys.has("ArrowUp")) ky -= 1;
    if (keys.has("KeyS") || keys.has("ArrowDown")) ky += 1;
    if (keys.has("KeyA") || keys.has("ArrowLeft")) kx -= 1;
    if (keys.has("KeyD") || keys.has("ArrowRight")) kx += 1;
    if (kx || ky) { const d = Math.hypot(kx, ky); mx = kx / d; my = ky / d; }
    if (keys.has("Space") || keys.has("KeyJ")) atkHoldT = 0.25;

    if (h.recall > 0 && (mx || my)) h.recall = 0;
    if (mx || my) {
      h.mvx = mx; h.mvy = my;
      h.face = Math.atan2(my, mx);
      // harakatda ham yaqin nishonga urish
      if (atkHold || atkHoldT > 0) {
        const t = pickPlayerTarget(h, 0);
        if (t && inAttackRange(h, t)) doAttack(h, t);
      }
      return;
    }
    h.mvx = 0; h.mvy = 0;
    if (atkHold || atkHoldT > 0) {
      const t = pickPlayerTarget(h, 260);
      if (t) chaseAttack(h, t);
    }
  }

  function pickPlayerTarget(h, extra) {
    const valid = (u) => u && enemyOf(h, u) && !untargetable(u) && u.vis[0] && !(isStructure(u) && isProtected(u));
    if (valid(playerTarget) && dist(h, playerTarget) < h.range + h.r + playerTarget.r + extra + 80) return playerTarget;
    let best = null, bs = Infinity;
    const R = h.range + 140 + extra;
    for (const u of units) {
      if (!valid(u)) continue;
      const d = dist(h, u) - u.r;
      if (d > R) continue;
      const sc = d + (u.kind === "hero" ? -260 : 0) + (isStructure(u) ? 80 : 0);
      if (sc < bs) { bs = sc; best = u; }
    }
    playerTarget = best;
    return best;
  }

  /* ================= Yangilash ================= */
  function spawnWave() {
    waveNo++;
    const list = ["melee", "melee", "melee", "ranged"];
    if (waveNo % 3 === 0) list.push("siege");
    for (let team = 0; team < 2; team++) {
      for (let li = 0; li < 3; li++) {
        list.forEach((type, i) => {
          const m = mkMinion(team, li, type);
          m.spawnDelay = i * 0.55;
          m.prog = 40;
          units.push(m);
        });
      }
    }
  }

  function updateUnitsMovement(dt) {
    const movers = [];
    for (const u of units) {
      if (u.dead || isStructure(u)) continue;
      if (u.spawnDelay > 0) continue;
      movers.push(u);
      if (u.leap) continue;
      if (u.dash) {
        const step = Math.min(u.dash.left, u.dash.speed * dt);
        u.x += u.dash.vx * step; u.y += u.dash.vy * step;
        u.dash.left -= step;
        for (const e of units) {
          if (!enemyOf(u, e) || !canTargetBySkill(e) || u.dash.hit.has(e.id)) continue;
          if (dist(u, e) < u.dash.r + e.r) {
            u.dash.hit.add(e.id);
            dealDamage(u, e, u.dash.dmg, { skill: true, stun: u.dash.stun });
            addFx({ kind: "slash", x: e.x, y: e.y, ang: Math.atan2(u.dash.vy, u.dash.vx), dur: 0.25, color: u.dash.color, size: 60 });
          }
        }
        if (Math.random() < 0.6) addFx({ kind: "trail", x: u.x, y: u.y, dur: 0.3, color: u.dash.color });
        if (u.dash.left <= 0) u.dash = null;
        u.moving = true;
        continue;
      }
      const sp = speedOf(u);
      if (sp > 0 && (u.mvx || u.mvy)) {
        u.x += u.mvx * sp * dt;
        u.y += u.mvy * sp * dt;
        if (u.atkTimer <= 0 || u.kind !== "hero" || u.swing <= 0) u.face = Math.atan2(u.mvy, u.mvx);
        u.moving = true;
      } else u.moving = false;
    }
    // to'qnashuvlar
    for (let i = 0; i < movers.length; i++) {
      const a = movers[i];
      for (let j = i + 1; j < movers.length; j++) {
        const b = movers[j];
        if (a.leap || b.leap) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        const rr = (a.r + b.r) * 0.85;
        const d2 = dx * dx + dy * dy;
        if (d2 >= rr * rr || d2 === 0) continue;
        const d = Math.sqrt(d2), push = (rr - d) / 2;
        const nx = dx / d, ny = dy / d;
        const wa = a.kind === "monster" && a.boss ? 0.1 : 1, wb = b.kind === "monster" && b.boss ? 0.1 : 1;
        a.x -= nx * push * wa; a.y -= ny * push * wa;
        b.x += nx * push * wb; b.y += ny * push * wb;
      }
      for (const s of units) {
        if (!isStructure(s) || s.dead) continue;
        const dx = a.x - s.x, dy = a.y - s.y, rr = a.r + s.r * 0.8;
        const d2 = dx * dx + dy * dy;
        if (d2 < rr * rr && d2 > 0) { const d = Math.sqrt(d2); a.x = s.x + (dx / d) * rr; a.y = s.y + (dy / d) * rr; }
      }
      for (const t of TREES) {
        const dx = a.x - t.x, dy = a.y - t.y, rr = a.r * 0.6 + t.r * 0.75;
        if (Math.abs(dx) > rr || Math.abs(dy) > rr) continue;
        const d2 = dx * dx + dy * dy;
        if (d2 < rr * rr && d2 > 0) { const d = Math.sqrt(d2); a.x = t.x + (dx / d) * rr; a.y = t.y + (dy / d) * rr; }
      }
      a.x = clamp(a.x, 50, MAP - 50);
      a.y = clamp(a.y, 50, MAP - 50);
    }
  }

  function updateProjectiles(dt) {
    for (const p of projs) {
      if (p.dead) continue;
      if (p.homing) {
        const t = p.target;
        if (!t || t.dead || untargetable(t)) { p.dead = true; continue; }
        const ty = t.y - (t.kind === "hero" ? 30 : 15);
        const dx = t.x - p.x, dy = ty - p.y;
        const d = Math.hypot(dx, dy);
        const step = p.speed * dt;
        p.ang = Math.atan2(dy, dx);
        if (d <= step + 10) {
          dealDamage(p.owner, t, p.dmg, { basic: !!p.basic });
          addFx({ kind: "hit", x: t.x, y: ty, dur: 0.25, color: p.color, size: p.r * 3 });
          p.dead = true;
        } else { p.x += (dx / d) * step; p.y += (dy / d) * step; }
        continue;
      }
      const step = Math.hypot(p.vx, p.vy) * dt;
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.travel += step;
      p.ang = Math.atan2(p.vy, p.vx);
      if (p.style === "fire" && Math.random() < 0.8) addFx({ kind: "spark", x: p.x + rand(-8, 8), y: p.y + rand(-8, 8), dur: 0.35, color: "#ffb347" });
      if (p.style === "beam" && Math.random() < 0.9) addFx({ kind: "spark", x: p.x + rand(-30, 30), y: p.y + rand(-30, 30), dur: 0.45, color: "#f3d7ff" });
      for (const u of units) {
        if (!enemyOf(p.owner, u) || !canTargetBySkill(u) || p.hit.has(u.id)) continue;
        const hy = u.y - 20;
        if ((u.x - p.x) ** 2 + (hy - p.y) ** 2 < (p.r + u.r) ** 2) {
          p.hit.add(u.id);
          dealDamage(p.owner, u, p.dmg, { skill: true, stun: p.stun, slow: p.slow, slowT: p.slowT });
          addFx({ kind: "hit", x: u.x, y: hy, dur: 0.35, color: p.color, size: p.r * 2.5 });
          if (!p.pierce) { p.dead = true; break; }
        }
      }
      if (p.travel >= p.range) {
        p.dead = true;
        if (p.style === "fire") addFx({ kind: "hit", x: p.x, y: p.y, dur: 0.3, color: p.color, size: 50 });
      }
    }
    projs = projs.filter((p) => !p.dead);
  }

  function updateAreas(dt) {
    for (const a of areas) {
      a.t += dt;
      if (a.follow && !a.follow.dead) { a.x = a.follow.x; a.y = a.follow.y; }
      if (a.t < a.delay) continue;
      a.tickT -= dt;
      if (a.tickT <= 0 && a.done < a.ticks) {
        a.done++;
        a.tickT = a.interval;
        for (const u of units) {
          if (!enemyOf(a.owner, u) || !canTargetBySkill(u)) continue;
          if (dist(u, a) < a.r + u.r * 0.5) {
            dealDamage(a.owner, u, a.dmg, { skill: true, stun: a.stun, slow: a.slow, slowT: a.slowT });
          }
        }
        addFx({ kind: "ring", x: a.x, y: a.y, dur: 0.45, color: a.color, size: a.r });
        if (a.ticks > 1 && a.interval && !a.follow) {
          for (let i = 0; i < 5; i++) {
            const ang = rand(0, TAU), rr = rand(0, a.r);
            addFx({ kind: "rain", x: a.x + Math.cos(ang) * rr, y: a.y + Math.sin(ang) * rr, dur: 0.35, color: a.color });
          }
        }
      }
      if (a.done >= a.ticks) a.dead = true;
    }
    areas = areas.filter((a) => !a.dead);
  }

  function updateVisibility() {
    const sources = [[], []];
    for (const u of units) {
      if (u.dead || u.team === 2 || u.spawnDelay > 0) continue;
      const r = isStructure(u) ? 820 : u.kind === "hero" ? 760 : 560;
      sources[u.team].push({ x: u.x, y: u.y, r2: r * r });
    }
    // fontan atrofi doim ko'rinadi
    for (let team = 0; team < 2; team++) sources[team].push({ x: FOUNTAIN[team].x, y: FOUNTAIN[team].y, r2: 700 * 700 });
    for (const u of units) {
      for (let team = 0; team < 2; team++) {
        if (u.team === team) { u.vis[team] = true; continue; }
        if (isStructure(u)) { u.vis[team] = true; continue; }
        let v = false;
        for (const s of sources[team]) {
          const dx = u.x - s.x, dy = u.y - s.y;
          if (dx * dx + dy * dy < s.r2) { v = true; break; }
        }
        u.vis[team] = v;
      }
    }
  }

  function update(dt) {
    time += dt;
    // to'lqinlar
    if (time >= nextWave) { spawnWave(); nextWave += 30; }

    for (const u of units) {
      if (u.spawnDelay > 0) { u.spawnDelay -= dt; continue; }
      u.atkTimer -= dt;
      u.swing = Math.max(0, u.swing - dt);
      u.hitFlash = Math.max(0, u.hitFlash - dt);
      if (u.stunT > 0) u.stunT -= dt;
      if (u.slowT > 0) u.slowT -= dt;
      if (u.shieldT > 0) { u.shieldT -= dt; if (u.shieldT <= 0) u.shield = 0; }
      if (u.buffs.length) {
        for (const b of u.buffs) b.t -= dt;
        u.buffs = u.buffs.filter((b) => b.t > 0);
      }
      if (u.kind === "hero") updateHero(u, dt);
      else if (u.dead) {
        if (u.kind === "monster") {
          u.respawnT -= dt;
          if (u.respawnT <= 0) {
            Object.assign(u, mkMonster(u.camp, u.boss), { id: u.id });
          }
        }
        continue;
      } else if (u.kind === "minion") { if (u.stunT <= 0) aiMinion(u, dt); else { u.mvx = 0; u.mvy = 0; } }
      else if (isStructure(u)) aiTower(u, dt);
      else if (u.kind === "monster") { if (u.stunT <= 0) aiMonster(u, dt); else { u.mvx = 0; u.mvy = 0; } }
    }

    updateUnitsMovement(dt);
    updateProjectiles(dt);
    updateAreas(dt);
    units = units.filter((u) => !(u.dead && u.kind === "minion"));

    visTimer -= dt;
    if (visTimer <= 0) { visTimer = 0.15; updateVisibility(); }

    for (const f of fx) f.t += dt;
    fx = fx.filter((f) => f.t < f.dur);
    for (const t of texts) { t.t += dt; t.y += t.vy * dt; t.vy *= 0.94; }
    texts = texts.filter((t) => t.t < t.dur);
    for (const f of feed) f.t += dt;
    feed = feed.filter((f) => f.t < 6);
    if (announce) { announce.t += dt; if (announce.t > announce.dur) announce = null; }
    atkHoldT = Math.max(0, atkHoldT - dt);
  }

  function updateHero(h, dt) {
    for (let i = 0; i < 3; i++) if (h.cds[i] > 0) h.cds[i] -= dt;
    if (h.flashCd > 0) h.flashCd -= dt;
    if (h.multiT > 0) h.multiT -= dt;
    if (h.dead) {
      h.respawnT -= dt;
      if (h.respawnT <= 0) {
        h.dead = false;
        heroStats(h);
        h.hp = h.maxHp;
        placeAtFountain(h);
        h.ai.mode = "lane";
        h.ai.target = null;
        if (h.isPlayer) { cam.x = h.x; cam.y = h.y; }
      }
      return;
    }
    // passiv oltin, regen
    h.gold += 3.2 * dt; h.totalGold += 3.2 * dt;
    h.hp = Math.min(h.maxHp, h.hp + h.maxHp * 0.004 * dt);
    const f = FOUNTAIN[h.team];
    if (dist2(h, f) < 340 * 340) h.hp = Math.min(h.maxHp, h.hp + h.maxHp * 0.15 * dt);
    // dushman fontani
    const ef = FOUNTAIN[1 - h.team];
    if (dist2(h, ef) < 290 * 290) {
      h.hp -= h.maxHp * 0.3 * dt;
      if (h.hp <= 0) die(h, null);
      if (h.dead) return;
    }
    // sakrash
    if (h.leap) {
      const L = h.leap;
      L.t += dt;
      const k = Math.min(1, L.t / L.dur);
      h.x = L.sx + (L.ex - L.sx) * k;
      h.y = L.sy + (L.ey - L.sy) * k;
      h.z = Math.sin(k * Math.PI) * 120;
      if (k >= 1) {
        h.leap = null; h.z = 0;
        for (const u of units) {
          if (enemyOf(h, u) && canTargetBySkill(u) && dist(u, h) < L.r + u.r) {
            dealDamage(h, u, L.dmg, { skill: true, stun: L.stun });
          }
        }
        addFx({ kind: "quake", x: h.x, y: h.y, dur: 0.7, color: L.color, size: L.r });
        if (h.isPlayer) haptic("heavy");
      }
      return;
    }
    // uyga qaytish
    if (h.recall > 0) {
      h.recall += dt;
      if (h.recall >= 3) {
        h.recall = 0;
        placeAtFountain(h);
        h.ai.mode = "heal";
        if (h.isPlayer) { cam.x = h.x; cam.y = h.y; }
      }
    }
    if (h.stunT > 0) { h.mvx = 0; h.mvy = 0; return; }
    if (h.dash) return;
    if (h.isPlayer && !autoPlay) playerControl(h, dt);
    else aiHero(h, dt);
  }

  /* ================= Grafika: sprite'lar ================= */
  function mkCanvas(w, h) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    return c;
  }
  const grassPattern = (() => {
    const c = mkCanvas(256, 256), g = c.getContext("2d");
    g.fillStyle = "#3d7a35";
    g.fillRect(0, 0, 256, 256);
    let s = 7;
    const r = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
    for (let i = 0; i < 60; i++) {
      g.fillStyle = r() < 0.5 ? "rgba(30,70,25,0.25)" : "rgba(90,150,70,0.18)";
      g.beginPath();
      g.arc(r() * 256, r() * 256, 10 + r() * 30, 0, TAU);
      g.fill();
    }
    for (let i = 0; i < 420; i++) {
      const x = r() * 256, y = r() * 256;
      g.strokeStyle = r() < 0.5 ? "rgba(120,190,90,0.5)" : "rgba(35,85,30,0.6)";
      g.lineWidth = 1.4;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + (r() - 0.5) * 4, y - 4 - r() * 5);
      g.stroke();
    }
    for (let i = 0; i < 14; i++) {
      g.fillStyle = ["#ffe066", "#ff8fb1", "#ffffff"][i % 3];
      g.beginPath();
      g.arc(r() * 256, r() * 256, 1.8, 0, TAU);
      g.fill();
    }
    return c;
  })();
  const stonePattern = (() => {
    const c = mkCanvas(128, 128), g = c.getContext("2d");
    g.fillStyle = "#a99470";
    g.fillRect(0, 0, 128, 128);
    let s = 11;
    const r = () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
    for (let y = 0; y < 128; y += 32) {
      for (let x = (y / 32) % 2 ? -16 : 0; x < 128; x += 32) {
        const v = 150 + Math.floor(r() * 30);
        g.fillStyle = `rgb(${v + 20},${v + 5},${v - 30})`;
        g.fillRect(x + 1.5, y + 1.5, 29, 29);
        g.fillStyle = "rgba(255,255,255,0.08)";
        g.fillRect(x + 1.5, y + 1.5, 29, 4);
      }
    }
    return c;
  })();
  const TREE_SPRITES = [["#2f6b2a", "#4f9a3c", "#78c25a"], ["#24582c", "#3d8a45", "#62b366"], ["#3a6a24", "#6a9e36", "#a3cf55"]].map((cols) => {
    const c = mkCanvas(140, 170), g = c.getContext("2d");
    g.fillStyle = "rgba(0,0,0,0.3)";
    g.beginPath(); g.ellipse(70, 150, 50, 16, 0, 0, TAU); g.fill();
    g.fillStyle = "#5b3a1e";
    g.fillRect(62, 105, 16, 46);
    g.fillStyle = "#7a5230";
    g.fillRect(62, 105, 6, 46);
    const blobs = [[70, 70, 46], [42, 92, 32], [98, 92, 32], [70, 40, 32]];
    for (const [x, y, r] of blobs) {
      const gr = g.createRadialGradient(x - r * 0.3, y - r * 0.4, r * 0.1, x, y, r);
      gr.addColorStop(0, cols[2]); gr.addColorStop(0.6, cols[1]); gr.addColorStop(1, cols[0]);
      g.fillStyle = gr;
      g.beginPath(); g.arc(x, y, r, 0, TAU); g.fill();
    }
    return c;
  });

  let miniBg = null;
  const patterns = {};
  function buildMinimap(size) {
    const c = mkCanvas(size, size), g = c.getContext("2d");
    const k = size / MAP;
    g.fillStyle = "#2f5f2a"; g.fillRect(0, 0, size, size);
    g.strokeStyle = "#3f86b8"; g.lineWidth = 200 * k; g.lineCap = "round";
    g.beginPath(); g.moveTo(0, 0); g.lineTo(size, size); g.stroke();
    g.strokeStyle = "#b8a47b"; g.lineWidth = 140 * k;
    for (const ln of LANES) {
      g.beginPath();
      ln.pts.forEach((p, i) => (i ? g.lineTo(p.x * k, p.y * k) : g.moveTo(p.x * k, p.y * k)));
      g.stroke();
    }
    g.fillStyle = "rgba(60,140,255,0.5)"; g.beginPath(); g.arc(FOUNTAIN[0].x * k, FOUNTAIN[0].y * k, 420 * k, 0, TAU); g.fill();
    g.fillStyle = "rgba(255,70,70,0.5)"; g.beginPath(); g.arc(FOUNTAIN[1].x * k, FOUNTAIN[1].y * k, 420 * k, 0, TAU); g.fill();
    g.fillStyle = "#1d4019";
    for (const t of TREES) { g.beginPath(); g.arc(t.x * k, t.y * k, Math.max(1, t.r * k), 0, TAU); g.fill(); }
    return c;
  }

  /* ================= Grafika: chizish ================= */
  function teamColor(team, bright) {
    if (team === 0) return bright ? "#5cb8ff" : "#2a7fe0";
    if (team === 1) return bright ? "#ff6262" : "#d63a3a";
    return bright ? "#ffc04a" : "#d08a1a";
  }

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  function drawWeapon(c, def, s, swing) {
    const sw = swing > 0 ? Math.sin((swing / 0.28) * Math.PI) * 1.3 : 0;
    c.save();
    c.rotate(-0.5 + sw);
    switch (def.weapon) {
      case "sword": {
        const g = c.createLinearGradient(0, -3 * s, 0, 3 * s);
        g.addColorStop(0, "#ffffff"); g.addColorStop(1, "#9aa6b5");
        c.fillStyle = g;
        c.beginPath(); c.moveTo(8 * s, -3 * s); c.lineTo(44 * s, -2 * s); c.lineTo(50 * s, 0); c.lineTo(44 * s, 2 * s); c.lineTo(8 * s, 3 * s); c.fill();
        c.fillStyle = "#e0b040"; c.fillRect(4 * s, -7 * s, 5 * s, 14 * s);
        c.fillStyle = "#5a3418"; c.fillRect(-6 * s, -2.5 * s, 10 * s, 5 * s);
        break;
      }
      case "staff": {
        c.fillStyle = "#6b4426"; c.fillRect(-10 * s, -2.5 * s, 52 * s, 5 * s);
        const g = c.createRadialGradient(46 * s, 0, 1, 46 * s, 0, 14 * s);
        g.addColorStop(0, "#ffffff"); g.addColorStop(0.4, def.color); g.addColorStop(1, "rgba(163,92,255,0)");
        c.fillStyle = g; c.beginPath(); c.arc(46 * s, 0, 14 * s, 0, TAU); c.fill();
        break;
      }
      case "bow": {
        c.strokeStyle = "#7b4a22"; c.lineWidth = 4 * s;
        c.beginPath(); c.arc(4 * s, 0, 22 * s, -1.2, 1.2); c.stroke();
        c.strokeStyle = "#f2f2f2"; c.lineWidth = 1.2 * s;
        c.beginPath(); c.moveTo(4 * s + Math.cos(-1.2) * 22 * s, Math.sin(-1.2) * 22 * s);
        c.lineTo((sw > 0 ? -6 : 4) * s, 0);
        c.lineTo(4 * s + Math.cos(1.2) * 22 * s, Math.sin(1.2) * 22 * s); c.stroke();
        break;
      }
      case "dagger": {
        for (const o of [-8, 8]) {
          c.save(); c.translate(0, o * s);
          c.fillStyle = "#e6e9ef";
          c.beginPath(); c.moveTo(4 * s, -2 * s); c.lineTo(26 * s, 0); c.lineTo(4 * s, 2 * s); c.fill();
          c.fillStyle = def.color; c.fillRect(-4 * s, -2 * s, 8 * s, 4 * s);
          c.restore();
        }
        break;
      }
      case "shield": {
        c.fillStyle = "#5b4630"; c.fillRect(0, -3 * s, 38 * s, 6 * s);
        c.fillStyle = "#9aa6b5"; roundRect(c, 30 * s, -10 * s, 16 * s, 20 * s, 4 * s); c.fill();
        break;
      }
      default:
    }
    c.restore();
  }

  function drawHeroFigure(c, def, team, face, t, moving, swing, s, ring, flash) {
    c.save();
    c.fillStyle = "rgba(0,0,0,0.35)";
    c.beginPath(); c.ellipse(0, 0, 24 * s, 10 * s, 0, 0, TAU); c.fill();
    if (ring) {
      c.strokeStyle = ring; c.lineWidth = 3.5 * s;
      c.beginPath(); c.ellipse(0, 0, 30 * s, 13 * s, 0, 0, TAU); c.stroke();
    }
    const bob = moving ? Math.abs(Math.sin(t * 11)) * 3 * s : Math.sin(t * 2.2) * 1.2 * s;
    c.translate(0, -bob);
    const fx = Math.cos(face), fy = Math.sin(face);
    const flip = fx < 0 ? -1 : 1;
    // oyoqlar
    const lg = moving ? Math.sin(t * 11) * 5 * s : 0;
    c.fillStyle = "#2a2a36";
    c.fillRect(-8 * s, -12 * s + lg * 0.3, 6 * s, 12 * s - lg * 0.3);
    c.fillRect(2 * s, -12 * s - lg * 0.3, 6 * s, 12 * s + lg * 0.3);
    // plash
    if (fy < 0.3) {
      c.fillStyle = def.cape;
      c.beginPath();
      c.moveTo(-12 * s, -38 * s); c.lineTo(12 * s, -38 * s);
      c.lineTo(15 * s - fx * 6 * s, -6 * s + (moving ? Math.sin(t * 9) * 2 * s : 0)); c.lineTo(-15 * s - fx * 6 * s, -6 * s); c.closePath(); c.fill();
    }
    const weaponBehind = fy < -0.2;
    const wx = fx * 14 * s, wy = -24 * s + fy * 6 * s;
    if (weaponBehind) { c.save(); c.translate(wx, wy); c.rotate(face); drawWeapon(c, def, s, swing); c.restore(); }
    // tana
    const g = c.createLinearGradient(-14 * s, -42 * s, 14 * s, -10 * s);
    g.addColorStop(0, lighten(def.color, 40)); g.addColorStop(1, def.dark);
    c.fillStyle = flash ? "#ffffff" : g;
    roundRect(c, -14 * s, -42 * s, 28 * s, 32 * s, 10 * s); c.fill();
    c.fillStyle = "rgba(0,0,0,0.25)";
    c.fillRect(-14 * s, -20 * s, 28 * s, 4 * s);
    c.fillStyle = "#f2c94c";
    c.fillRect(-3 * s, -20 * s, 6 * s, 4 * s);
    // yelkalar
    c.fillStyle = def.dark;
    c.beginPath(); c.arc(-14 * s, -37 * s, 6 * s, 0, TAU); c.arc(14 * s, -37 * s, 6 * s, 0, TAU); c.fill();
    // bosh
    c.fillStyle = flash ? "#ffffff" : "#f1c9a5";
    c.beginPath(); c.arc(0, -52 * s, 11.5 * s, 0, TAU); c.fill();
    c.fillStyle = def.hair;
    c.beginPath(); c.arc(0, -55 * s, 12 * s, Math.PI * 1.05, Math.PI * 1.95); c.fill();
    if (fy < 0) { c.beginPath(); c.arc(0, -53 * s, 11.6 * s, Math.PI, TAU); c.fill(); }
    if (def.weapon === "shield" || def.weapon === "sword") {
      c.fillStyle = def.weapon === "shield" ? "#9aa6b5" : "#b0412a";
      c.beginPath(); c.arc(0, -55 * s, 12.5 * s, Math.PI, TAU); c.fill();
    }
    if (fy >= -0.2) {
      c.fillStyle = "#1a1a1a";
      c.beginPath(); c.arc(fx * 4 * s - 3.5 * s * flip * 0 - 3.5 * s, -51 * s + fy * 2 * s, 1.7 * s, 0, TAU);
      c.arc(fx * 4 * s + 3.5 * s, -51 * s + fy * 2 * s, 1.7 * s, 0, TAU); c.fill();
    }
    if (def.weapon === "shield") {
      c.save(); c.translate(-fx * 14 * s, -26 * s);
      c.fillStyle = "#5c6e86"; c.strokeStyle = "#d9e2ee"; c.lineWidth = 2 * s;
      c.beginPath(); c.ellipse(0, 0, 11 * s, 14 * s, 0, 0, TAU); c.fill(); c.stroke();
      c.fillStyle = teamColor(team, true); c.beginPath(); c.arc(0, 0, 4 * s, 0, TAU); c.fill();
      c.restore();
    }
    if (!weaponBehind) { c.save(); c.translate(wx, wy); c.rotate(face); drawWeapon(c, def, s, swing); c.restore(); }
    c.restore();
  }

  const lightenCache = new Map();
  function lighten(hex, amt) {
    const key = hex + amt;
    if (lightenCache.has(key)) return lightenCache.get(key);
    const n = parseInt(hex.slice(1), 16);
    const r = clamp((n >> 16) + amt, 0, 255), g = clamp(((n >> 8) & 255) + amt, 0, 255), b = clamp((n & 255) + amt, 0, 255);
    const v = `rgb(${r},${g},${b})`;
    lightenCache.set(key, v);
    return v;
  }

  function drawMinion(c, m) {
    const col = teamColor(m.team, false), br = teamColor(m.team, true);
    const s = m.mtype === "siege" ? 1.3 : 0.75;
    c.save(); c.translate(m.x, m.y);
    c.fillStyle = "rgba(0,0,0,0.3)";
    c.beginPath(); c.ellipse(0, 0, 20 * s, 8 * s, 0, 0, TAU); c.fill();
    if (m.mtype === "siege") {
      c.fillStyle = "#5b3a1e"; roundRect(c, -22, -30, 44, 24, 5); c.fill();
      c.fillStyle = col; roundRect(c, -18, -44, 36, 18, 5); c.fill();
      c.fillStyle = "#333";
      c.beginPath(); c.arc(-14, -6, 7, 0, TAU); c.arc(14, -6, 7, 0, TAU); c.fill();
      c.save(); c.translate(0, -40); c.rotate(m.face);
      c.fillStyle = "#555"; c.fillRect(0, -5, 30, 10); c.restore();
      if (m.hitFlash > 0) { c.fillStyle = "rgba(255,255,255,0.6)"; roundRect(c, -22, -44, 44, 38, 5); c.fill(); }
      c.restore();
      return;
    }
    const bob = m.moving ? Math.abs(Math.sin(time * 12 + m.id)) * 2 : 0;
    c.translate(0, -bob);
    c.fillStyle = "#2a2a36"; c.fillRect(-7 * s, -10 * s, 5 * s, 10 * s); c.fillRect(2 * s, -10 * s, 5 * s, 10 * s);
    const g = c.createLinearGradient(0, -36 * s, 0, -8 * s);
    g.addColorStop(0, br); g.addColorStop(1, col);
    c.fillStyle = m.hitFlash > 0 ? "#fff" : g;
    roundRect(c, -12 * s, -36 * s, 24 * s, 27 * s, 8 * s); c.fill();
    c.fillStyle = "#d9dde5";
    c.beginPath(); c.arc(0, -42 * s, 10 * s, 0, TAU); c.fill();
    c.fillStyle = col;
    c.beginPath(); c.arc(0, -44 * s, 10.5 * s, Math.PI, TAU); c.fill();
    c.save(); c.translate(Math.cos(m.face) * 10 * s, -24 * s); c.rotate(m.face + (m.swing > 0 ? Math.sin(m.swing * 11) : 0));
    if (m.mtype === "ranged") {
      c.fillStyle = "#6b4426"; c.fillRect(0, -2 * s, 26 * s, 4 * s);
      c.fillStyle = br; c.beginPath(); c.arc(28 * s, 0, 6 * s, 0, TAU); c.fill();
    } else {
      c.fillStyle = "#cfd6e0"; c.fillRect(0, -2 * s, 30 * s, 4 * s);
      c.beginPath(); c.moveTo(30 * s, -5 * s); c.lineTo(38 * s, 0); c.lineTo(30 * s, 5 * s); c.fill();
    }
    c.restore();
    c.restore();
  }

  function drawMonster(c, m) {
    c.save(); c.translate(m.x, m.y);
    const s = m.boss ? 1.9 : 1;
    c.fillStyle = "rgba(0,0,0,0.35)";
    c.beginPath(); c.ellipse(0, 0, 34 * s, 13 * s, 0, 0, TAU); c.fill();
    const breathe = Math.sin(time * 3 + m.id) * 2 * s;
    if (m.btype === "dragon") {
      const flap = Math.sin(time * 5) * 12;
      c.fillStyle = "#7a1f12";
      for (const sd of [-1, 1]) {
        c.beginPath(); c.moveTo(0, -48 * s);
        c.lineTo(sd * 70 * s, -90 * s - flap); c.lineTo(sd * 60 * s, -50 * s); c.lineTo(sd * 40 * s, -40 * s); c.closePath(); c.fill();
      }
      const g = c.createRadialGradient(-8 * s, -50 * s, 4, 0, -40 * s, 40 * s);
      g.addColorStop(0, "#ff9a3c"); g.addColorStop(1, "#a02a12");
      c.fillStyle = m.hitFlash > 0 ? "#fff" : g;
      c.beginPath(); c.ellipse(0, -36 * s - breathe, 32 * s, 28 * s, 0, 0, TAU); c.fill();
      c.beginPath(); c.ellipse(Math.cos(m.face) * 26 * s, -60 * s - breathe, 16 * s, 13 * s, 0, 0, TAU); c.fill();
      c.fillStyle = "#ffe36b";
      c.beginPath(); c.arc(Math.cos(m.face) * 26 * s - 5 * s, -63 * s - breathe, 3 * s, 0, TAU); c.arc(Math.cos(m.face) * 26 * s + 5 * s, -63 * s - breathe, 3 * s, 0, TAU); c.fill();
      c.fillStyle = "#3a0e08";
      c.beginPath(); c.moveTo(Math.cos(m.face) * 26 * s - 10 * s, -70 * s); c.lineTo(Math.cos(m.face) * 26 * s - 14 * s, -86 * s); c.lineTo(Math.cos(m.face) * 26 * s - 4 * s, -72 * s); c.fill();
      c.beginPath(); c.moveTo(Math.cos(m.face) * 26 * s + 10 * s, -70 * s); c.lineTo(Math.cos(m.face) * 26 * s + 14 * s, -86 * s); c.lineTo(Math.cos(m.face) * 26 * s + 4 * s, -72 * s); c.fill();
    } else {
      const base = m.btype === "golem" ? ["#9aa0a8", "#4d535c"] : ["#7f6a4a", "#3e2f1c"];
      const g = c.createRadialGradient(-8 * s, -46 * s, 4, 0, -36 * s, 40 * s);
      g.addColorStop(0, base[0]); g.addColorStop(1, base[1]);
      c.fillStyle = m.hitFlash > 0 ? "#fff" : g;
      c.beginPath(); c.ellipse(0, -30 * s - breathe, 30 * s, 26 * s, 0, 0, TAU); c.fill();
      // qo'llar
      c.beginPath(); c.arc(-30 * s, -22 * s, 11 * s, 0, TAU); c.arc(30 * s, -22 * s, 11 * s, 0, TAU); c.fill();
      if (m.btype === "golem") {
        c.strokeStyle = "#5ff0ff"; c.lineWidth = 2 * s;
        c.beginPath(); c.moveTo(-12 * s, -40 * s); c.lineTo(-2 * s, -28 * s); c.lineTo(10 * s, -38 * s); c.stroke();
      } else {
        c.fillStyle = "#e8e0d0";
        c.beginPath(); c.moveTo(-16 * s, -48 * s); c.lineTo(-24 * s, -66 * s); c.lineTo(-8 * s, -52 * s); c.fill();
        c.beginPath(); c.moveTo(16 * s, -48 * s); c.lineTo(24 * s, -66 * s); c.lineTo(8 * s, -52 * s); c.fill();
      }
      c.fillStyle = m.btype === "golem" ? "#5ff0ff" : "#ffde4a";
      c.beginPath(); c.arc(-9 * s, -36 * s - breathe, 4 * s, 0, TAU); c.arc(9 * s, -36 * s - breathe, 4 * s, 0, TAU); c.fill();
    }
    c.restore();
  }

  function drawTower(c, t) {
    c.save(); c.translate(t.x, t.y);
    const col = teamColor(t.team, false), br = teamColor(t.team, true);
    if (t.dead) {
      c.fillStyle = "#5d5a55";
      for (let i = 0; i < 6; i++) { c.beginPath(); c.arc(Math.cos(i * 1.7) * 26, Math.sin(i * 2.3) * 10 - 6, 10 + (i % 3) * 4, 0, TAU); c.fill(); }
      c.restore();
      return;
    }
    const big = t.kind === "core";
    const s = big ? 1.5 : 1;
    c.fillStyle = "rgba(0,0,0,0.35)";
    c.beginPath(); c.ellipse(0, 0, 48 * s, 18 * s, 0, 0, TAU); c.fill();
    // poydevor
    c.fillStyle = "#6f6a62";
    c.beginPath(); c.ellipse(0, -4 * s, 44 * s, 16 * s, 0, 0, TAU); c.fill();
    c.fillStyle = "#8d877d";
    c.beginPath(); c.ellipse(0, -10 * s, 40 * s, 14 * s, 0, 0, TAU); c.fill();
    // ustun
    const g = c.createLinearGradient(-22 * s, 0, 22 * s, 0);
    g.addColorStop(0, "#5c5850"); g.addColorStop(0.45, "#c9c2b4"); g.addColorStop(1, "#56524a");
    c.fillStyle = t.hitFlash > 0 ? "#fff" : g;
    c.beginPath();
    c.moveTo(-24 * s, -12 * s); c.lineTo(-16 * s, -82 * s); c.lineTo(16 * s, -82 * s); c.lineTo(24 * s, -12 * s); c.closePath(); c.fill();
    c.fillStyle = col;
    c.fillRect(-20 * s, -46 * s, 40 * s, 7 * s);
    c.fillStyle = "#4b473f";
    c.beginPath(); c.ellipse(0, -84 * s, 22 * s, 8 * s, 0, 0, TAU); c.fill();
    // kristal
    const fl = Math.sin(time * 2 + t.id) * 5;
    const cy = -112 * s + fl;
    const glow = c.createRadialGradient(0, cy, 2, 0, cy, 40 * s);
    glow.addColorStop(0, br); glow.addColorStop(1, "rgba(0,0,0,0)");
    c.globalAlpha = 0.55; c.fillStyle = glow; c.beginPath(); c.arc(0, cy, 40 * s, 0, TAU); c.fill(); c.globalAlpha = 1;
    const cg = c.createLinearGradient(-12 * s, cy - 22 * s, 12 * s, cy + 22 * s);
    cg.addColorStop(0, "#ffffff"); cg.addColorStop(0.4, br); cg.addColorStop(1, col);
    c.fillStyle = cg;
    c.beginPath(); c.moveTo(0, cy - 24 * s); c.lineTo(13 * s, cy); c.lineTo(0, cy + 24 * s); c.lineTo(-13 * s, cy); c.closePath(); c.fill();
    if (big) {
      for (let i = 0; i < 4; i++) {
        const a = time * 1.6 + (i * TAU) / 4;
        c.fillStyle = br;
        c.beginPath(); c.arc(Math.cos(a) * 46, cy + Math.sin(a) * 14, 6, 0, TAU); c.fill();
      }
    }
    c.restore();
    // hujum radiusi (o'yinchi yaqin bo'lsa)
    if (player && !player.dead && t.team !== player.team && dist(player, t) < t.range + 220) {
      c.save();
      c.strokeStyle = t.target === player ? "rgba(255,60,60,0.8)" : "rgba(255,120,120,0.35)";
      c.lineWidth = 4; c.setLineDash([16, 12]);
      c.beginPath(); c.arc(t.x, t.y, t.range, 0, TAU); c.stroke();
      c.restore();
    }
  }

  function drawTree(c, t) {
    const sp = TREE_SPRITES[t.v];
    const k = t.r / 40;
    c.drawImage(sp, t.x - 70 * k, t.y - 150 * k, 140 * k, 170 * k);
  }

  function drawBar(c, x, y, w, h, ratio, color, shieldRatio) {
    c.fillStyle = "rgba(0,0,0,0.7)";
    c.fillRect(x - w / 2 - 1.5, y - 1.5, w + 3, h + 3);
    c.fillStyle = "#3a1414";
    c.fillRect(x - w / 2, y, w, h);
    c.fillStyle = color;
    c.fillRect(x - w / 2, y, w * clamp(ratio, 0, 1), h);
    if (shieldRatio > 0) {
      c.fillStyle = "rgba(255,255,255,0.75)";
      c.fillRect(x - w / 2 + w * clamp(ratio, 0, 1), y, w * Math.min(shieldRatio, 1 - clamp(ratio, 0, 1)), h);
    }
  }

  function drawWorld() {
    const z = cam.zoom;
    ctx.setTransform(DPR * z, 0, 0, DPR * z, DPR * (W / 2 - cam.x * z), DPR * (H / 2 - cam.y * z));
    const vw = W / z, vh = H / z;
    const vx0 = cam.x - vw / 2, vy0 = cam.y - vh / 2, vx1 = vx0 + vw, vy1 = vy0 + vh;
    const inView = (x, y, m) => x > vx0 - m && x < vx1 + m && y > vy0 - m && y < vy1 + m;

    // tashqi qorong'u o'rmon
    ctx.fillStyle = "#14280f";
    ctx.fillRect(vx0 - 10, vy0 - 10, vw + 20, vh + 20);
    // o't
    ctx.fillStyle = patterns.grass || (patterns.grass = ctx.createPattern(grassPattern, "repeat"));
    ctx.fillRect(Math.max(0, vx0), Math.max(0, vy0), Math.min(MAP, vx1) - Math.max(0, vx0), Math.min(MAP, vy1) - Math.max(0, vy0));

    // daryo
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.strokeStyle = "#7a6a45"; ctx.lineWidth = 290;
    ctx.beginPath(); ctx.moveTo(RIVER[0].x, RIVER[0].y); ctx.lineTo(RIVER[1].x, RIVER[1].y); ctx.stroke();
    ctx.strokeStyle = "#2b6f9f"; ctx.lineWidth = 250;
    ctx.stroke();
    ctx.strokeStyle = "#3f93c9"; ctx.lineWidth = 200;
    ctx.stroke();
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.18)"; ctx.lineWidth = 5; ctx.setLineDash([60, 90]);
    for (const o of [-60, 0, 60]) {
      ctx.lineDashOffset = -time * 50 - o * 2;
      ctx.beginPath(); ctx.moveTo(RIVER[0].x + o, RIVER[0].y - o); ctx.lineTo(RIVER[1].x + o, RIVER[1].y - o); ctx.stroke();
    }
    ctx.restore();

    // bazalar
    for (let team = 0; team < 2; team++) {
      const f = FOUNTAIN[team];
      const g = ctx.createRadialGradient(f.x, f.y, 40, f.x, f.y, 600);
      g.addColorStop(0, team === 0 ? "rgba(90,160,255,0.55)" : "rgba(255,90,90,0.55)");
      g.addColorStop(0.7, "rgba(160,150,130,0.6)");
      g.addColorStop(1, "rgba(160,150,130,0)");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(f.x, f.y, 600, 0, TAU); ctx.fill();
      // fontan
      ctx.fillStyle = "#8d877d";
      ctx.beginPath(); ctx.arc(f.x, f.y, 95, 0, TAU); ctx.fill();
      ctx.fillStyle = team === 0 ? "#57b6ff" : "#ff6b6b";
      ctx.beginPath(); ctx.arc(f.x, f.y, 72 + Math.sin(time * 3) * 4, 0, TAU); ctx.fill();
      ctx.fillStyle = "rgba(255,255,255,0.5)";
      ctx.beginPath(); ctx.arc(f.x - 18, f.y - 18, 18, 0, TAU); ctx.fill();
    }

    // yo'laklar
    for (const ln of LANES) {
      ctx.beginPath();
      ln.pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.strokeStyle = "#5d4c30"; ctx.lineWidth = 196; ctx.stroke();
      ctx.strokeStyle = patterns.stone || (patterns.stone = ctx.createPattern(stonePattern, "repeat")); ctx.lineWidth = 176; ctx.stroke();
      ctx.strokeStyle = "rgba(255,240,200,0.12)"; ctx.lineWidth = 40; ctx.stroke();
    }

    // o'rmon lagerlari
    for (const cp of CAMPS.concat(BOSSES)) {
      if (!inView(cp.x, cp.y, 200)) continue;
      const big = !!cp.type;
      ctx.fillStyle = "rgba(110,85,50,0.55)";
      ctx.beginPath(); ctx.ellipse(cp.x, cp.y, big ? 170 : 95, big ? 120 : 65, 0, 0, TAU); ctx.fill();
      if (big) {
        ctx.strokeStyle = "rgba(255,210,120,0.35)"; ctx.lineWidth = 6;
        ctx.beginPath(); ctx.ellipse(cp.x, cp.y, 150, 105, 0, 0, TAU); ctx.stroke();
      }
    }

    // zonalar (ogohlantirish)
    for (const a of areas) {
      if (!inView(a.x, a.y, a.r)) continue;
      const k = a.delay > 0 ? clamp(a.t / a.delay, 0, 1) : 1;
      ctx.save();
      ctx.globalAlpha = a.t < a.delay ? 0.35 : 0.22;
      ctx.fillStyle = a.color;
      ctx.beginPath(); ctx.arc(a.x, a.y, a.r * (a.t < a.delay ? k : 1), 0, TAU); ctx.fill();
      ctx.globalAlpha = 0.85; ctx.strokeStyle = a.color; ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(a.x, a.y, a.r, 0, TAU); ctx.stroke();
      if (a.follow) {
        ctx.globalAlpha = 0.6; ctx.lineWidth = 8;
        for (let i = 0; i < 3; i++) {
          const s0 = time * 9 + (i * TAU) / 3;
          ctx.beginPath(); ctx.arc(a.x, a.y, a.r * 0.75, s0, s0 + 1); ctx.stroke();
        }
      }
      ctx.restore();
    }

    // nishon ko'rsatkichi
    drawAimIndicator();

    // ob'ektlar (y bo'yicha saralangan)
    const drawables = [];
    for (const t of TREES) if (inView(t.x, t.y, 120)) drawables.push({ y: t.y, k: 0, o: t });
    for (const u of units) {
      if (!inView(u.x, u.y, 160)) continue;
      if (u.kind === "minion" && u.spawnDelay > 0) continue;
      if (u.team !== 0 && !u.vis[0] && !isStructure(u)) continue;
      if (u.dead && !isStructure(u)) continue;
      drawables.push({ y: u.y, k: 1, o: u });
    }
    drawables.sort((a, b) => a.y - b.y);
    for (const d of drawables) {
      if (d.k === 0) { drawTree(ctx, d.o); continue; }
      const u = d.o;
      if (u.kind === "hero") {
        ctx.save();
        ctx.translate(u.x, u.y - (u.z || 0));
        if (u.z) { ctx.fillStyle = "rgba(0,0,0,0.25)"; ctx.beginPath(); ctx.ellipse(0, u.z, 22, 9, 0, 0, TAU); ctx.fill(); }
        const ring = u.isPlayer ? "#7dff7a" : teamColor(u.team, true);
        drawHeroFigure(ctx, u.def, u.team, u.face, time + u.id, u.moving, u.swing, 1, ring, u.hitFlash > 0.06);
        if (u.shield > 0) {
          ctx.strokeStyle = "rgba(200,235,255,0.7)"; ctx.lineWidth = 3;
          ctx.beginPath(); ctx.arc(0, -32, 36, 0, TAU); ctx.stroke();
        }
        if (u.stunT > 0) {
          for (let i = 0; i < 3; i++) {
            const a = time * 6 + (i * TAU) / 3;
            ctx.fillStyle = "#ffe36b";
            ctx.beginPath(); ctx.arc(Math.cos(a) * 16, -72 + Math.sin(a) * 5, 4, 0, TAU); ctx.fill();
          }
        }
        for (const b of u.buffs) {
          if (b.id === "dragon") {
            ctx.fillStyle = "rgba(255,140,40,0.25)";
            ctx.beginPath(); ctx.ellipse(0, 0, 34, 14, 0, 0, TAU); ctx.fill();
          }
        }
        if (u.recall > 0) {
          ctx.strokeStyle = teamColor(u.team, true); ctx.lineWidth = 4;
          ctx.beginPath(); ctx.ellipse(0, 0, 44, 18, 0, -Math.PI / 2, -Math.PI / 2 + TAU * (u.recall / 3)); ctx.stroke();
          ctx.globalAlpha = 0.25; ctx.fillStyle = teamColor(u.team, true);
          ctx.fillRect(-26, -90 * (u.recall / 3) - 10, 52, 90 * (u.recall / 3) + 10);
          ctx.globalAlpha = 1;
        }
        ctx.restore();
      } else if (u.kind === "minion") drawMinion(ctx, u);
      else if (u.kind === "monster") drawMonster(ctx, u);
      else drawTower(ctx, u);
    }

    // snaryadlar
    for (const p of projs) {
      if (!inView(p.x, p.y, 100)) continue;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.ang || 0);
      if (p.style === "arrow") {
        ctx.strokeStyle = p.color; ctx.lineWidth = p.skill ? 6 : 3;
        ctx.beginPath(); ctx.moveTo(-(p.skill ? 40 : 22), 0); ctx.lineTo(8, 0); ctx.stroke();
        ctx.fillStyle = "#fff";
        ctx.beginPath(); ctx.moveTo(14, 0); ctx.lineTo(4, -5); ctx.lineTo(4, 5); ctx.fill();
        if (p.skill) {
          ctx.globalAlpha = 0.35; ctx.fillStyle = p.color;
          ctx.beginPath(); ctx.ellipse(-20, 0, 40, p.r * 0.7, 0, 0, TAU); ctx.fill();
        }
      } else if (p.style === "beam") {
        const g = ctx.createRadialGradient(0, 0, 4, 0, 0, p.r * 1.4);
        g.addColorStop(0, "#ffffff"); g.addColorStop(0.5, p.color); g.addColorStop(1, "rgba(200,120,255,0)");
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.ellipse(-20, 0, p.r * 2, p.r * 1.3, 0, 0, TAU); ctx.fill();
      } else {
        const r = p.r * (p.style === "fire" ? 1.5 : 1.6);
        const g = ctx.createRadialGradient(0, 0, 1, 0, 0, r);
        g.addColorStop(0, "#ffffff"); g.addColorStop(0.4, p.color); g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU); ctx.fill();
        if (p.style === "fire") {
          ctx.globalAlpha = 0.5;
          ctx.beginPath(); ctx.ellipse(-r * 0.9, 0, r * 1.2, r * 0.6, 0, 0, TAU); ctx.fill();
        }
      }
      ctx.restore();
    }

    // effektlar
    for (const f of fx) {
      if (!inView(f.x, f.y, 300)) continue;
      const k = f.t / f.dur;
      ctx.save();
      ctx.globalAlpha = 1 - k;
      switch (f.kind) {
        case "slash":
          ctx.translate(f.x, f.y - 25); ctx.rotate(f.ang);
          ctx.strokeStyle = f.color; ctx.lineWidth = 6 * (1 - k) + 2;
          ctx.beginPath(); ctx.arc(0, 0, f.size * (0.6 + k * 0.5), -1, 1); ctx.stroke();
          break;
        case "hit": {
          const g = ctx.createRadialGradient(f.x, f.y, 1, f.x, f.y, f.size * (0.6 + k));
          g.addColorStop(0, "#ffffff"); g.addColorStop(0.4, f.color); g.addColorStop(1, "rgba(0,0,0,0)");
          ctx.fillStyle = g; ctx.beginPath(); ctx.arc(f.x, f.y, f.size * (0.6 + k), 0, TAU); ctx.fill();
          break;
        }
        case "burst":
          for (let i = 0; i < 10; i++) {
            const a = (i * TAU) / 10 + f.x;
            ctx.fillStyle = f.color;
            ctx.beginPath(); ctx.arc(f.x + Math.cos(a) * f.size * k, f.y - 20 + Math.sin(a) * f.size * k * 0.6, 6 * (1 - k) + 2, 0, TAU); ctx.fill();
          }
          break;
        case "ring":
          ctx.strokeStyle = f.color; ctx.lineWidth = 10 * (1 - k) + 2;
          ctx.beginPath(); ctx.arc(f.x, f.y, f.size * (0.4 + k * 0.6), 0, TAU); ctx.stroke();
          break;
        case "quake":
          ctx.strokeStyle = f.color; ctx.lineWidth = 14 * (1 - k) + 2;
          ctx.beginPath(); ctx.ellipse(f.x, f.y, f.size * (0.3 + k), f.size * (0.3 + k) * 0.55, 0, 0, TAU); ctx.stroke();
          ctx.fillStyle = "#6b4d2a";
          for (let i = 0; i < 8; i++) {
            const a = (i * TAU) / 8;
            ctx.beginPath(); ctx.arc(f.x + Math.cos(a) * f.size * 0.6 * k, f.y + Math.sin(a) * f.size * 0.35 * k - 30 * Math.sin(k * Math.PI), 8, 0, TAU); ctx.fill();
          }
          break;
        case "blink": case "buff": {
          const x = f.unit ? f.unit.x : f.x, y = f.unit ? f.unit.y : f.y;
          ctx.strokeStyle = f.color; ctx.lineWidth = 4;
          for (let i = 0; i < 3; i++) {
            ctx.beginPath(); ctx.ellipse(x, y - i * 25 * k, 30 + i * 6, 12 + i * 2, 0, 0, TAU); ctx.stroke();
          }
          break;
        }
        case "levelup": {
          const x = f.unit.x, y = f.unit.y;
          ctx.fillStyle = "rgba(255,230,120,0.6)";
          ctx.fillRect(x - 28, y - 110 * k - 10, 56, 110 * k);
          ctx.strokeStyle = "#ffe36b"; ctx.lineWidth = 4;
          ctx.beginPath(); ctx.ellipse(x, y, 40 * (0.5 + k), 16 * (0.5 + k), 0, 0, TAU); ctx.stroke();
          break;
        }
        case "spark":
          ctx.fillStyle = f.color;
          ctx.beginPath(); ctx.arc(f.x, f.y - k * 20, 5 * (1 - k) + 1, 0, TAU); ctx.fill();
          break;
        case "trail":
          ctx.fillStyle = f.color;
          ctx.globalAlpha = 0.4 * (1 - k);
          ctx.beginPath(); ctx.ellipse(f.x, f.y - 25, 20, 30, 0, 0, TAU); ctx.fill();
          break;
        case "rain":
          ctx.strokeStyle = f.color; ctx.lineWidth = 3;
          ctx.beginPath(); ctx.moveTo(f.x - 20 + 20 * k, f.y - 120 + 120 * k); ctx.lineTo(f.x - 10 + 20 * k, f.y - 90 + 120 * k); ctx.stroke();
          break;
        default:
      }
      ctx.restore();
    }

    // jon chiziqlari
    for (const d of drawables) {
      if (d.k === 0) continue;
      const u = d.o;
      if (u.dead) continue;
      if (u.kind === "hero") {
        const y = u.y - 92 - (u.z || 0);
        const col = u.isPlayer ? "#6dff6a" : u.team === 0 ? "#4aa8ff" : "#ff4a4a";
        drawBar(ctx, u.x, y, 78, 9, u.hp / u.maxHp, col, u.shield / u.maxHp);
        // segmentlar
        ctx.fillStyle = "rgba(0,0,0,0.5)";
        const seg = Math.floor(u.maxHp / 500);
        for (let i = 1; i <= seg; i++) ctx.fillRect(u.x - 39 + (78 * i * 500) / u.maxHp, y, 1, 9);
        ctx.fillStyle = "rgba(0,0,0,0.75)";
        ctx.beginPath(); ctx.arc(u.x - 49, y + 4.5, 10, 0, TAU); ctx.fill();
        ctx.fillStyle = "#fff"; ctx.font = "bold 12px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(String(u.level), u.x - 49, y + 5);
        ctx.font = "bold 13px sans-serif";
        ctx.fillStyle = "rgba(0,0,0,0.7)";
        ctx.fillText(u.name, u.x + 1, y - 10);
        ctx.fillStyle = u.isPlayer ? "#b8ffb0" : u.team === 0 ? "#cfe7ff" : "#ffd0d0";
        ctx.fillText(u.name, u.x, y - 11);
      } else if (u.kind === "minion") {
        if (u.hp < u.maxHp) drawBar(ctx, u.x, u.y - (u.mtype === "siege" ? 60 : 45), 36, 4, u.hp / u.maxHp, u.team === 0 ? "#4aa8ff" : "#ff4a4a", 0);
      } else if (u.kind === "monster") {
        if (u.hp < u.maxHp || u.boss) drawBar(ctx, u.x, u.y - (u.boss ? 150 : 80), u.boss ? 120 : 60, u.boss ? 8 : 5, u.hp / u.maxHp, "#ffb340", 0);
        if (u.boss) {
          ctx.font = "bold 14px sans-serif"; ctx.textAlign = "center"; ctx.fillStyle = "#ffe0a0";
          ctx.fillText(u.name, u.x, u.y - 162);
        }
      } else if (isStructure(u)) {
        const y = u.y - (u.kind === "core" ? 210 : 150);
        drawBar(ctx, u.x, y, u.kind === "core" ? 130 : 96, 8, u.hp / u.maxHp, u.team === 0 ? "#4aa8ff" : "#ff4a4a", 0);
        if (isProtected(u)) {
          ctx.font = "16px sans-serif"; ctx.textAlign = "center"; ctx.fillText("🔒", u.x, y - 12);
        }
      }
    }

    // suzuvchi matnlar
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    for (const t of texts) {
      if (!inView(t.x, t.y, 100)) continue;
      const k = t.t / t.dur;
      ctx.globalAlpha = 1 - k * k;
      ctx.font = `900 ${t.size * (k < 0.15 ? 1 + (0.15 - k) * 3 : 1)}px sans-serif`;
      ctx.lineWidth = 4; ctx.strokeStyle = "rgba(0,0,0,0.8)";
      ctx.strokeText(t.s, t.x, t.y);
      ctx.fillStyle = t.color;
      ctx.fillText(t.s, t.x, t.y);
    }
    ctx.globalAlpha = 1;
  }

  function drawAimIndicator() {
    if (!aiming.active || !player || player.dead) return;
    const h = player;
    ctx.save();
    if (aiming.kind === "flash") {
      ctx.strokeStyle = "rgba(255,246,176,0.8)"; ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(h.x, h.y, 260, 0, TAU); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(h.x, h.y); ctx.lineTo(h.x + aiming.ax * 260, h.y + aiming.ay * 260); ctx.stroke();
      ctx.restore();
      return;
    }
    const sk = h.def.skills[aiming.idx];
    const range = skillRange(sk);
    ctx.fillStyle = "rgba(120,200,255,0.10)";
    ctx.strokeStyle = "rgba(160,220,255,0.6)"; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(h.x, h.y, range, 0, TAU); ctx.fill(); ctx.stroke();
    if (!aiming.valid) { ctx.restore(); return; }
    const ang = Math.atan2(aiming.ay, aiming.ax);
    if (sk.type === "proj" || sk.type === "dash") {
      const w = sk.type === "proj" ? sk.r * 2 : sk.r * 1.2;
      ctx.translate(h.x, h.y); ctx.rotate(ang);
      ctx.fillStyle = "rgba(255,230,120,0.35)";
      ctx.fillRect(0, -w / 2, range, w);
      ctx.strokeStyle = "rgba(255,240,170,0.9)";
      ctx.strokeRect(0, -w / 2, range, w);
    } else if (sk.type === "aoe" && sk.at === "self") {
      ctx.fillStyle = "rgba(255,230,120,0.3)";
      ctx.beginPath(); ctx.arc(h.x, h.y, sk.r, 0, TAU); ctx.fill();
    } else {
      const d = range * aiming.mag;
      const x = h.x + Math.cos(ang) * d, y = h.y + Math.sin(ang) * d;
      ctx.fillStyle = "rgba(255,230,120,0.3)";
      ctx.beginPath(); ctx.arc(x, y, sk.r || 60, 0, TAU); ctx.fill();
      ctx.strokeStyle = "rgba(255,240,170,0.9)";
      ctx.beginPath(); ctx.moveTo(h.x, h.y); ctx.lineTo(x, y); ctx.stroke();
    }
    ctx.restore();
  }

  /* ---------- Tuman (fog of war) ---------- */
  const fogC = mkCanvas(4, 4), fogG = fogC.getContext("2d");
  function drawFog() {
    const fw = Math.ceil(W / 6), fh = Math.ceil(H / 6);
    if (fogC.width !== fw || fogC.height !== fh) { fogC.width = fw; fogC.height = fh; }
    const z = cam.zoom / 6;
    fogG.globalCompositeOperation = "source-over";
    fogG.clearRect(0, 0, fw, fh);
    fogG.fillStyle = "rgba(5,10,30,0.5)";
    fogG.fillRect(0, 0, fw, fh);
    fogG.globalCompositeOperation = "destination-out";
    const ox = fw / 2 - cam.x * z, oy = fh / 2 - cam.y * z;
    const vw = W / cam.zoom, vh = H / cam.zoom;
    const hole = (x, y, r) => {
      if (Math.abs(x - cam.x) > vw / 2 + r || Math.abs(y - cam.y) > vh / 2 + r) return;
      const sx = ox + x * z, sy = oy + y * z, sr = r * z;
      const g = fogG.createRadialGradient(sx, sy, sr * 0.6, sx, sy, sr);
      g.addColorStop(0, "rgba(0,0,0,1)"); g.addColorStop(1, "rgba(0,0,0,0)");
      fogG.fillStyle = g;
      fogG.beginPath(); fogG.arc(sx, sy, sr, 0, TAU); fogG.fill();
    };
    for (const u of units) {
      if (u.dead || u.team !== 0 || u.spawnDelay > 0) continue;
      hole(u.x, u.y, isStructure(u) ? 820 : u.kind === "hero" ? 760 : 560);
    }
    hole(FOUNTAIN[0].x, FOUNTAIN[0].y, 700);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(fogC, 0, 0, W, H);
  }

  /* ================= HUD va UI ================= */
  const UI = {};
  function layout() {
    const u = U;
    const r = W - SAFE.r, b = H - SAFE.b, l = SAFE.l, t = SAFE.t;
    UI.atk = { x: r - 86 * u, y: b - 82 * u, r: 47 * u };
    UI.sk = [
      { x: UI.atk.x - 112 * u, y: UI.atk.y + 22 * u, r: 31 * u },
      { x: UI.atk.x - 96 * u, y: UI.atk.y - 72 * u, r: 31 * u },
      { x: UI.atk.x - 14 * u, y: UI.atk.y - 116 * u, r: 33 * u },
    ];
    UI.flash = { x: UI.atk.x - 186 * u, y: b - 30 * u, r: 23 * u };
    UI.recall = { x: UI.atk.x - 240 * u, y: b - 30 * u, r: 23 * u };
    UI.mini = { x: l + 8 * u, y: t + 8 * u, s: Math.round(118 * u) };
    UI.shop = { x: l + 8 * u, y: UI.mini.y + UI.mini.s + 8 * u, w: 104 * u, h: 32 * u };
    UI.joyBase = { x: l + 110 * u, y: b - 100 * u, r: 62 * u };
    UI.menuBtn = { x: r - 44 * u, y: t + 8 * u, w: 36 * u, h: 30 * u };
    miniBg = buildMinimap(UI.mini.s);
  }

  function text(s, x, y, size, color, align, weight, stroke) {
    ctx.font = `${weight || 800} ${size}px -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = align || "center";
    ctx.textBaseline = "middle";
    if (stroke) { ctx.lineWidth = stroke; ctx.strokeStyle = "rgba(0,0,0,0.75)"; ctx.strokeText(s, x, y); }
    ctx.fillStyle = color || "#fff";
    ctx.fillText(s, x, y);
  }

  function drawCircleBtn(b, label, cd, cdMax, locked, highlight, sub) {
    const u = U;
    ctx.save();
    const g = ctx.createRadialGradient(b.x - b.r * 0.3, b.y - b.r * 0.3, 2, b.x, b.y, b.r);
    g.addColorStop(0, highlight ? "rgba(90,70,30,0.95)" : "rgba(40,55,80,0.92)");
    g.addColorStop(1, highlight ? "rgba(40,25,5,0.95)" : "rgba(12,18,30,0.92)");
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, TAU); ctx.fill();
    ctx.lineWidth = 2.5 * u;
    ctx.strokeStyle = highlight ? "#ffd76b" : "rgba(170,200,240,0.75)";
    ctx.stroke();
    text(label, b.x, b.y + 1 * u, b.r * 0.95, "#fff", "center", 400);
    if (cd > 0) {
      ctx.fillStyle = "rgba(0,0,0,0.62)";
      ctx.beginPath(); ctx.moveTo(b.x, b.y);
      ctx.arc(b.x, b.y, b.r, -Math.PI / 2, -Math.PI / 2 + TAU * (cd / cdMax)); ctx.closePath(); ctx.fill();
      text(cd >= 1 ? String(Math.ceil(cd)) : cd.toFixed(1), b.x, b.y, b.r * 0.62, "#fff", "center", 900, 3 * u);
    }
    if (locked) {
      ctx.fillStyle = "rgba(0,0,0,0.65)";
      ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, TAU); ctx.fill();
      text("🔒", b.x, b.y, b.r * 0.6);
    }
    if (sub) text(sub, b.x, b.y + b.r + 8 * u, 10 * u, "#cfe0ff", "center", 700, 3 * u);
    ctx.restore();
  }

  function drawHUD() {
    const u = U;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    const h = player;

    // minikarta
    const m = UI.mini, k = m.s / MAP;
    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.fillRect(m.x - 3, m.y - 3, m.s + 6, m.s + 6);
    ctx.drawImage(miniBg, m.x, m.y);
    for (const x of units) {
      if (x.dead && !isStructure(x)) continue;
      if (x.team === 1 && !x.vis[0] && !isStructure(x)) continue;
      if (x.team === 2 && !(x.boss)) continue;
      const px = m.x + x.x * k, py = m.y + x.y * k;
      if (isStructure(x)) {
        ctx.fillStyle = x.dead ? "#555" : teamColor(x.team, true);
        const s = x.kind === "core" ? 7 : 5;
        ctx.fillRect(px - s / 2 * u, py - s / 2 * u, s * u, s * u);
      } else if (x.kind === "hero") {
        ctx.fillStyle = x.isPlayer ? "#7dff7a" : teamColor(x.team, true);
        ctx.beginPath(); ctx.arc(px, py, (x.isPlayer ? 4.5 : 3.5) * u, 0, TAU); ctx.fill();
        ctx.strokeStyle = "#000"; ctx.lineWidth = 1; ctx.stroke();
      } else if (x.kind === "monster") {
        ctx.fillStyle = "#ffb340";
        ctx.beginPath(); ctx.arc(px, py, 3.5 * u, 0, TAU); ctx.fill();
      } else {
        ctx.fillStyle = teamColor(x.team, false);
        ctx.fillRect(px - 1, py - 1, 2.2, 2.2);
      }
    }
    const vw = W / cam.zoom, vh = H / cam.zoom;
    ctx.strokeStyle = "rgba(255,255,255,0.8)"; ctx.lineWidth = 1;
    ctx.strokeRect(m.x + (cam.x - vw / 2) * k, m.y + (cam.y - vh / 2) * k, vw * k, vh * k);

    // do'kon tugmasi
    const sb = UI.shop;
    ctx.fillStyle = "rgba(40,28,6,0.85)";
    roundRect(ctx, sb.x, sb.y, sb.w, sb.h, 8 * u); ctx.fill();
    ctx.strokeStyle = "#ffd76b"; ctx.lineWidth = 1.5 * u; ctx.stroke();
    text("🛒 " + Math.floor(h.gold), sb.x + sb.w / 2, sb.y + sb.h / 2, 14 * u, "#ffe27a", "center", 800);

    // hisob
    const cx = W / 2, ty = SAFE.t + 6 * u;
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    roundRect(ctx, cx - 92 * u, ty, 184 * u, 36 * u, 10 * u); ctx.fill();
    text(String(score[0]), cx - 52 * u, ty + 18 * u, 22 * u, "#5cb8ff", "center", 900);
    text(String(score[1]), cx + 52 * u, ty + 18 * u, 22 * u, "#ff6262", "center", 900);
    const mm = Math.floor(time / 60), ss = Math.floor(time % 60);
    text(`${mm}:${ss < 10 ? "0" : ""}${ss}`, cx, ty + 18 * u, 13 * u, "#e6edf7", "center", 700);

    // KDA
    ctx.fillStyle = "rgba(0,0,0,0.5)";
    roundRect(ctx, cx + 100 * u, ty, 92 * u, 36 * u, 10 * u); ctx.fill();
    text(`${h.k}/${h.d}/${h.a}`, cx + 146 * u, ty + 18 * u, 14 * u, "#fff", "center", 800);

    // menyu (taslim/chiqish)
    const mb = UI.menuBtn;
    ctx.fillStyle = "rgba(0,0,0,0.5)";
    roundRect(ctx, mb.x, mb.y, mb.w, mb.h, 8 * u); ctx.fill();
    text("⏸", mb.x + mb.w / 2, mb.y + mb.h / 2, 15 * u);

    // o'ldirish lentasi
    let fy = ty + 46 * u;
    for (const f of feed) {
      const a = f.t > 5 ? 6 - f.t : 1;
      ctx.globalAlpha = clamp(a, 0, 1);
      const w = 200 * u;
      const x0 = W - SAFE.r - w - 8 * u;
      ctx.fillStyle = "rgba(0,0,0,0.55)";
      roundRect(ctx, x0, fy, w, 24 * u, 6 * u); ctx.fill();
      text(f.a.name, x0 + 60 * u, fy + 12 * u, 12 * u, f.a.team === 0 ? "#7cc6ff" : "#ff8a8a", "center", 800);
      text("⚔", x0 + 100 * u, fy + 12 * u, 13 * u, "#fff");
      text(f.b.name, x0 + 142 * u, fy + 12 * u, 12 * u, f.b.team === 0 ? "#7cc6ff" : "#ff8a8a", "center", 800);
      fy += 28 * u;
    }
    ctx.globalAlpha = 1;

    // o'yinchi ma'lumoti (pastki markaz)
    const px = W / 2 - 110 * u, py = H - SAFE.b - 30 * u;
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    roundRect(ctx, px, py, 220 * u, 24 * u, 8 * u); ctx.fill();
    ctx.fillStyle = "#2a3a20";
    ctx.fillRect(px + 34 * u, py + 6 * u, 178 * u, 12 * u);
    ctx.fillStyle = "#5ee05a";
    ctx.fillRect(px + 34 * u, py + 6 * u, 178 * u * (h.hp / h.maxHp), 12 * u);
    text(`${Math.ceil(h.hp)}/${Math.ceil(h.maxHp)}`, px + 123 * u, py + 12 * u, 10 * u, "#fff", "center", 800, 2.5 * u);
    ctx.fillStyle = "#ffd76b";
    ctx.beginPath(); ctx.arc(px + 16 * u, py + 12 * u, 12 * u, 0, TAU); ctx.fill();
    text(String(h.level), px + 16 * u, py + 12 * u, 12 * u, "#3a2600", "center", 900);
    if (h.level < 15) {
      ctx.fillStyle = "#7fe3ff";
      ctx.fillRect(px + 34 * u, py + 19 * u, 178 * u * (h.xp / xpNeed(h.level)), 2.5 * u);
    }
    // buyumlar
    for (let i = 0; i < 6; i++) {
      const ix = px + i * 37 * u, iy = py - 34 * u;
      ctx.fillStyle = "rgba(0,0,0,0.5)";
      roundRect(ctx, ix, iy, 33 * u, 30 * u, 6 * u); ctx.fill();
      if (h.items[i]) text(ITEM[h.items[i]].icon, ix + 16.5 * u, iy + 15 * u, 17 * u);
    }

    // boshqaruv
    if (!h.dead) {
      drawCircleBtn(UI.atk, h.def.weapon === "bow" ? "🏹" : h.def.weapon === "staff" ? "✨" : "⚔️", 0, 1, false, true);
      h.def.skills.forEach((sk, i) => {
        drawCircleBtn(UI.sk[i], sk.icon, Math.max(0, h.cds[i]), sk.cd * (1 - h.cdr), i === 2 && h.level < 4, false);
      });
      drawCircleBtn(UI.flash, "💫", Math.max(0, h.flashCd), 75, false, false, "Sakrash");
      drawCircleBtn(UI.recall, "🏠", 0, 1, false, false, "Uyga");
      if (aiming.active && aiming.kind === "skill") {
        const b = UI.sk[aiming.idx];
        ctx.strokeStyle = "#ffe27a"; ctx.lineWidth = 3 * u;
        ctx.beginPath(); ctx.arc(b.x, b.y, b.r * 2.3, 0, TAU); ctx.stroke();
        ctx.fillStyle = "rgba(255,230,120,0.8)";
        ctx.beginPath(); ctx.arc(b.x + aiming.ax * aiming.mag * b.r * 2.3, b.y + aiming.ay * aiming.mag * b.r * 2.3, 14 * u, 0, TAU); ctx.fill();
      }
      // joystik
      const jb = joy.active ? { x: joy.cx, y: joy.cy, r: UI.joyBase.r } : UI.joyBase;
      ctx.globalAlpha = joy.active ? 0.9 : 0.5;
      ctx.fillStyle = "rgba(20,30,50,0.45)";
      ctx.strokeStyle = "rgba(180,210,255,0.6)"; ctx.lineWidth = 2.5 * u;
      ctx.beginPath(); ctx.arc(jb.x, jb.y, jb.r, 0, TAU); ctx.fill(); ctx.stroke();
      const kx = jb.x + joy.dx * joy.mag * jb.r * 0.65, ky = jb.y + joy.dy * joy.mag * jb.r * 0.65;
      const g = ctx.createRadialGradient(kx - 6 * u, ky - 6 * u, 2, kx, ky, 28 * u);
      g.addColorStop(0, "#e6f1ff"); g.addColorStop(1, "#6d8fbf");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(kx, ky, 26 * u, 0, TAU); ctx.fill();
      ctx.globalAlpha = 1;
    } else {
      ctx.fillStyle = "rgba(0,0,0,0.35)";
      ctx.fillRect(0, 0, W, H);
      text("Qayta tirilish: " + Math.ceil(h.respawnT), W / 2, H / 2, 30 * u, "#fff", "center", 900, 5 * u);
    }

    // e'lon
    if (announce) {
      const a = announce, k = a.t / a.dur;
      const alpha = k < 0.1 ? k / 0.1 : k > 0.8 ? (1 - k) / 0.2 : 1;
      ctx.globalAlpha = alpha;
      const y = H * 0.26;
      const g = ctx.createLinearGradient(W / 2 - 220 * u, 0, W / 2 + 220 * u, 0);
      g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(0.5, "rgba(0,0,0,0.65)"); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.fillRect(W / 2 - 220 * u, y - 30 * u, 440 * u, a.sub ? 72 * u : 56 * u);
      const sc = k < 0.1 ? 1.4 - k * 4 : 1;
      text(a.title, W / 2, y, 30 * u * sc, a.color, "center", 900, 5 * u);
      if (a.sub) text(a.sub, W / 2, y + 30 * u, 14 * u, "#e9eef7", "center", 700, 3 * u);
      ctx.globalAlpha = 1;
    }

    if (shopOpen) drawShop();
    if (paused) drawPause();
  }

  /* ---------- Do'kon ---------- */
  function shopRects() {
    const u = U;
    const w = Math.min(W - 40 * u, 560 * u), hh = Math.min(H - 40 * u, 300 * u);
    const x = (W - w) / 2, y = (H - hh) / 2;
    const cols = 4, gw = (w - 30 * u) / cols, gh = (hh - 70 * u) / 2;
    const items = ITEMS.map((it, i) => ({ it, x: x + 15 * u + (i % cols) * gw, y: y + 52 * u + Math.floor(i / cols) * gh, w: gw - 8 * u, h: gh - 8 * u }));
    return { x, y, w, h: hh, items, close: { x: x + w - 40 * u, y: y + 8 * u, w: 32 * u, h: 32 * u } };
  }
  function drawShop() {
    const u = U, r = shopRects(), h = player;
    ctx.fillStyle = "rgba(0,0,0,0.5)"; ctx.fillRect(0, 0, W, H);
    const g = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
    g.addColorStop(0, "#1d2a44"); g.addColorStop(1, "#0d1424");
    ctx.fillStyle = g;
    roundRect(ctx, r.x, r.y, r.w, r.h, 14 * u); ctx.fill();
    ctx.strokeStyle = "#ffd76b"; ctx.lineWidth = 2 * u; ctx.stroke();
    text("Do'kon", r.x + 18 * u, r.y + 24 * u, 18 * u, "#ffe27a", "left", 900);
    text("💰 " + Math.floor(h.gold), r.x + r.w / 2, r.y + 24 * u, 16 * u, "#ffe27a", "center", 800);
    text("✕", r.close.x + r.close.w / 2, r.close.y + r.close.h / 2, 20 * u, "#fff");
    for (const b of r.items) {
      const can = h.gold >= b.it.cost && h.items.length < 6 && !(b.it.unique && h.items.includes(b.it.id));
      ctx.fillStyle = can ? "rgba(60,90,140,0.55)" : "rgba(40,40,50,0.55)";
      roundRect(ctx, b.x, b.y, b.w, b.h, 10 * u); ctx.fill();
      ctx.strokeStyle = can ? "#7fb6ff" : "#444"; ctx.lineWidth = 1.5 * u; ctx.stroke();
      text(b.it.icon, b.x + b.w / 2, b.y + b.h * 0.28, 24 * u);
      text(b.it.name, b.x + b.w / 2, b.y + b.h * 0.55, 11.5 * u, "#fff", "center", 800);
      text(b.it.desc, b.x + b.w / 2, b.y + b.h * 0.72, 9 * u, "#b9c8de", "center", 600);
      text(b.it.cost + " 💰", b.x + b.w / 2, b.y + b.h * 0.88, 11 * u, can ? "#ffe27a" : "#888", "center", 800);
    }
  }

  /* ---------- Pauza ---------- */
  let paused = false;
  function pauseRects() {
    const u = U;
    return {
      resume: { x: W / 2 - 110 * u, y: H / 2 - 30 * u, w: 220 * u, h: 44 * u },
      quit: { x: W / 2 - 110 * u, y: H / 2 + 26 * u, w: 220 * u, h: 44 * u },
    };
  }
  function drawPause() {
    const u = U, r = pauseRects();
    ctx.fillStyle = "rgba(0,0,0,0.65)"; ctx.fillRect(0, 0, W, H);
    text("Pauza", W / 2, H / 2 - 70 * u, 28 * u, "#fff", "center", 900);
    drawButton(r.resume, "Davom etish", "#2e7d32", "#43a047");
    drawButton(r.quit, "Taslim bo'lish", "#8e2424", "#c62828");
  }

  function drawButton(b, label, c1, c2) {
    const u = U;
    const g = ctx.createLinearGradient(0, b.y, 0, b.y + b.h);
    g.addColorStop(0, c2); g.addColorStop(1, c1);
    ctx.fillStyle = g;
    roundRect(ctx, b.x, b.y, b.w, b.h, 12 * u); ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.lineWidth = 1.5 * u; ctx.stroke();
    text(label, b.x + b.w / 2, b.y + b.h / 2 + 1, Math.min(18 * u, b.h * 0.42), "#fff", "center", 900, 3 * u);
  }
  const inRect = (p, r) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
  const inCircle = (p, c, extra) => (p.x - c.x) ** 2 + (p.y - c.y) ** 2 <= (c.r + (extra || 0)) ** 2;

  /* ---------- Menyu ---------- */
  const menuParticles = Array.from({ length: 60 }, () => ({ x: Math.random(), y: Math.random(), s: rand(0.5, 2), v: rand(0.01, 0.04) }));
  function drawBackdrop() {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, "#0b1530"); g.addColorStop(0.6, "#1a1240"); g.addColorStop(1, "#05080f");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    for (const p of menuParticles) {
      p.y -= p.v * 0.016; if (p.y < 0) { p.y = 1; p.x = Math.random(); }
      ctx.fillStyle = `rgba(255,${200 + p.s * 20},120,${0.3 + p.s * 0.2})`;
      ctx.beginPath(); ctx.arc(p.x * W, p.y * H, p.s * U * 1.5, 0, TAU); ctx.fill();
    }
  }
  function menuRects() {
    const u = U;
    return {
      play: { x: W / 2 - 120 * u, y: H * 0.6, w: 240 * u, h: 52 * u },
      diff: [0, 1, 2].map((i) => ({ x: W / 2 - 150 * u + i * 102 * u, y: H * 0.6 + 66 * u, w: 96 * u, h: 32 * u })),
    };
  }
  function drawMenu() {
    drawBackdrop();
    const u = U, r = menuRects();
    // qahramonlar siluetlari
    HEROES.forEach((d, i) => {
      ctx.save();
      const x = W / 2 + (i - 2) * 110 * u, y = H * 0.48;
      ctx.translate(x, y);
      ctx.globalAlpha = 0.9;
      drawHeroFigure(ctx, d, 0, Math.PI / 2, performance.now() / 1000 + i, false, 0, 1.35 * u, null, false);
      ctx.restore();
    });
    ctx.globalAlpha = 1;
    text("QAHRAMONLAR JANGI", W / 2, H * 0.14, 38 * u, "#ffd76b", "center", 900, 6 * u);
    text("5 × 5  ARENA", W / 2, H * 0.14 + 36 * u, 17 * u, "#9fd0ff", "center", 800, 3 * u);
    drawButton(r.play, "▶  O'YNASH", "#b8860b", "#f0b429");
    const labels = ["Oson", "O'rta", "Qiyin"];
    r.diff.forEach((b, i) => {
      ctx.fillStyle = i === difficulty ? "rgba(255,215,107,0.9)" : "rgba(255,255,255,0.12)";
      roundRect(ctx, b.x, b.y, b.w, b.h, 9 * u); ctx.fill();
      text(labels[i], b.x + b.w / 2, b.y + b.h / 2, 13 * u, i === difficulty ? "#2b1a00" : "#dfe8f5", "center", 800);
    });
    text("Raqib darajasi", W / 2, H * 0.6 + 112 * u, 11 * u, "#8ea3c0", "center", 600);
  }

  function selectRects() {
    const u = U;
    const n = HEROES.length;
    const cw = Math.min(118 * u, (W - 40 * u) / n - 8 * u), ch = 150 * u;
    const total = n * cw + (n - 1) * 10 * u;
    const x0 = (W - total) / 2, y0 = SAFE.t + 52 * u;
    return {
      cards: HEROES.map((d, i) => ({ x: x0 + i * (cw + 10 * u), y: y0, w: cw, h: ch })),
      go: { x: W / 2 + 60 * u, y: H - SAFE.b - 62 * u, w: 200 * u, h: 48 * u },
      back: { x: W / 2 - 260 * u, y: H - SAFE.b - 62 * u, w: 150 * u, h: 48 * u },
    };
  }
  function drawSelect() {
    drawBackdrop();
    const u = U, r = selectRects();
    text("Qahramon tanlang", W / 2, SAFE.t + 26 * u, 22 * u, "#ffd76b", "center", 900, 4 * u);
    const now = performance.now() / 1000;
    r.cards.forEach((c, i) => {
      const d = HEROES[i], sel = i === selected;
      const g = ctx.createLinearGradient(0, c.y, 0, c.y + c.h);
      g.addColorStop(0, sel ? lighten(d.color, 10) : "rgba(40,50,80,0.9)");
      g.addColorStop(1, sel ? d.dark : "rgba(15,20,35,0.9)");
      ctx.fillStyle = g;
      roundRect(ctx, c.x, c.y, c.w, c.h, 12 * u); ctx.fill();
      ctx.strokeStyle = sel ? "#ffd76b" : "rgba(255,255,255,0.2)"; ctx.lineWidth = (sel ? 3 : 1) * u; ctx.stroke();
      ctx.save();
      ctx.beginPath(); roundRect(ctx, c.x, c.y, c.w, c.h, 12 * u); ctx.clip();
      ctx.translate(c.x + c.w / 2, c.y + c.h * 0.72);
      drawHeroFigure(ctx, d, 0, Math.PI / 2 + (sel ? Math.sin(now * 1.5) * 0.6 : 0), now + i, sel, 0, 1.25 * u, null, false);
      ctx.restore();
      text(d.name, c.x + c.w / 2, c.y + c.h - 26 * u, 15 * u, "#fff", "center", 900, 3 * u);
      text(d.role, c.x + c.w / 2, c.y + c.h - 10 * u, 11 * u, "#ffe9a8", "center", 700, 2.5 * u);
    });
    // tafsilotlar
    const d = HEROES[selected];
    const iy = r.cards[0].y + r.cards[0].h + 12 * u;
    const ix = W / 2 - 260 * u;
    ctx.fillStyle = "rgba(0,0,0,0.4)";
    roundRect(ctx, ix, iy, 520 * u, Math.max(40 * u, r.go.y - iy - 10 * u), 10 * u); ctx.fill();
    text(`${d.name} — ${d.role} · Qiyinlik: ${d.diff}`, ix + 12 * u, iy + 15 * u, 13 * u, "#ffd76b", "left", 800);
    text(d.desc, ix + 12 * u, iy + 34 * u, 11 * u, "#dfe8f5", "left", 600);
    d.skills.forEach((sk, i) => {
      const y = iy + 54 * u + i * 17 * u;
      if (y > r.go.y - 16 * u) return;
      text(`${sk.icon} ${sk.name}${i === 2 ? " (Ult)" : ""} — ${skillDesc(sk)}`, ix + 12 * u, y, 10.5 * u, "#c3d3ea", "left", 600);
    });
    drawButton(r.back, "◀ Orqaga", "#2b3550", "#3d4a6e");
    drawButton(r.go, "JANGGA! ⚔️", "#b8860b", "#f0b429");
  }
  function skillDesc(sk) {
    switch (sk.type) {
      case "proj": return sk.pierce ? "teshib o'tuvchi zarba" : "uzoqqa otiladigan zarba";
      case "dash": return sk.stun ? "oldinga hamla va stun" : "oldinga hamla";
      case "leap": return "sakrab yerga urish, stun";
      case "aoe": return sk.stun ? "atrofga zarba va stun" : sk.ticks > 1 ? "hududga ketma-ket zarba" : "hududga zarba, sekinlatish";
      case "buff": return sk.shield ? "qalqon va tezlik" : "tezlik va hujum tezligi";
      case "blink": return sk.missing ? "zaif dushmanni yakunlash" : "dushman ortiga sakrash";
      default: return "";
    }
  }

  function endRects() {
    const u = U;
    return {
      again: { x: W / 2 - 230 * u, y: H - SAFE.b - 60 * u, w: 210 * u, h: 46 * u },
      menu: { x: W / 2 + 20 * u, y: H - SAFE.b - 60 * u, w: 210 * u, h: 46 * u },
    };
  }
  function drawEnd() {
    const u = U, r = endRects();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = "rgba(0,0,0,0.72)"; ctx.fillRect(0, 0, W, H);
    const win = result.win;
    text(win ? "G'ALABA!" : "MAG'LUBIYAT", W / 2, SAFE.t + 40 * u, 42 * u, win ? "#ffd76b" : "#ff6b6b", "center", 900, 6 * u);
    text(`${score[0]} : ${score[1]}   ·   ${Math.floor(time / 60)} daqiqa`, W / 2, SAFE.t + 76 * u, 14 * u, "#dfe8f5", "center", 700);
    const heroes = units.filter((x) => x.kind === "hero");
    const mvpScore = (x) => x.k * 3 + x.a * 1.5 - x.d + x.totalGold / 1000 + x.dmgDealt / 5000;
    const mvp = heroes.reduce((b, x) => (!b || mvpScore(x) > mvpScore(b) ? x : b), null);
    for (let team = 0; team < 2; team++) {
      const list = heroes.filter((x) => x.team === team);
      const x0 = team === 0 ? W / 2 - 300 * u : W / 2 + 10 * u;
      text(team === 0 ? "Sizning jamoa" : "Raqib jamoa", x0 + 145 * u, SAFE.t + 100 * u, 13 * u, team === 0 ? "#7cc6ff" : "#ff8a8a", "center", 800);
      list.forEach((x, i) => {
        const y = SAFE.t + 118 * u + i * 26 * u;
        ctx.fillStyle = x.isPlayer ? "rgba(125,255,122,0.18)" : "rgba(255,255,255,0.06)";
        roundRect(ctx, x0, y, 290 * u, 23 * u, 6 * u); ctx.fill();
        text((x === mvp ? "👑 " : "") + x.name, x0 + 8 * u, y + 12 * u, 12 * u, "#fff", "left", 800);
        text(`Lv${x.level}`, x0 + 120 * u, y + 12 * u, 11 * u, "#ffe27a", "center", 700);
        text(`${x.k}/${x.d}/${x.a}`, x0 + 175 * u, y + 12 * u, 12 * u, "#fff", "center", 800);
        text(`${Math.round(x.totalGold)}💰`, x0 + 248 * u, y + 12 * u, 11 * u, "#ffe27a", "center", 700);
      });
    }
    drawButton(r.again, "Qayta o'ynash", "#b8860b", "#f0b429");
    drawButton(r.menu, "Bosh menyu", "#2b3550", "#3d4a6e");
  }

  /* ================= Kiritish ================= */
  const pointerRoles = new Map();

  function skillAimFromPointer(p, b, sk) {
    const dx = p.x - b.x, dy = p.y - b.y;
    const d = Math.hypot(dx, dy);
    aiming.valid = d > 14 * U;
    if (d > 0) { aiming.ax = dx / d; aiming.ay = dy / d; }
    aiming.mag = clamp(d / (b.r * 2.3), 0.15, 1);
    if (sk && sk.type === "aoe" && sk.at === "self") aiming.valid = false;
  }

  function onDown(id, p) {
    if (state === "menu") {
      const r = menuRects();
      if (inRect(p, r.play)) { state = "select"; haptic("light"); }
      r.diff.forEach((b, i) => { if (inRect(p, b)) { difficulty = i; haptic("light"); } });
      return;
    }
    if (state === "select") {
      const r = selectRects();
      r.cards.forEach((c, i) => { if (inRect(p, c)) { selected = i; haptic("light"); } });
      if (inRect(p, r.go)) { haptic("medium"); startGame(); }
      if (inRect(p, r.back)) state = "menu";
      return;
    }
    if (state === "end") {
      const r = endRects();
      if (inRect(p, r.again)) startGame();
      if (inRect(p, r.menu)) state = "menu";
      return;
    }
    if (state !== "play") return;
    if (paused) {
      const r = pauseRects();
      if (inRect(p, r.resume)) paused = false;
      if (inRect(p, r.quit)) { paused = false; result = { win: false, t: 0 }; }
      return;
    }
    if (shopOpen) {
      const r = shopRects();
      if (inRect(p, r.close) || !inRect(p, r)) { shopOpen = false; return; }
      for (const b of r.items) if (inRect(p, b)) buyItem(player, b.it.id);
      return;
    }
    if (inRect(p, UI.menuBtn)) { paused = true; return; }
    if (inRect(p, UI.shop)) { shopOpen = true; return; }
    const h = player;
    if (h.dead) return;
    if (inCircle(p, UI.atk, 6 * U)) {
      pointerRoles.set(id, { role: "atk" });
      atkHold = true; playerTarget = null;
      return;
    }
    for (let i = 0; i < 3; i++) {
      if (inCircle(p, UI.sk[i], 6 * U)) {
        pointerRoles.set(id, { role: "skill", idx: i });
        aiming.active = true; aiming.kind = "skill"; aiming.idx = i; aiming.valid = false; aiming.id = id; aiming.mag = 0;
        aiming.ax = Math.cos(h.face); aiming.ay = Math.sin(h.face);
        return;
      }
    }
    if (inCircle(p, UI.flash, 6 * U)) {
      pointerRoles.set(id, { role: "flash" });
      aiming.active = true; aiming.kind = "flash"; aiming.id = id; aiming.valid = false;
      aiming.ax = joy.active && joy.mag > 0.1 ? joy.dx : Math.cos(h.face);
      aiming.ay = joy.active && joy.mag > 0.1 ? joy.dy : Math.sin(h.face);
      return;
    }
    if (inCircle(p, UI.recall, 6 * U)) { startRecall(h); return; }
    if (p.x < W * 0.5 && p.y > H * 0.25) {
      pointerRoles.set(id, { role: "joy" });
      joy.active = true; joy.id = id; joy.cx = p.x; joy.cy = p.y; joy.dx = 0; joy.dy = 0; joy.mag = 0;
    }
  }

  function onMove(id, p) {
    const role = pointerRoles.get(id);
    if (!role) return;
    if (role.role === "joy") {
      const dx = p.x - joy.cx, dy = p.y - joy.cy;
      const d = Math.hypot(dx, dy);
      const R = UI.joyBase.r;
      if (d > R * 1.2) { joy.cx += (dx / d) * (d - R * 1.2); joy.cy += (dy / d) * (d - R * 1.2); }
      if (d > 0) { joy.dx = dx / d; joy.dy = dy / d; }
      joy.mag = clamp(d / (R * 0.6), 0, 1);
    } else if (role.role === "skill") {
      const sk = player.def.skills[role.idx];
      skillAimFromPointer(p, UI.sk[role.idx], sk);
    } else if (role.role === "flash") {
      const b = UI.flash;
      const dx = p.x - b.x, dy = p.y - b.y, d = Math.hypot(dx, dy);
      if (d > 12 * U) { aiming.ax = dx / d; aiming.ay = dy / d; aiming.valid = true; }
    }
  }

  function onUp(id) {
    const role = pointerRoles.get(id);
    pointerRoles.delete(id);
    if (!role) return;
    if (role.role === "joy") { joy.active = false; joy.mag = 0; }
    else if (role.role === "atk") { atkHold = false; atkHoldT = 0.35; }
    else if (role.role === "skill") {
      const h = player, sk = h.def.skills[role.idx];
      if (aiming.valid) {
        const range = skillRange(sk);
        const d = sk.type === "aoe" || sk.type === "leap" ? range * aiming.mag : range;
        castSkill(h, role.idx, { x: h.x + aiming.ax * d, y: h.y + aiming.ay * d });
      } else castSkill(h, role.idx, null);
      aiming.active = false;
    } else if (role.role === "flash") {
      castFlash(player, aiming.ax, aiming.ay);
      aiming.active = false;
    }
  }

  cv.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    try { cv.setPointerCapture(e.pointerId); } catch (_) { /* yo'q */ }
    onDown(e.pointerId, toLogical(e));
  }, { passive: false });
  cv.addEventListener("pointermove", (e) => { e.preventDefault(); onMove(e.pointerId, toLogical(e)); }, { passive: false });
  const up = (e) => { e.preventDefault(); onUp(e.pointerId); };
  cv.addEventListener("pointerup", up, { passive: false });
  cv.addEventListener("pointercancel", up, { passive: false });
  cv.addEventListener("contextmenu", (e) => e.preventDefault());
  document.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });

  window.addEventListener("keydown", (e) => {
    keys.add(e.code);
    if (state !== "play" || !player || player.dead || paused) return;
    const map = { KeyQ: 0, Digit1: 0, KeyE: 1, Digit2: 1, KeyR: 2, Digit3: 2 };
    if (e.code in map) castSkill(player, map[e.code], null);
    if (e.code === "KeyF") castFlash(player, player.mvx, player.mvy);
    if (e.code === "KeyB") startRecall(player);
    if (e.code === "KeyP") shopOpen = !shopOpen;
    if (e.code === "Escape") { if (shopOpen) shopOpen = false; else paused = !paused; }
  });
  window.addEventListener("keyup", (e) => keys.delete(e.code));
  window.addEventListener("blur", () => {
    keys.clear(); atkHold = false; joy.active = false; pointerRoles.clear(); aiming.active = false;
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden && state === "play") paused = true; });

  /* ================= Asosiy sikl ================= */
  let last = performance.now();
  let autoPlay = false;
  function frame(now) {
    const dt = clamp((now - last) / 1000, 0, 0.05);
    last = now;
    if (state === "play") {
      if (!paused) {
        update(dt);
        if (result) { result.t += dt; if (result.t > 2) state = "end"; }
      }
      cam.zoom = clamp(Math.min(W / 1150, H / 560), 0.3, 2);
      cam.x += (player.x - cam.x) * Math.min(1, dt * 8);
      cam.y += (player.y - cam.y) * Math.min(1, dt * 8);
      drawWorld();
      drawFog();
      drawHUD();
      if (result && state === "play") {
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        text(result.win ? "G'ALABA!" : "MAG'LUBIYAT", W / 2, H / 2, 54 * U, result.win ? "#ffd76b" : "#ff6b6b", "center", 900, 7 * U);
      }
    } else if (state === "end") {
      drawWorld();
      drawEnd();
    } else if (state === "select") drawSelect();
    else drawMenu();
    requestAnimationFrame(frame);
  }

  resize();
  requestAnimationFrame(frame);

  // test uchun ichki interfeys
  window.__moba = {
    start(i) { selected = i || 0; startGame(); },
    step(dt) { update(dt); if (result) state = "end"; },
    setAutoPlay(v) { autoPlay = !!v; },
    get state() { return state; },
    get result() { return result; },
    get score() { return score; },
    get time() { return time; },
    get units() { return units; },
  };
})();
