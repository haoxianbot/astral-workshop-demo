/**
 * B-99 — restricted storage / sandboxed iframe hardening.
 * Returns the native Web Storage when it is usable, so normal environments behave exactly as before.
 * When the native storage is missing-but-blocked, throws SecurityError (opaque-origin sandbox,
 * Safari ITP, Firefox Strict), or a method throws (SecurityError / QuotaExceededError), returns a
 * shared in-memory Storage-compatible object for the rest of the session.
 * When the global is simply absent (e.g. Node unit tests), returns null, matching the previous
 * `typeof localStorage !== "undefined" ? localStorage : null` default.
 * Adds no storage keys.
 */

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
