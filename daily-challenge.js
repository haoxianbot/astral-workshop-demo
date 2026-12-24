/**
 * PR-C — offline deterministic Daily Star Chart challenge + streak calendar.
 * Same YYYY-MM-DD → same challenge on every device (hash into a fixed level pool).
 */
import { I18n } from "./i18n.js";

export const DailyChallenge = (() => {
  const STORAGE_KEY = "astral_workshop_daily_v1";
  const DOMAIN_LABEL_KEYS = Object.freeze({
    north: "ui.chart.zoneNorth",
    east: "ui.chart.zoneEast",
    south: "ui.chart.zoneSouth",
    west: "ui.chart.zoneWest",
    seam: "ui.chart.zoneSeam",
    hidden: "ui.chart.zoneHidden",
    custom: "ui.daily.title",
  });
  function domainLabelOf(prop) {
    const key = DOMAIN_LABEL_KEYS[prop];
    return key ? I18n.t(key) : prop;
  }
  const DOMAIN_LABELS = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      if (!(prop in DOMAIN_LABEL_KEYS)) return undefined;
      return domainLabelOf(prop);
    },
    ownKeys() { return Reflect.ownKeys(DOMAIN_LABEL_KEYS); },
    getOwnPropertyDescriptor(_target, prop) {
      if (!(prop in DOMAIN_LABEL_KEYS)) return undefined;
      return { configurable: true, enumerable: true, value: domainLabelOf(prop) };
    },
    has(_target, prop) { return prop in DOMAIN_LABEL_KEYS; },
  });

  /**
   * Campaign pool used for deterministic daily mapping (order is part of the contract).
   * I27 D2: intro tutorial levels north_01–north_04 are excluded (76 levels, original order kept).
   */
  const EXCLUDED_TUTORIAL_IDS = Object.freeze(["north_01", "north_02", "north_03", "north_04"]);
  const DEFAULT_POOL = Object.freeze([
    "north_05", "north_06", "north_07", "north_08", "north_09",
    "east_01", "east_02", "east_03", "east_04", "east_05", "east_06", "east_07", "east_08",
    "east_09", "east_10", "east_11", "east_12", "east_13", "east_14", "east_15", "east_16", "east_17", "east_18",
    "south_01", "south_02", "south_03", "south_04", "south_05", "south_06",
    "south_07", "south_08", "south_09", "south_10", "south_11", "south_12", "south_13", "south_14",
    "west_01", "west_02", "west_03", "west_04", "west_05", "west_06",
    "west_07", "west_08", "west_09", "west_10", "west_11", "west_12", "west_13", "west_14",
    "hxm_01", "hxm_02", "hxm_03", "hxm_04", "hxm_05", "hxm_06", "hxm_07", "hxm_08", "hxm_09", "hxm_10", "hxm_11",
    "fusion_m2_01", "fusion_m2_02", "fusion_m2_03", "fusion_m2_04", "fusion_m2_05", "fusion_m2_06",
    "fusion_m2_07", "fusion_m2_08", "fusion_m2_09", "fusion_m2_10", "fusion_m2_11", "fusion_m2_12", "fusion_m2_13", "fusion_m2_14",
  ]);

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  /**
   * I27 D1: the daily "today" is the UTC calendar date (YYYY-MM-DD), identical on every device.
   * The legacy name localDateKey is kept as an alias so existing callers/tests keep working.
   */
  function utcDateKey(d = new Date()) {
    const dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) return new Date().toISOString().slice(0, 10);
    return dt.toISOString().slice(0, 10);
  }
  const localDateKey = utcDateKey;

  /** UTC year/month (1–12) of a Date, for the calendar's initial month. */
  function utcYearMonth(d = new Date()) {
    const key = utcDateKey(d);
    const p = parseDateKey(key);
    return { year: p.y, month: p.m };
  }

  function parseDateKey(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ""));
    if (!m) return null;
    return { y: +m[1], m: +m[2], d: +m[3], key: m[0] };
  }

  function addDays(key, delta) {
    const p = parseDateKey(key);
    if (!p) return null;
    const dt = new Date(Date.UTC(p.y, p.m - 1, p.d));
    dt.setUTCDate(dt.getUTCDate() + (delta | 0));
    return utcDateKey(dt);
  }

  /** FNV-1a 32-bit over UTF-8-ish char codes — deterministic across JS engines. */
  function hashDate(dateKey) {
    const s = String(dateKey || "");
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  function domainOfLevelId(levelId) {
    const id = String(levelId || "");
    if (id.indexOf("north") === 0) return "north";
    if (id.indexOf("east") === 0) return "east";
    if (id.indexOf("south") === 0) return "south";
    if (id.indexOf("west") === 0) return "west";
    if (id.indexOf("hidden") === 0) return "hidden";
    if (id.indexOf("hxm") === 0 || id.indexOf("fusion") === 0) return "seam";
    return "custom";
  }

  /**
   * I34-01: deterministic 76-day cycle rotation from UTC 2026-12-21.
   * Each cycle is a permutation of the 76-level DEFAULT_POOL with no adjacent same domain,
   * no adjacent hard levels, and a same-level gap of >= 30 days across cycle boundaries.
   * Dates before the start (and custom pools) keep the legacy FNV-1a mapping.
   */
  const ROTATION_V2_START = "2026-12-21";
  const ROTATION_N = DEFAULT_POOL.length;
  const ROTATION_BOUNDARY_WINDOW = 29;
  const HARD_LEVEL_IDS = Object.freeze(["north_05", "north_07", "north_08", "north_09", "east_17", "east_18", "west_12", "hxm_10"]);
  const HARD_SET = new Set(HARD_LEVEL_IDS);

  function rotationMulberry32(a) {
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function rotationShuffled(cycle, attempt) {
    const rnd = rotationMulberry32(hashDate("astral-daily-v2:" + cycle + ":" + attempt));
    const arr = Array.from({ length: ROTATION_N }, (_, i) => i);
    for (let i = ROTATION_N - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function rotationLegacyBefore() {
    const out = [];
    for (let m = ROTATION_BOUNDARY_WINDOW; m >= 1; m--) {
      out.push(hashDate(addDays(ROTATION_V2_START, -m)) % ROTATION_N);
    }
    return out; // START-29 .. START-1
  }

  const rotationCycles = [];

  function rotationBuildWith(c, prevSeq) {
    const N = ROTATION_N;
    const tailSets = [];
    for (let p = 0; p < ROTATION_BOUNDARY_WINDOW; p++) {
      tailSets.push(new Set(prevSeq.slice(prevSeq.length - (ROTATION_BOUNDARY_WINDOW - p))));
    }
    for (let attempt = 0; attempt < 1000; attempt++) {
      const seq = rotationShuffled(c, attempt);
      const pairBad = (a, b) =>
        domainOfLevelId(DEFAULT_POOL[a]) === domainOfLevelId(DEFAULT_POOL[b]) ||
        (HARD_SET.has(DEFAULT_POOL[a]) && HARD_SET.has(DEFAULT_POOL[b]));
      const posBad = (p, v) => p < ROTATION_BOUNDARY_WINDOW && tailSets[p].has(v);
      const badAt = (s, p) => {
        let bad = posBad(p, s[p]);
        if (p === 0) bad = bad || pairBad(prevSeq[prevSeq.length - 1], s[0]);
        else bad = bad || pairBad(s[p - 1], s[p]);
        if (p + 1 < N) bad = bad || pairBad(s[p], s[p + 1]);
        return bad;
      };
      const total = (s) => { let t = 0; for (let p = 0; p < N; p++) if (badAt(s, p)) t++; return t; };
      let guard = 0;
      let cur = total(seq);
      while (cur > 0 && guard++ < 5000) {
        let p = -1;
        for (let i = 0; i < N; i++) if (badAt(seq, i)) { p = i; break; }
        let best = -1, bestScore = cur;
        for (let q = 0; q < N; q++) {
          if (q === p) continue;
          [seq[p], seq[q]] = [seq[q], seq[p]];
          const t = total(seq);
          [seq[p], seq[q]] = [seq[q], seq[p]];
          if (t < bestScore) { bestScore = t; best = q; }
        }
        if (best < 0) break;
        [seq[p], seq[best]] = [seq[best], seq[p]];
        cur = bestScore;
      }
      if (cur === 0) return seq;
    }
    throw new Error("rotation_no_schedule");
  }

  function rotationCycle(c) {
    while (rotationCycles.length <= c) {
      const ci = rotationCycles.length;
      rotationCycles.push(rotationBuildWith(ci, ci === 0 ? rotationLegacyBefore() : rotationCycles[ci - 1]));
    }
    return rotationCycles[c];
  }

  function rotationDaysBetween(a, b) {
    const pa = parseDateKey(a), pb = parseDateKey(b);
    return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
  }

  /** Pool index for a date: legacy hash before 2026-12-21, cycle schedule from then on. */
  function rotationIndex(key) {
    if (key < ROTATION_V2_START) return hashDate(key) % ROTATION_N;
    const n = rotationDaysBetween(ROTATION_V2_START, key);
    return rotationCycle(Math.floor(n / ROTATION_N))[n % ROTATION_N];
  }

  /**
   * I34-02: static difficulty tier per daily level (basic / standard / challenge).
   * challenge = hard set above (optimal >= 16 or explored >= 1000); standard = optimal >= 11 or explored >= 400.
   */
  const DAILY_DIFFICULTY = (() => {
    const standard = ["east_13", "east_15", "south_05", "south_11", "west_07", "west_08", "west_09", "west_13", "west_14", "hxm_05", "fusion_m2_07", "fusion_m2_09", "fusion_m2_13"];
    const out = {};
    for (const id of DEFAULT_POOL) out[id] = "basic";
    for (const id of standard) out[id] = "standard";
    for (const id of HARD_LEVEL_IDS) out[id] = "challenge";
    return Object.freeze(out);
  })();

  function difficultyOf(levelId) {
    const t = DAILY_DIFFICULTY[String(levelId || "")];
    return t || "basic";
  }

  function challengeForDate(dateKey, pool = DEFAULT_POOL) {
    const key = String(dateKey || localDateKey());
    if (!parseDateKey(key)) throw new Error("bad_date");
    const list = Array.isArray(pool) && pool.length ? pool : DEFAULT_POOL;
    const idx = list === DEFAULT_POOL && key >= ROTATION_V2_START
      ? rotationIndex(key)
      : hashDate(key) % list.length;
    const levelId = list[idx];
    return {
      date: key,
      index: idx,
      levelId,
      domain: domainOfLevelId(levelId),
      domainLabel: DOMAIN_LABELS[domainOfLevelId(levelId)] || DOMAIN_LABELS.custom,
      title: I18n.t("ui.daily.challengeTitle", { date: key }, "每日星盘 · " + key),
    };
  }

  /** Same rule as StarRating.computeStars (stars.js); duplicated to keep this module standalone. */
  function computeStars(steps, minSteps) {
    const st = Math.max(0, steps | 0);
    const m = minSteps | 0;
    if (m <= 0) return st === 0 ? 3 : 1;
    if (st <= m) return 3;
    const close = Math.max(m + 3, Math.ceil(m * 1.5));
    if (st <= close) return 2;
    return 1;
  }

  function starsGlyph(n) {
    const k = Math.max(1, Math.min(3, n | 0));
    return "★".repeat(k) + "☆".repeat(3 - k);
  }

  /**
   * I27 D3: first-clear view of a date entry. Legacy entries without firstSteps fall back to
   * the stored best steps (display only, never written back).
   */
  function firstClearOf(entry) {
    if (!entry) return null;
    const legacy = entry.firstSteps == null;
    const steps = Math.max(0, (legacy ? entry.steps : entry.firstSteps) | 0);
    const minSteps = Math.max(0, entry.minSteps | 0);
    const stars = !legacy && entry.firstStars != null
      ? Math.max(1, Math.min(3, entry.firstStars | 0))
      : computeStars(steps, minSteps);
    const clearMode = (!legacy && entry.firstClearMode) || entry.clearMode || "solo";
    return { steps, stars, clearMode, legacy };
  }

  function emptyStore() {
    return { version: 1, clears: {}, meta: { createdAt: localDateKey() } };
  }

  function loadStore(storage = typeof localStorage !== "undefined" ? localStorage : null) {
    if (!storage) return emptyStore();
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return emptyStore();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return emptyStore();
      return {
        version: 1,
        clears: parsed.clears && typeof parsed.clears === "object" ? parsed.clears : {},
        meta: parsed.meta && typeof parsed.meta === "object" ? parsed.meta : {},
      };
    } catch (_) {
      return emptyStore();
    }
  }

  function saveStore(store, storage = typeof localStorage !== "undefined" ? localStorage : null) {
    if (!storage) return false;
    const payload = {
      version: 1,
      clears: (store && store.clears) || {},
      meta: Object.assign({}, (store && store.meta) || {}, { updatedAt: localDateKey() }),
    };
    try {
      storage.setItem(STORAGE_KEY + ".tmp", JSON.stringify(payload));
      storage.setItem(STORAGE_KEY, storage.getItem(STORAGE_KEY + ".tmp"));
      storage.removeItem(STORAGE_KEY + ".tmp");
      return true;
    } catch (_) {
      return false;
    }
  }

  function recordClear(dateKey, result, storage = typeof localStorage !== "undefined" ? localStorage : null) {
    const key = String(dateKey || localDateKey());
    const store = loadStore(storage);
    const prev = store.clears[key] || null;
    const steps = Math.max(0, (result && result.steps) | 0);
    const minSteps = Math.max(0, (result && result.minSteps) | 0);
    const clearMode = result && result.clearMode === "hinted" ? "hinted" : "solo";
    const optimal = minSteps > 0 ? steps <= minSteps : !!(result && result.optimal);
    const solo = clearMode === "solo";
    const next = {
      levelId: (result && result.levelId) || (prev && prev.levelId) || "",
      steps: prev && prev.steps != null ? Math.min(prev.steps | 0, steps) : steps,
      minSteps: minSteps || (prev && prev.minSteps) || 0,
      optimal: !!(optimal || (prev && prev.optimal)),
      solo: !!(solo || (prev && prev.solo)),
      clearMode: solo || (prev && prev.clearMode === "solo") ? "solo" : "hinted",
      clearedAt: (prev && prev.clearedAt) || key,
    };
    // Upgrade hinted→solo if a later solo clear lands.
    if (solo) next.clearMode = "solo";
    // I27 D3: first-clear fields are written once, on the date's first clear, and never overwritten.
    if (!prev) {
      next.firstSteps = steps;
      next.firstStars = computeStars(steps, minSteps);
      next.firstClearMode = clearMode;
    } else {
      if (prev.firstSteps != null) next.firstSteps = prev.firstSteps;
      if (prev.firstStars != null) next.firstStars = prev.firstStars;
      if (prev.firstClearMode != null) next.firstClearMode = prev.firstClearMode;
    }
    store.clears[key] = next;
    saveStore(store, storage);
    return { store, entry: next };
  }

  function isCleared(store, dateKey) {
    const e = store && store.clears && store.clears[dateKey];
    return !!(e && (e.steps != null || e.clearMode));
  }

  /**
   * Current streak ending at `today` (inclusive). Breaks on any missing clear day.
   * Longest streak scans all cleared dates chronologically.
   */
  function computeStreak(store, today = localDateKey()) {
    const clears = (store && store.clears) || {};
    let current = 0;
    let cursor = today;
    // If today not cleared, streak may still count through yesterday.
    if (!isCleared(store, cursor)) {
      cursor = addDays(today, -1);
    }
    while (cursor && isCleared(store, cursor)) {
      current += 1;
      cursor = addDays(cursor, -1);
    }

    const keys = Object.keys(clears).filter((k) => parseDateKey(k) && isCleared(store, k)).sort();
    let longest = 0;
    let run = 0;
    let prev = null;
    for (const k of keys) {
      if (prev && addDays(prev, 1) === k) run += 1;
      else run = 1;
      if (run > longest) longest = run;
      prev = k;
    }
    return { current, longest, todayCleared: isCleared(store, today), totalClears: keys.length };
  }

  function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }

  /** month is 1–12. Returns cells for a Sunday-start calendar grid. */
  function calendarMonth(year, month, store) {
    const y = year | 0;
    const m = month | 0;
    const dim = daysInMonth(y, m);
    const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); // 0=Sun
    const cells = [];
    for (let i = 0; i < firstDow; i++) cells.push({ empty: true });
    for (let d = 1; d <= dim; d++) {
      const key = y + "-" + pad2(m) + "-" + pad2(d);
      const entry = store && store.clears ? store.clears[key] : null;
      const lit = !!(entry && (entry.steps != null || entry.clearMode));
      cells.push({
        empty: false,
        day: d,
        date: key,
        lit,
        optimal: !!(entry && entry.optimal),
        solo: !!(entry && (entry.solo || entry.clearMode === "solo")),
        entry: entry || null,
      });
    }
    while (cells.length % 7 !== 0) cells.push({ empty: true });
    return { year: y, month: m, daysInMonth: dim, cells };
  }

  function monthLabel(year, month) {
    return I18n.t("ui.daily.monthLabel", { year, month }, year + "年" + month + "月");
  }

  /**
   * I27 D5: one-line plain-text daily result. Strictly no URL / domain / store name.
   * Uses the first-clear steps and stars (D3) and the current streak.
   */
  function buildResultText(dateKey, entry, streakCurrent) {
    const fc = firstClearOf(entry) || { steps: 0, stars: 1 };
    return I18n.t("ui.daily.copyText", {
      date: String(dateKey || ""),
      stars: starsGlyph(fc.stars),
      steps: fc.steps,
      streak: Math.max(0, streakCurrent | 0),
    });
  }

  // I35-01: daily return reward. Stored in meta.hintTokens = { balance, lastGrantDate } so that
  // loadStore/saveStore (which keep meta as a whole) preserve it. Same counter is shown as
  // "hint tokens" on ad portals and as "daily seals" on no-ad builds.
  const HINT_TOKEN_MAX = 3;

  function hintTokenState(store) {
    const raw = store && store.meta && typeof store.meta === "object" ? store.meta.hintTokens : null;
    let balance = 0;
    let lastGrantDate = "";
    if (raw && typeof raw === "object") {
      if (typeof raw.balance === "number" && Number.isInteger(raw.balance)) {
        balance = Math.max(0, Math.min(HINT_TOKEN_MAX, raw.balance));
      }
      if (typeof raw.lastGrantDate === "string") lastGrantDate = raw.lastGrantDate;
    }
    return { balance, lastGrantDate, max: HINT_TOKEN_MAX };
  }

  function writeHintTokens(store, tokens, storage) {
    store.meta = Object.assign({}, store.meta || {}, {
      hintTokens: { balance: tokens.balance, lastGrantDate: tokens.lastGrantDate },
    });
    return saveStore(store, storage);
  }

  /**
   * Grant one token for the first clear of UTC todayKey. Callers must only call this when
   * the date was not cleared before this clear and the played date is today.
   * Returns { granted, full, notice: "granted" | "full" | null, balance, saved }.
   */
  function grantDailyHintToken(todayKey, storage = typeof localStorage !== "undefined" ? localStorage : null) {
    const key = String(todayKey || utcDateKey());
    const store = loadStore(storage);
    const cur = hintTokenState(store);
    if (cur.lastGrantDate === key) {
      return { granted: false, full: cur.balance >= HINT_TOKEN_MAX, notice: null, balance: cur.balance, saved: false };
    }
    if (cur.balance >= HINT_TOKEN_MAX) {
      const saved = writeHintTokens(store, { balance: HINT_TOKEN_MAX, lastGrantDate: key }, storage);
      return { granted: false, full: true, notice: saved ? "full" : null, balance: HINT_TOKEN_MAX, saved };
    }
    const next = cur.balance + 1;
    const saved = writeHintTokens(store, { balance: next, lastGrantDate: key }, storage);
    if (!saved) return { granted: false, full: false, notice: null, balance: cur.balance, saved: false };
    return { granted: true, full: false, notice: "granted", balance: next, saved: true };
  }

  /** Spend one token. Returns { ok, balance }. Fails (no change) when balance is 0 or the write fails. */
  function spendHintToken(storage = typeof localStorage !== "undefined" ? localStorage : null) {
    const store = loadStore(storage);
    const cur = hintTokenState(store);
    if (cur.balance < 1) return { ok: false, balance: cur.balance };
    const next = cur.balance - 1;
    const saved = writeHintTokens(store, { balance: next, lastGrantDate: cur.lastGrantDate }, storage);
    if (!saved) return { ok: false, balance: cur.balance };
    return { ok: true, balance: next };
  }

  return {
    STORAGE_KEY,
    EXCLUDED_TUTORIAL_IDS,
    DEFAULT_POOL,
    DOMAIN_LABELS,
    localDateKey,
    utcDateKey,
    utcYearMonth,
    parseDateKey,
    addDays,
    hashDate,
    domainOfLevelId,
    challengeForDate,
    ROTATION_V2_START,
    HARD_LEVEL_IDS,
    rotationIndex,
    DAILY_DIFFICULTY,
    difficultyOf,
    emptyStore,
    loadStore,
    saveStore,
    recordClear,
    isCleared,
    computeStreak,
    calendarMonth,
    monthLabel,
    daysInMonth,
    computeStars,
    starsGlyph,
    firstClearOf,
    buildResultText,
    HINT_TOKEN_MAX,
    hintTokenState,
    grantDailyHintToken,
    spendHintToken,
  };
})();

export default DailyChallenge;
