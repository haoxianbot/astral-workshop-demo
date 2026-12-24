import { I18n } from "./i18n.js";
/**
 * PR-D — Anonymous play diagnostics summary (zero PII).
 * Pure functions; host supplies progress + session counters.
 * Never includes device IDs, IP, names, accounts, cookies, or precise location.
 */
export const AnonDiag = (() => {
  const VERSION = "v0.1.0";
  const FORBIDDEN_KEYS = [
    "deviceid",
    "device_id",
    "uuid",
    "udid",
    "imei",
    "idfa",
    "gaid",
    "androidid",
    "advertisingid",
    "ip",
    "ipaddress",
    "email",
    "phone",
    "name",
    "username",
    "account",
    "userid",
    "user_id",
    "cookie",
    "token",
    "auth",
    "location",
    "gps",
    "lat",
    "lon",
    "latitude",
    "longitude",
    "ssid",
    "mac",
    "fingerprint",
  ];

  function viewportClass(width, height) {
    const w = Number(width) || 0;
    const h = Number(height) || 0;
    const short = Math.min(w, h);
    const long = Math.max(w, h);
    const orient = w >= h ? "landscape" : "portrait";
    // Avoid English tokens that collide with PII scanners (e.g. "phone")
    let form = "handset";
    if (short >= 700) form = "slate";
    else if (short >= 500 && long >= 900) form = "wide-handset";
    return `${form}-${orient}`;
  }

  function domainOf(levelId) {
    const id = String(levelId || "");
    if (id.startsWith("east")) return "east";
    if (id.startsWith("south")) return "south";
    if (id.startsWith("west")) return "west";
    if (id.startsWith("hxm") || id.startsWith("fusion") || id.startsWith("hub") || id.startsWith("seam")) {
      return "seam";
    }
    if (id.startsWith("hidden") || id.startsWith("hx_")) return "hidden";
    return "north";
  }

  function sanitizeProgress(progress) {
    const out = {};
    const src = progress && typeof progress === "object" ? progress : {};
    for (const [id, entry] of Object.entries(src)) {
      if (!entry || typeof entry !== "object") continue;
      // Skip non-level keys
      if (id === "hiddenPreview" || id.indexOf(".") >= 0) continue;
      out[id] = {
        cleared: !!entry.cleared,
        clearMode: entry.clearMode === "hinted" ? "hinted" : entry.cleared ? "solo" : "—",
        bestSteps: entry.bestSteps != null ? entry.bestSteps | 0 : null,
        stars: entry.stars != null ? entry.stars | 0 : null,
        hintsUsedMax: entry.hintsUsedMax != null ? entry.hintsUsedMax | 0 : 0,
      };
    }
    return out;
  }

  // I22 F-ITCHM-05: summary text per locale. zh-CN keeps the original wording byte-for-byte;
  // locales without an entry fall back to zh-CN (unchanged behaviour).
  const SUMMARY_TEXT = {
    "zh-CN": {
      header: "失序的天文工坊 · 匿名卡关/步数摘要",
      compliance: "（完全匿名 · 仅在你主动点击复制时生成 · 不自动上传）",
      version: "版本",
      platform: "平台",
      viewport: "视口类别",
      cleared: "已通关",
      notCleared: "未通关",
      levelLine: (id, status, mode, best, stars, hints) =>
        id + ": " + status + " · 模式=" + mode + " · 最优步=" + best + " · 星=" + stars + " · 提示峰值=" + hints,
      total: (c, n, solo, hinted) => "通关合计 " + c + "/" + n + "（独立 " + solo + " · 提示通关 " + hinted + "）",
      domain: (d, c, n, solo, hinted) => "分域 " + d + ": " + c + "/" + n + "（独立 " + solo + " · 提示 " + hinted + "）",
      stuck: "卡关/死局提示次数",
      resets: "重置次数",
      hintOpens: "提示面板打开次数",
      footer: "本摘要不含设备标识、网络地址、姓名、账号、浏览凭证或定位信息。",
      anonymousMarker: "完全匿名",
      noUploadMarker: "不自动上传",
    },
    en: {
      header: "Astral Workshop · Anonymous move and dead-end summary",
      compliance: "(Fully anonymous · Created only when you choose Copy · Never uploaded automatically)",
      version: "Version",
      platform: "Platform",
      viewport: "Viewport class",
      cleared: "cleared",
      notCleared: "not cleared",
      levelLine: (id, status, mode, best, stars, hints) =>
        id + ": " + status + " · Mode=" + mode + " · Best moves=" + best + " · Stars=" + stars + " · Most hints used=" + hints,
      total: (c, n, solo, hinted) => "Cleared total " + c + "/" + n + " (unaided " + solo + " · with hints " + hinted + ")",
      domain: (d, c, n, solo, hinted) => "Realm " + d + ": " + c + "/" + n + " (unaided " + solo + " · with hints " + hinted + ")",
      stuck: "Dead-end hints shown",
      resets: "Resets",
      hintOpens: "Hint panel opens",
      footer: "No device identifiers, network addresses, names, accounts, browser credentials, or positioning data are included.",
      anonymousMarker: "Fully anonymous",
      noUploadMarker: "Never uploaded automatically",
    },
  };

  function summaryText(locale) {
    const id = String(locale || "");
    if (id === "en" || id.toLowerCase().startsWith("en-")) return SUMMARY_TEXT.en;
    return SUMMARY_TEXT["zh-CN"];
  }

  function buildSummary(opts) {
    const o = opts || {};
    const L = summaryText(o.locale);
    const progress = sanitizeProgress(o.progress);
    const levelIds = Array.isArray(o.levelIds) && o.levelIds.length
      ? o.levelIds.slice()
      : Object.keys(progress).sort();
    const diag = o.diagStats && typeof o.diagStats === "object" ? o.diagStats : {};
    const resets = diag.resets | 0;
    const stuckEvents = diag.stuckEvents | 0;
    const hintOpens = diag.hintOpens | 0;
    const version = String(o.version || VERSION);
    const platform = String(o.platform || "web-offline");
    const vp = viewportClass(o.viewportWidth, o.viewportHeight);

    let cleared = 0;
    let solo = 0;
    let hinted = 0;
    const lines = [];
    lines.push(L.header);
    lines.push(L.compliance);
    lines.push(L.version + " " + version);
    lines.push(L.platform + " " + platform);
    lines.push(L.viewport + " " + vp);
    lines.push("---");

    const byDomain = {};
    for (const id of levelIds) {
      const e = progress[id] || {};
      const dom = domainOf(id);
      byDomain[dom] = byDomain[dom] || { cleared: 0, total: 0, solo: 0, hinted: 0 };
      byDomain[dom].total += 1;
      const isCleared = !!e.cleared;
      if (isCleared) {
        cleared += 1;
        byDomain[dom].cleared += 1;
        if (e.clearMode === "hinted") {
          hinted += 1;
          byDomain[dom].hinted += 1;
        } else {
          solo += 1;
          byDomain[dom].solo += 1;
        }
      }
      const best = e.bestSteps != null ? String(e.bestSteps) : "—";
      const stars = e.stars != null ? String(e.stars) : "—";
      const mode = isCleared ? e.clearMode : L.notCleared;
      const hints = e.hintsUsedMax | 0;
      lines.push(
        L.levelLine(id, isCleared ? L.cleared : L.notCleared, mode, best, stars, hints)
      );
    }

    lines.push("---");
    lines.push(L.total(cleared, levelIds.length, solo, hinted));
    const domOrder = ["north", "east", "south", "west", "seam", "hidden"];
    for (const d of domOrder) {
      const b = byDomain[d];
      if (!b) continue;
      lines.push(L.domain(d, b.cleared, b.total, b.solo, b.hinted));
    }
    lines.push(L.stuck + " " + stuckEvents);
    lines.push(L.resets + " " + resets);
    lines.push(L.hintOpens + " " + hintOpens);
    lines.push("---");
    lines.push(L.footer);

    return lines.join("\n");
  }

  function containsForbidden(text) {
    const lower = String(text || "").toLowerCase();
    const hits = [];
    for (const key of FORBIDDEN_KEYS) {
      // word-ish boundary: forbid key=value or key: patterns, not Chinese prose
      const re = new RegExp(`(?:^|[^a-z0-9_])${key}(?:[^a-z0-9_]|$)`, "i");
      if (re.test(lower)) hits.push(key);
    }
    // Explicit PII-looking tokens
    if (/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(lower)) hits.push("ipv4-like");
    if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(lower)) hits.push("email-like");
    return hits;
  }

  function validateSummary(text) {
    const hits = containsForbidden(text);
    const s = String(text);
    const locales = Object.values(SUMMARY_TEXT);
    const okHeader = locales.some((L) => s.indexOf(L.anonymousMarker) >= 0);
    const okNoUpload = locales.some((L) => s.indexOf(L.noUploadMarker) >= 0);
    return {
      ok: hits.length === 0 && okHeader && okNoUpload,
      forbiddenHits: hits,
      okHeader,
      okNoUpload,
    };
  }

  return {
    VERSION,
    FORBIDDEN_KEYS,
    viewportClass,
    domainOf,
    sanitizeProgress,
    buildSummary,
    containsForbidden,
    validateSummary,
  };
})();

export default AnonDiag;
