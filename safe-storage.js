/**
 * B-99 — restricted storage / sandboxed iframe hardening.
 * B-105 — Playgama Bridge storage mirror backend (strictly 0 native Web Storage touches on playgama).
 *
 * Returns the native Web Storage when it is usable, so normal environments behave exactly as before.
 * When the native storage is missing-but-blocked, throws SecurityError (opaque-origin sandbox,
 * Safari ITP, Firefox Strict), or a method throws (SecurityError / QuotaExceededError), returns a
 * shared in-memory Storage-compatible object for the rest of the session.
 * When the global is simply absent (e.g. Node unit tests), returns null, matching the previous
 * `typeof localStorage !== "undefined" ? localStorage : null` default.
 * On the Playgama portal (`window.__ASTRAL_PORTAL__ === "playgama"`), `safeLocalStorage()` and
 * `safeSessionStorage()` never touch `window.localStorage` or `window.sessionStorage`: reads are
 * served synchronously from the in-memory mirror preloaded via `bridge.storage.get(...)`, and writes
 * update the mirror synchronously while firing async `bridge.storage.set` / `bridge.storage.delete`.
 * Adds no storage keys.
 */

export const PLAYGAMA_STORAGE_KEYS = Object.freeze([
  "astral_workshop_progress_v1",
  "astral_workshop_progress_v1.hiddenPreview",
  "astral_workshop_narrative_flags_v1",
  "astral_workshop_daily_v1",
  "astral_workshop_diag_v1",
  "astral_workshop_locale_v1",
  "astral_workshop_muted_v1",
  "astral_workshop_bgm_vol_v1",
  "astral_workshop_sfx_vol_v1",
  "astral_workshop_privacy_ack_v1",
  "astral_workshop_reduced_motion_v1",
  "astral_low_power_v1",
]);

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      const k = String(key);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(String(key));
    },
    clear() {
      map.clear();
    },
    key(index) {
      const i = Number(index);
      if (!Number.isInteger(i) || i < 0 || i >= map.size) return null;
      return Array.from(map.keys())[i];
    },
    get length() {
      return map.size;
    },
  };
}

const slots = {
  localStorage: { memory: null, wrapper: null, degraded: false },
  sessionStorage: { memory: null, wrapper: null, degraded: false },
};

const playgamaState = {
  local: null,
  session: null,
  boundConfig: null,
};

function getHost() {
  try {
    return typeof window !== "undefined" && window ? window : globalThis;
  } catch (_) {
    return globalThis;
  }
}

function isPlaygamaPortal() {
  try {
    const host = getHost();
    if (!host) return false;
    if (host.__ASTRAL_PORTAL__ === "playgama") return true;
    if (host.__ASTRAL_PLAYGAMA_STORAGE__) return true;
  } catch (_) {}
  return false;
}

function coerceStorageValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch (_) {
    return String(v);
  }
}

function createPlaygamaLocalStorage(cfg) {
  const map = new Map();
  const initial = cfg && cfg.data && typeof cfg.data === "object" ? cfg.data : null;
  if (initial) {
    for (const [k, raw] of Object.entries(initial)) {
      const v = coerceStorageValue(raw);
      if (v !== null) map.set(String(k), v);
    }
  }
  function getBridgeStorage() {
    if (!cfg || cfg.writeEnabled === false) return null;
    try {
      const host = getHost();
      const b = (cfg && cfg.bridge) || (host && (host.bridge || host.playgamaBridge));
      if (!b || !b.storage) return null;
      if (cfg.writeEnabled !== true && b.isInitialized === false) return null;
      return b.storage;
    } catch (_) {
      return null;
    }
  }
  function fireAsync(fn) {
    try {
      const p = fn();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (_) {}
  }
  return {
    getItem(key) {
      const k = String(key);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(key, value) {
      const k = String(key);
      const v = String(value);
      map.set(k, v);
      const st = getBridgeStorage();
      if (st && typeof st.set === "function") {
        fireAsync(() => st.set(k, v));
      }
    },
    removeItem(key) {
      const k = String(key);
      map.delete(k);
      const st = getBridgeStorage();
      if (st && typeof st.delete === "function") {
        fireAsync(() => st.delete(k));
      }
    },
    clear() {
      const keys = Array.from(map.keys());
      map.clear();
      const st = getBridgeStorage();
      if (keys.length && st && typeof st.delete === "function") {
        fireAsync(() => st.delete(keys));
      }
    },
    key(index) {
      const i = Number(index);
      if (!Number.isInteger(i) || i < 0 || i >= map.size) return null;
      return Array.from(map.keys())[i];
    },
    get length() {
      return map.size;
    },
  };
}

function playgamaStorage(kind) {
  if (kind === "sessionStorage") {
    if (!playgamaState.session) playgamaState.session = createMemoryStorage();
    return playgamaState.session;
  }
  const host = getHost();
  const cfg = (host && host.__ASTRAL_PLAYGAMA_STORAGE__) || null;
  if (!playgamaState.local || playgamaState.boundConfig !== cfg) {
    playgamaState.boundConfig = cfg;
    playgamaState.local = createPlaygamaLocalStorage(cfg);
  }
  return playgamaState.local;
}

export function resetPlaygamaStorageForTest() {
  playgamaState.local = null;
  playgamaState.session = null;
  playgamaState.boundConfig = null;
}

function memoryFor(slot) {
  if (!slot.memory) slot.memory = createMemoryStorage();
  return slot.memory;
}

function nativeOf(kind) {
  // Accessing window.localStorage itself throws SecurityError in sandboxed documents.
  const host = typeof window !== "undefined" && window ? window : globalThis;
  const native = host[kind];
  return native == null ? null : native;
}

function snapshotInto(native, memory) {
  try {
    const n = native.length | 0;
    for (let i = 0; i < n; i++) {
      const k = native.key(i);
      if (k == null) continue;
      const v = native.getItem(k);
      if (v != null) memory.setItem(k, v);
    }
  } catch (_) {}
}

function wrapperFor(kind, slot, native) {
  if (slot.wrapper && slot.wrapper.__native === native) return slot.wrapper.api;
  const degrade = () => {
    if (slot.degraded) return;
    slot.degraded = true;
    snapshotInto(native, memoryFor(slot));
  };
  const call = (method, args, fallback) => {
    if (!slot.degraded) {
      try {
        return native[method].apply(native, args);
      } catch (_) {
        degrade();
      }
    }
    return memoryFor(slot)[method](...args) ?? fallback;
  };
  const api = {
    getItem(key) {
      const v = call("getItem", [key], null);
      return v === undefined ? null : v;
    },
    setItem(key, value) {
      call("setItem", [key, value]);
    },
    removeItem(key) {
      call("removeItem", [key]);
    },
    clear() {
      call("clear", []);
    },
    key(index) {
      const v = call("key", [index], null);
      return v === undefined ? null : v;
    },
    get length() {
      if (!slot.degraded) {
        try {
          return native.length;
        } catch (_) {
          degrade();
        }
      }
      return memoryFor(slot).length;
    },
  };
  slot.wrapper = { __native: native, api };
  return api;
}

function safeStorage(kind) {
  if (isPlaygamaPortal()) return playgamaStorage(kind);
  const slot = slots[kind];
  let native;
  try {
    native = nativeOf(kind);
  } catch (_) {
    return memoryFor(slot);
  }
  if (!native) {
    // Absent global (Node) keeps the old null default; a present-but-null storage falls back to memory.
    try {
      const host = typeof window !== "undefined" && window ? window : globalThis;
      if (!(kind in host)) return null;
    } catch (_) {}
    return memoryFor(slot);
  }
  if (slot.degraded && slot.wrapper && slot.wrapper.__native === native) return memoryFor(slot);
  // Probe readability without writing anything.
  try {
    void native.length;
  } catch (_) {
    return memoryFor(slot);
  }
  return wrapperFor(kind, slot, native);
}

export function safeLocalStorage() {
  return safeStorage("localStorage");
}

export function safeSessionStorage() {
  return safeStorage("sessionStorage");
}

export { createMemoryStorage };
