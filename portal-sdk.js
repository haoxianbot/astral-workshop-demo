/**
 * Wave 4 — Unified H5 Portal SDK adapter (none / poki / crazygames / itch / gamedistribution / gamepix / y8).
 * Safe offline default ("none"): zero network calls, zero behavioral change for
 * TapTap / standalone / Capacitor builds.
 * In portal builds, bridges lifecycle, audio mute-on-ad, midgame breaks, and
 * rewarded hint breaks with strict Poki & CrazyGames QA invariants.
 */

export const PORTAL_PLATFORMS = Object.freeze(["none", "poki", "crazygames", "itch", "gamedistribution", "gamepix", "y8"]);
export const DEFAULT_COMMERCIAL_COOLDOWN_MS = 180_000;
export const DEFAULT_COMMERCIAL_MIN_CLEARS = 3;
// GameDistribution only: earlier first mid-roll (2 clears, 75 s cooldown). Other portals keep the defaults.
export const GD_COMMERCIAL_COOLDOWN_MS = 75_000;
export const GD_COMMERCIAL_MIN_CLEARS = 2;
export const GD_AD_TIMEOUT_MS = 60_000;
// GD pre-roll / mid-roll: if no SDK_GAME_PAUSE arrives within this window and showAd() has not
// settled, the ad is treated as "not started" and the game is released immediately.
export const GD_AD_START_WINDOW_MS = 4_000;
export const GD_REWARDED_TIMEOUT_MS = 120_000;
// GamePix SDK v3: ads.interstitial()/ads.reward() return a Promise and the SDK itself calls the
// registered pause/resume handlers around an ad. If no pause arrives and the Promise has not
// settled within this window, the ad is treated as "not started" (blocked / hung) and released.
export const GAMEPIX_AD_START_WINDOW_MS = 4_500;
// Once pause arrived (ad really started) a normally playing ad may last well over 5 s;
// only this long upper bound releases a started-but-never-finished ad.
export const GAMEPIX_AD_PLAY_TIMEOUT_MS = 120_000;
// Manual lifecycle: lifecycle.loaded() is documented to resolve even without a Player;
// this bound only guards against a broken SDK.
export const GAMEPIX_LOADED_TIMEOUT_MS = 4_000;
// Y8 Minimal SDK 2.0: showAd() fires beforeAd only when an ad is about to show, afterAd when the
// break ends, and adBreakDone for every accepted break. If neither beforeAd nor adBreakDone arrives
// within this window (ad blocker / SDK never loaded / hung), the break is treated as "not started".
export const Y8_AD_START_WINDOW_MS = 4_500;
// Once beforeAd arrived the ad is really playing; only this long upper bound releases it.
export const Y8_AD_PLAY_TIMEOUT_MS = 120_000;
// Rewarded: overall upper bound once the rewarded ad started (beforeAd).
export const Y8_REWARDED_PLAY_TIMEOUT_MS = 120_000;
export const Y8_APP_ID_PLACEHOLDER = "Y8_APP_ID_PLACEHOLDER";
export const Y8_GAME_ID_PLACEHOLDER = "Y8_GAME_ID_PLACEHOLDER";

function normalizePlatform(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "poki" || s === "crazygames" || s === "itch" || s === "gamedistribution" || s === "gamepix" || s === "y8") return s;
  return "none";
}

function withTimeout(promise, ms, fallbackVal) {
  let timer = 0;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallbackVal),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackVal), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Create a PortalSDK instance bound to a host global object (window in browser, mock in tests).
 * @param {{ win?: any, now?: () => number, commercialCooldownMs?: number, commercialMinClears?: number }} [opts]
 */
export function createPortalSDK(opts = {}) {
  const getWin = () => opts.win ?? (typeof window !== "undefined" ? window : null);
  const nowFn = typeof opts.now === "function" ? opts.now : () => Date.now();
  const commercialCooldownMsOpt = opts.commercialCooldownMs;
  const commercialMinClearsOpt = opts.commercialMinClears;
  const commercialCooldownMs = commercialCooldownMsOpt ?? DEFAULT_COMMERCIAL_COOLDOWN_MS;
  const commercialMinClears = commercialMinClearsOpt ?? DEFAULT_COMMERCIAL_MIN_CLEARS;
  function cooldownMsFor(platform) {
    if (commercialCooldownMsOpt != null) return commercialCooldownMsOpt;
    return platform === "gamedistribution" ? GD_COMMERCIAL_COOLDOWN_MS : DEFAULT_COMMERCIAL_COOLDOWN_MS;
  }
  function minClearsFor(platform) {
    if (commercialMinClearsOpt != null) return commercialMinClearsOpt;
    return platform === "gamedistribution" ? GD_COMMERCIAL_MIN_CLEARS : DEFAULT_COMMERCIAL_MIN_CLEARS;
  }

  let initialized = false;
  let sdkReady = false;
  let loadingDone = false;
  let gameplayActive = false;
  let adInFlight = false;
  let clearsCount = 0;
  let clearsAtLastCommercial = 0;
  let lastCommercialAt = 0;
  /** @type {(reason: string, suspended: boolean) => void} */
  let audioSuspendCb = () => {};
  // CrazyGames v3: SDK may arrive after PortalSDK.init (async/late <script>).
  // Lifecycle calls made before sdkReady are remembered and replayed once ready.
  let cgInitStarted = false;
  let cgInitPromise = null;
  let cgWatchStarted = false;
  let cgLoadingStartSent = false;
  let cgLoadingStopSent = false;
  let cgGameplaySent = false; // whether the platform currently sees gameplay as started
  let cgHappyPending = false;
  let cgMuteListenerBound = false;
  let cgPlatformMuted = false;
  const CG_SDK_WAIT_MS = 60_000;
  const CG_SDK_POLL_MS = 100;

  function detectPlatform() {
    const w = getWin();
    if (!w) return "none";
    if (w.__ASTRAL_PORTAL__) return normalizePlatform(w.__ASTRAL_PORTAL__);
    try {
      const search = w.location && typeof w.location.search === "string" ? w.location.search : "";
      if (search) {
        const q = new URLSearchParams(search).get("portal");
        if (q) return normalizePlatform(q);
      }
    } catch (_) {}
    return "none";
  }

  function isPortal() {
    return detectPlatform() !== "none";
  }

  function hasAds() {
    const p = detectPlatform();
    return p === "poki" || p === "crazygames" || p === "gamedistribution" || p === "gamepix" || p === "y8";
  }

  function setAudioSuspended(on) {
    try {
      audioSuspendCb("ad", !!on);
    } catch (_) {}
  }

  // GameDistribution HTML5 SDK: events arrive via GD_OPTIONS.onEvent, which the
  // portal build installs in <head> before the SDK script. Events fired before this
  // module (or before init) are queued on window.__ASTRAL_GD_BRIDGE__.queue and drained here.
  let gdPaused = false; // SDK_GAME_PAUSE seen, no matching SDK_GAME_START yet
  let gdRewardedWaiter = null; // { complete: boolean } while a rewarded ad runs
  let gdLastAdOutcome = null; // outcome of the last GD commercial ad that was not shown
  const GD_REWARDED_SETTLE_MS = 500;
  // The GD ad request currently being awaited (pre-roll / mid-roll / rewarded), or null.
  // SDK_GAME_PAUSE / SDK_ERROR route to it; once finished, late events/settles are no-ops for it.
  let gdActiveAd = null;

  /**
   * Wait for one GD showAd() call.
   * kind "commercial" (pre-roll / mid-roll): GD_AD_START_WINDOW_MS start window; if neither
   *   SDK_GAME_PAUSE nor settle happens inside it -> "not_started". After PAUSE -> wait up to
   *   GD_AD_TIMEOUT_MS for settle / SDK_GAME_START.
   * kind "rewarded": unchanged overall limit GD_REWARDED_TIMEOUT_MS; settle gets a short grace
   *   period for SDK_REWARDED_WATCH_COMPLETE.
   * SDK_ERROR ends the wait immediately for every kind.
   * Resolves { outcome, started }.
   */
  function waitForGdAd(p, kind, rewardedWaiter) {
    return new Promise((resolve) => {
      const req = { kind, started: gdPaused, finished: false, timers: [], rewardedWaiter: rewardedWaiter || null };
      const finish = (outcome) => {
        if (req.finished) return;
        req.finished = true;
        for (const t of req.timers) clearTimeout(t);
        req.timers = [];
        if (gdActiveAd === req) gdActiveAd = null;
        resolve({ outcome, started: req.started });
      };
      req.finish = finish;
      req.onPause = () => {
        if (req.finished || req.started) return;
        req.started = true;
        if (kind === "commercial") {
          for (const t of req.timers) clearTimeout(t);
          req.timers = [setTimeout(() => finish("timeout"), GD_AD_TIMEOUT_MS)];
        }
      };
      gdActiveAd = req;
      if (kind === "commercial") {
        req.timers.push(
          req.started
            ? setTimeout(() => finish("timeout"), GD_AD_TIMEOUT_MS)
            : setTimeout(() => { if (!req.started) finish("not_started"); }, GD_AD_START_WINDOW_MS),
        );
      } else {
        req.timers.push(setTimeout(() => finish("timeout"), GD_REWARDED_TIMEOUT_MS));
      }
      Promise.resolve(p).then(
        () => {
          if (kind === "rewarded" && !req.finished && !(rewardedWaiter && rewardedWaiter.complete)) {
            req.timers.push(setTimeout(() => finish("settled"), GD_REWARDED_SETTLE_MS));
            return;
          }
          finish("done");
        },
        () => finish("error"),
      );
    });
  }

  function handleGdEvent(ev) {
    try {
      if (detectPlatform() !== "gamedistribution") return;
      const name = ev && typeof ev === "object" ? ev.name : ev;
      if (name === "SDK_READY") {
        sdkReady = true;
      } else if (name === "SDK_GAME_PAUSE") {
        // Mandatory: pause + mute while an ad plays. Pause is exposed via isAdInFlight(),
        // which the game already uses to gate rendering / scene motion.
        gdPaused = true;
        setAudioSuspended(true);
        if (gdActiveAd) gdActiveAd.onPause();
      } else if (name === "SDK_ERROR") {
        // Critical SDK error: stop waiting for any ad and restore audio/state right away.
        if (gdActiveAd) gdActiveAd.finish("sdk_error");
        gdPaused = false;
        if (!adInFlight) setAudioSuspended(false);
      } else if (name === "SDK_GAME_START") {
        const wasPaused = gdPaused;
        gdPaused = false;
        // After the ad really started, SDK_GAME_START ends the wait even if the Promise lags.
        // Deferred so a Promise rejection dispatched alongside START still decides the outcome.
        if (wasPaused && gdActiveAd && gdActiveAd.started) {
          const req = gdActiveAd;
          setTimeout(() => { if (gdActiveAd === req) req.finish("done"); }, 0);
        }
        // While one of our ad requests is awaiting, its finally restores audio.
        if (!adInFlight) setAudioSuspended(false);
      } else if (name === "SDK_REWARDED_WATCH_COMPLETE") {
        if (gdRewardedWaiter) {
          gdRewardedWaiter.complete = true;
          if (gdActiveAd && gdActiveAd.kind === "rewarded" && gdActiveAd.rewardedWaiter === gdRewardedWaiter) {
            gdActiveAd.finish("complete");
          }
        }
      }
    } catch (_) {}
  }

  function gdBridgeTarget() {
    const w = getWin();
    if (!w) return null;
    try {
      if (!w.__ASTRAL_GD_BRIDGE__ || typeof w.__ASTRAL_GD_BRIDGE__ !== "object") {
        w.__ASTRAL_GD_BRIDGE__ = { queue: [], handler: null };
      }
      const b = w.__ASTRAL_GD_BRIDGE__;
      if (!Array.isArray(b.queue)) b.queue = [];
      return b;
    } catch (_) {
      return null;
    }
  }

  /** Attach our event handler and replay queued early events. Idempotent. */
  function attachGdBridge() {
    const w = getWin();
    if (!w || detectPlatform() !== "gamedistribution") return;
    try {
      const b = gdBridgeTarget();
      if (b) b.handler = handleGdEvent;
      // No head bridge (e.g. ?portal=gamedistribution on a dev build): chain onto GD_OPTIONS.onEvent.
      const opts = w.GD_OPTIONS;
      if (opts && typeof opts === "object" && !opts.__astralGdChained) {
        const prev = opts.onEvent;
        const chained = function (ev) {
          try {
            if (typeof prev === "function" && prev !== chained) prev(ev);
          } catch (_) {}
          // If the head bridge already forwards to our handler, avoid double delivery.
          const bb = w.__ASTRAL_GD_BRIDGE__;
          if (!(bb && bb.__headBridge && typeof prev === "function")) handleGdEvent(ev);
        };
        opts.onEvent = chained;
        opts.__astralGdChained = true;
      }
      if (b && b.queue.length) {
        const pending = b.queue.splice(0, b.queue.length);
        for (const ev of pending) handleGdEvent(ev);
      }
    } catch (_) {}
  }

  function gdSdk() {
    const w = getWin();
    try {
      const g = w && w.gdsdk;
      return g && typeof g.showAd === "function" ? g : null;
    } catch (_) {
      return null;
    }
  }

  function cgSdk() {
    const w = getWin();
    return (w && w.CrazyGames && w.CrazyGames.SDK) || null;
  }

  function cgGame() {
    // Never touch SDK.game before init resolved: the v3 SDK logs
    // "CrazySDK is not initialized yet" and throws.
    if (!sdkReady || detectPlatform() !== "crazygames") return null;
    const sdk = cgSdk();
    return (sdk && sdk.game) || null;
  }

  function cgCall(name) {
    try {
      const g = cgGame();
      if (g && typeof g[name] === "function") g[name]();
    } catch (_) {}
  }

  function applyCgPlatformMute(muted) {
    cgPlatformMuted = !!muted;
    try {
      // Separate system-suspend reason: does not touch the user's own mute preference.
      audioSuspendCb("crazygames-mute", cgPlatformMuted);
    } catch (_) {}
  }

  function syncCgPlatformMute(sdk) {
    try {
      const g = sdk && sdk.game;
      if (!g) return;
      const st = g.settings;
      if (st && typeof st.muteAudio !== "undefined") applyCgPlatformMute(!!st.muteAudio);
      if (!cgMuteListenerBound && typeof g.addSettingsChangeListener === "function") {
        cgMuteListenerBound = true;
        g.addSettingsChangeListener((next) => {
          try {
            const src = next && typeof next.muteAudio !== "undefined" ? next : g.settings;
            if (src && typeof src.muteAudio !== "undefined") applyCgPlatformMute(!!src.muteAudio);
          } catch (_) {}
        });
      }
    } catch (_) {}
  }

  /** Replay remembered lifecycle state to the platform, in order, without duplicates. */
  function syncCgLifecycle() {
    if (!sdkReady || detectPlatform() !== "crazygames") return;
    if (!cgLoadingStartSent) {
      cgLoadingStartSent = true;
      cgCall("loadingStart");
    }
    if (loadingDone && !cgLoadingStopSent) {
      cgLoadingStopSent = true;
      cgCall("loadingStop");
    }
    if (gameplayActive && !adInFlight && !cgGameplaySent) {
      cgGameplaySent = true;
      cgCall("gameplayStart");
    } else if ((!gameplayActive || adInFlight) && cgGameplaySent) {
      cgGameplaySent = false;
      cgCall("gameplayStop");
    }
    if (cgHappyPending) {
      cgHappyPending = false;
      cgCall("happytime");
    }
  }

  function onCgInitialized() {
    sdkReady = true;
    syncCgPlatformMute(cgSdk());
    syncCgLifecycle();
  }

  /** Start SDK.init() at most once. Resolves true when initialized. Late completion still marks ready. */
  function startCgInit(sdk) {
    if (cgInitPromise) return cgInitPromise;
    cgInitStarted = true;
    let p;
    try {
      p = Promise.resolve(sdk.init());
    } catch (e) {
      p = Promise.reject(e);
    }
    cgInitPromise = p.then(
      () => {
        onCgInitialized();
        return true;
      },
      () => {
        sdkReady = false;
        return false;
      },
    );
    return cgInitPromise;
  }

  /** SDK <script> not present yet at init(): watch for it and init once it arrives. */
  function watchForCgSdk() {
    if (cgWatchStarted) return;
    cgWatchStarted = true;
    const w = getWin();
    if (!w) return;
    let timer = 0;
    let waited = 0;
    const tryNow = () => {
      if (cgInitStarted) return true;
      const sdk = cgSdk();
      if (sdk && typeof sdk.init === "function") {
        startCgInit(sdk);
        return true;
      }
      return false;
    };
    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = 0;
      }
    };
    const onScript = () => {
      if (tryNow()) stop();
    };
    try {
      const doc = w.document;
      if (doc && typeof doc.querySelectorAll === "function") {
        doc.querySelectorAll('script[src*="crazygames-sdk"]').forEach((el) => {
          el.addEventListener("load", onScript);
        });
      }
    } catch (_) {}
    if (typeof w.addEventListener === "function") w.addEventListener("load", onScript);
    timer = setInterval(() => {
      waited += CG_SDK_POLL_MS;
      if (tryNow() || waited >= CG_SDK_WAIT_MS) stop();
    }, CG_SDK_POLL_MS);
  }

  // GamePix HTML5 SDK v3 (window.GamePix). Pause/resume arrive through GamePix.events.on.
  let gpxPaused = false; // a GamePix pause seen, no matching resume yet
  let gpxHandlersBound = false;
  let gpxLoaded = false; // lifecycle.loaded() resolved (manual lifecycle)
  let gpxLoadedPromise = null;
  let gpxGameStartSent = false;
  let gpxActiveAd = null; // the GamePix ad request currently awaited, or null
  let gpxAbandoned = false; // last request was released by our timeout; ignore its late pause
  const gpxPendingLifecycle = [];

  function gpxSdk() {
    const w = getWin();
    try {
      const g = w && w.GamePix;
      return g && typeof g === "object" ? g : null;
    } catch (_) {
      return null;
    }
  }

  function gpxAds() {
    const g = gpxSdk();
    try {
      return g && g.ads && typeof g.ads === "object" ? g.ads : null;
    } catch (_) {
      return null;
    }
  }

  function setGpxPlatformPaused(on) {
    try {
      // Separate system-suspend reason so it never clears the user's own mute preference.
      audioSuspendCb("gamepix-pause", !!on);
    } catch (_) {}
  }

  function onGpxPause() {
    if (detectPlatform() !== "gamepix") return;
    // Late pause from an ad we already released by timeout: do not freeze the game.
    if (gpxAbandoned && !gpxActiveAd) return;
    gpxPaused = true;
    setGpxPlatformPaused(true);
    if (gpxActiveAd) gpxActiveAd.onPause();
  }

  function onGpxResume() {
    if (detectPlatform() !== "gamepix") return;
    const wasPaused = gpxPaused;
    gpxPaused = false;
    gpxAbandoned = false;
    setGpxPlatformPaused(false);
    // Documented: resume fires just before the ad Promise resolves.
    if (wasPaused && gpxActiveAd && gpxActiveAd.started) gpxActiveAd.onResume();
  }

  function bindGpxHandlers() {
    if (gpxHandlersBound || detectPlatform() !== "gamepix") return false;
    const g = gpxSdk();
    if (!g) return false;
    try {
      if (g.events && typeof g.events.on === "function") {
        g.events.on("pause", onGpxPause);
        g.events.on("resume", onGpxResume);
      } else if (typeof g.addEventListener === "function") {
        g.addEventListener("pause", onGpxPause);
        g.addEventListener("resume", onGpxResume);
      } else {
        g.pause = onGpxPause;
        g.resume = onGpxResume;
      }
      gpxHandlersBound = true;
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Wait for one GamePix ad Promise.
   * - settles first -> its result ({ success }) decides.
   * - no pause and no settle within GAMEPIX_AD_START_WINDOW_MS -> "not_started".
   * - pause seen -> ad started; wait up to GAMEPIX_AD_PLAY_TIMEOUT_MS for settle / resume.
   * Resolves { outcome, result, started }. After finish, late settle/pause are no-ops for it.
   */
  function waitForGpxAd(p) {
    return new Promise((resolve) => {
      const req = { started: gpxPaused, finished: false, timers: [], resumed: false };
      const finish = (outcome, result) => {
        if (req.finished) return;
        req.finished = true;
        for (const t of req.timers) clearTimeout(t);
        req.timers = [];
        if (gpxActiveAd === req) gpxActiveAd = null;
        resolve({ outcome, result: result || null, started: req.started });
      };
      req.onPause = () => {
        if (req.finished || req.started) return;
        req.started = true;
        for (const t of req.timers) clearTimeout(t);
        req.timers = [setTimeout(() => { gpxAbandoned = true; finish("timeout"); }, GAMEPIX_AD_PLAY_TIMEOUT_MS)];
      };
      req.onResume = () => {
        if (req.finished || req.resumed) return;
        req.resumed = true;
        // Give the Promise a short grace period to deliver its result; otherwise treat as ended.
        req.timers.push(setTimeout(() => finish("resumed_without_result"), 500));
      };
      gpxActiveAd = req;
      req.timers.push(
        req.started
          ? setTimeout(() => { gpxAbandoned = true; finish("timeout"); }, GAMEPIX_AD_PLAY_TIMEOUT_MS)
          : setTimeout(() => {
              if (!req.started) {
                gpxAbandoned = true;
                finish("not_started");
              }
            }, GAMEPIX_AD_START_WINDOW_MS),
      );
      Promise.resolve(p).then(
        (res) => finish("settled", res && typeof res === "object" ? res : { success: false }),
        () => finish("error"),
      );
    });
  }

  function gpxLifecycle(name) {
    const g = gpxSdk();
    try {
      const lc = g && g.lifecycle;
      if (lc && typeof lc[name] === "function") return lc[name]();
      if (g && typeof g[name] === "function") return g[name]();
    } catch (_) {}
    return undefined;
  }

  function gpxEnsureLoaded() {
    if (gpxLoadedPromise) return gpxLoadedPromise;
    let r;
    try {
      r = gpxLifecycle("loaded");
    } catch (_) {
      r = undefined;
    }
    gpxLoadedPromise = withTimeout(Promise.resolve(r).then(() => true).catch(() => false), GAMEPIX_LOADED_TIMEOUT_MS, false)
      .then(() => {
        gpxLoaded = true;
        const pending = gpxPendingLifecycle.splice(0, gpxPendingLifecycle.length);
        for (const fn of pending) {
          try { fn(); } catch (_) {}
        }
        return true;
      });
    return gpxLoadedPromise;
  }

  function gpxAfterLoaded(fn) {
    if (gpxLoaded) {
      try { fn(); } catch (_) {}
    } else {
      gpxPendingLifecycle.push(fn);
    }
  }

  // ---- Y8 Minimal SDK 2.0 ----
  let y8Instance = null; // y8.sdk() instance after init()
  let y8InitCalled = false; // y8Sdk.init() invoked exactly once
  let y8Listening = false;
  let y8Paused = false; // beforeAd seen, no matching afterAd yet
  let y8ActiveAd = null; // the Y8 break currently awaited, or null
  let y8Abandoned = false; // last break released by our timeout; ignore its late beforeAd

  function y8Global() {
    const w = getWin();
    try {
      return w && w.y8 && typeof w.y8 === "object" ? w.y8 : null;
    } catch (_) {
      return null;
    }
  }

  function y8Config() {
    const w = getWin();
    let c = null;
    try { c = w && w.__ASTRAL_Y8_CONFIG__; } catch (_) { c = null; }
    const appId = c && typeof c.appId === "string" && c.appId.trim() ? c.appId.trim() : Y8_APP_ID_PLACEHOLDER;
    const gameId = c && typeof c.gameId === "string" && c.gameId.trim() ? c.gameId.trim() : Y8_GAME_ID_PLACEHOLDER;
    return { appId, gameId, placeholder: appId === Y8_APP_ID_PLACEHOLDER || gameId === Y8_GAME_ID_PLACEHOLDER };
  }

  /** Initialise the Y8 SDK once. Placeholder credentials are passed through; failures never throw. */
  function y8TryInit() {
    if (y8InitCalled) return !!y8Instance;
    const g = y8Global();
    if (!g || typeof g.sdk !== "function") return false;
    let inst = null;
    try { inst = g.sdk(); } catch (_) { inst = null; }
    if (!inst || typeof inst.init !== "function") return false;
    y8InitCalled = true;
    const cfg = y8Config();
    try {
      inst.init(
        { appId: cfg.appId, autoLogin: false },
        { gameId: cfg.gameId, preloadAdBreaks: "on", sound: "on", onReady: () => {} },
      );
    } catch (_) {
      // Invalid / placeholder credentials must not break the game.
    }
    y8Instance = inst;
    sdkReady = typeof inst.showAd === "function";
    return true;
  }

  /**
   * The SDK script is async: it may load before or after this module.
   * - listen for "y8sdk.ready";
   * - official remedy for "SDK already loaded": window.y8.emitReadyEvent();
   * - extra remedy: if window.y8.sdk is already a function, init directly.
   */
  function y8Bind() {
    if (detectPlatform() !== "y8") return;
    const w = getWin();
    if (!w) return;
    if (!y8Listening) {
      y8Listening = true;
      try {
        if (typeof w.addEventListener === "function") {
          w.addEventListener("y8sdk.ready", () => { y8TryInit(); }, { once: true });
        }
      } catch (_) {}
    }
    const g = y8Global();
    if (g && typeof g.emitReadyEvent === "function" && !y8InitCalled) {
      try { g.emitReadyEvent(); } catch (_) {}
    }
    y8TryInit();
  }

  function y8SdkReady() {
    if (!y8Instance) y8Bind();
    return !!(y8Instance && typeof y8Instance.showAd === "function");
  }

  function setY8AdPaused(on) {
    try {
      // Separate suspend reason so it never clears the player's own mute preference.
      audioSuspendCb("y8-ad", !!on);
    } catch (_) {}
  }

  /**
   * Run one Y8 showAd() break.
   * kind "commercial": type "next"; kind "rewarded": type "reward".
   * - beforeAd -> started: pause + mute (reason "y8-ad"), switch to the long play bound.
   * - afterAd -> resume (safe when never paused).
   * - adBreakDone -> settle. Also settles when no beforeAd/afterAd fired (skipped / capped / blocked).
   * - rejection of the returned promise -> settle "error".
   * - nothing within Y8_AD_START_WINDOW_MS -> "not_started"; started but never done within play bound -> "timeout".
   * Resolves { outcome, status, started, viewed, dismissed }.
   */
  function runY8Ad(kind) {
    return new Promise((resolve) => {
      const req = { kind, started: false, finished: false, abandoned: false, timers: [], viewed: false, dismissed: false, status: null };
      const clearTimers = () => { for (const t of req.timers) clearTimeout(t); req.timers = []; };
      const resumeIfPaused = () => {
        if (y8Paused) {
          y8Paused = false;
          setY8AdPaused(false);
        }
      };
      const finish = (outcome) => {
        if (req.finished) return;
        req.finished = true;
        clearTimers();
        if (y8ActiveAd === req) y8ActiveAd = null;
        // Break over (or released): never leave the game paused / muted.
        if (outcome !== "done" || req.started) resumeIfPaused();
        resolve({ outcome, status: req.status, started: req.started, viewed: req.viewed, dismissed: req.dismissed });
      };
      const abandon = (outcome) => {
        req.abandoned = true;
        y8Abandoned = true;
        finish(outcome);
      };
      y8ActiveAd = req;
      req.timers.push(setTimeout(() => { if (!req.started) abandon("not_started"); }, Y8_AD_START_WINDOW_MS));

      const opts = {
        type: kind === "rewarded" ? "reward" : "next",
        name: kind === "rewarded" ? "hint_tier3" : "next_level",
        beforeAd: () => {
          if (req.finished || req.abandoned) {
            // Late start of a break we already released: do not freeze the game.
            return;
          }
          if (req.started) return;
          req.started = true;
          clearTimers();
          y8Abandoned = false;
          y8Paused = true;
          setY8AdPaused(true);
          req.timers.push(setTimeout(() => abandon("timeout"), kind === "rewarded" ? Y8_REWARDED_PLAY_TIMEOUT_MS : Y8_AD_PLAY_TIMEOUT_MS));
        },
        afterAd: () => {
          // A newer break owns the pause state: a stale callback must not unmute it.
          if (y8ActiveAd && y8ActiveAd !== req) return;
          resumeIfPaused();
        },
        adBreakDone: (info) => {
          try { req.status = info && typeof info === "object" ? String(info.breakStatus || "") : null; } catch (_) { req.status = null; }
          if (req.abandoned || req.finished) {
            if (!y8ActiveAd) resumeIfPaused();
            return;
          }
          finish("done");
        },
      };
      if (kind === "rewarded") {
        // Official docs: beforeReward receives the function that actually displays the rewarded ad.
        opts.beforeReward = (showAdFn) => {
          if (req.finished || req.abandoned) return;
          try { if (typeof showAdFn === "function") showAdFn(); } catch (_) {}
        };
        opts.adViewed = () => { if (!req.finished && !req.abandoned) req.viewed = true; };
        opts.adDismissed = () => { if (!req.finished && !req.abandoned) req.dismissed = true; };
      }
      try {
        const p = y8Instance.showAd(opts);
        if (p && typeof p.then === "function") {
          p.then(() => {}, () => { if (!req.abandoned) finish("error"); });
        }
      } catch (_) {
        finish("error");
      }
    });
  }

  async function init(cfg = {}) {
    if (cfg && typeof cfg.onAudioSuspend === "function") {
      audioSuspendCb = cfg.onAudioSuspend;
    }
    const platform = detectPlatform();
    if (initialized) return { platform, ready: sdkReady };
    initialized = true;
    const w = getWin();

    if (platform === "poki") {
      const sdk = w && w.PokiSDK;
      if (sdk && typeof sdk.init === "function") {
        const ok = await withTimeout(
          sdk.init().then(() => true).catch(() => false),
          4000,
          false,
        );
        sdkReady = !!ok;
      } else {
        sdkReady = false;
      }
      return { platform, ready: sdkReady };
    }

    if (platform === "gamedistribution") {
      attachGdBridge();
      // Early SDK_GAME_PAUSE may have arrived before the audio callback was registered.
      if (gdPaused) setAudioSuspended(true);
      // Missing / blocked SDK: stay not-ready; ads degrade to unavailable.
      if (gdSdk()) sdkReady = true;
      return { platform, ready: sdkReady };
    }

    if (platform === "gamepix") {
      // Missing / blocked SDK: stay not-ready; ads degrade to unavailable immediately.
      if (gpxSdk()) {
        bindGpxHandlers();
        sdkReady = true;
      }
      return { platform, ready: sdkReady };
    }

    if (platform === "y8") {
      // Never block startup on the async SDK; missing / blocked SDK degrades ads to unavailable.
      y8Bind();
      return { platform, ready: sdkReady };
    }

    if (platform === "crazygames") {
      const sdk = cgSdk();
      if (sdk && typeof sdk.init === "function") {
        await withTimeout(startCgInit(sdk), 4000, false);
      } else {
        sdkReady = false;
        watchForCgSdk();
      }
      return { platform, ready: sdkReady };
    }

    sdkReady = platform === "itch";
    return { platform, ready: sdkReady };
  }

  function loadingFinished() {
    if (loadingDone) return;
    loadingDone = true;
    const platform = detectPlatform();
    const w = getWin();
    if (platform === "poki") {
      try {
        w && w.PokiSDK && typeof w.PokiSDK.gameLoadingFinished === "function" && w.PokiSDK.gameLoadingFinished();
      } catch (_) {}
    } else if (platform === "crazygames") {
      syncCgLifecycle();
    } else if (platform === "gamepix" && gpxSdk()) {
      bindGpxHandlers();
      void gpxEnsureLoaded();
    }
  }

  function gameplayStart() {
    if (gameplayActive || adInFlight) return false;
    gameplayActive = true;
    const platform = detectPlatform();
    const w = getWin();
    if (platform === "poki") {
      try {
        w && w.PokiSDK && typeof w.PokiSDK.gameplayStart === "function" && w.PokiSDK.gameplayStart();
      } catch (_) {}
    } else if (platform === "crazygames") {
      syncCgLifecycle();
    } else if (platform === "gamepix" && gpxSdk() && !gpxGameStartSent) {
      gpxGameStartSent = true;
      gpxAfterLoaded(() => gpxLifecycle("gameStart"));
    }
    return true;
  }

  function gameplayStop() {
    if (!gameplayActive) return false;
    gameplayActive = false;
    const platform = detectPlatform();
    const w = getWin();
    if (platform === "poki") {
      try {
        w && w.PokiSDK && typeof w.PokiSDK.gameplayStop === "function" && w.PokiSDK.gameplayStop();
      } catch (_) {}
    } else if (platform === "crazygames") {
      syncCgLifecycle();
    }
    return true;
  }

  function happyTime() {
    const platform = detectPlatform();
    const w = getWin();
    if (platform === "crazygames") {
      if (!sdkReady) {
        cgHappyPending = true;
        return;
      }
      cgCall("happytime");
    } else if (platform === "gamepix" && gpxSdk()) {
      gpxAfterLoaded(() => {
        const g = gpxSdk();
        try {
          if (g && typeof g.happyMoment === "function") g.happyMoment("level_complete");
        } catch (_) {}
      });
    }
  }

  function recordLevelClear() {
    clearsCount += 1;
    return clearsCount;
  }

  function canRequestCommercialBreak(now = nowFn()) {
    if (!hasAds() || adInFlight) return false;
    const platform = detectPlatform();
    // GD counts clears since the last shown break (pre-roll counts as a break); others keep the lifetime count.
    const clearsForGate = platform === "gamedistribution" ? clearsCount - clearsAtLastCommercial : clearsCount;
    if (clearsForGate < minClearsFor(platform)) return false;
    if (lastCommercialAt > 0 && now - lastCommercialAt < cooldownMsFor(platform)) return false;
    return true;
  }

  async function requestCommercialBreak(callOpts = {}) {
    const now = callOpts.now ?? nowFn();
    const force = !!callOpts.force;
    if (!hasAds()) return { shown: false, reason: "no_ads" };
    if (adInFlight) return { shown: false, reason: "busy" };
    if (!force && !canRequestCommercialBreak(now)) {
      return { shown: false, reason: "cooldown" };
    }

    const platform = detectPlatform();
    const w = getWin();
    // Flag before stop/suspend so shouldSleep is true when the audio callback
    // wakes the governor. Clear the flag in finally before unsuspend, still
    // before the caller is allowed to change levels.
    adInFlight = true;
    gameplayStop();
    // Y8: pause / mute only inside beforeAd (a skipped / capped break never fires it).
    // CrazyGames (I37-02c): mute only inside adStarted.
    if (platform !== "y8" && platform !== "crazygames") setAudioSuspended(true);
    try {
      if (platform === "poki") {
        const sdk = w && w.PokiSDK;
        if (!sdk || typeof sdk.commercialBreak !== "function") {
          return { shown: false, reason: "sdk_missing" };
        }
        await withTimeout(
          sdk.commercialBreak(() => setAudioSuspended(true)),
          30_000,
          null,
        );
        lastCommercialAt = now;
        clearsAtLastCommercial = clearsCount;
        return { shown: true, reason: "completed" };
      }

      if (platform === "crazygames") {
        let adApi = null;
        try {
          adApi = sdkReady && w && w.CrazyGames && w.CrazyGames.SDK ? w.CrazyGames.SDK.ad : null;
        } catch (_) {
          adApi = null;
        }
        if (!adApi || typeof adApi.requestAd !== "function") {
          return { shown: false, reason: "sdk_missing" };
        }
        let cgAdSettled = false;
        const ok = await withTimeout(
          new Promise((resolve) => {
            try {
              adApi.requestAd("midgame", {
                adStarted: () => { if (cgAdSettled) return; setAudioSuspended(true); },
                adFinished: () => resolve(true),
                adError: () => resolve(false),
              });
            } catch (_) {
              resolve(false);
            }
          }),
          30_000,
          false,
        );
        cgAdSettled = true;
        if (ok) {
          lastCommercialAt = now;
          clearsAtLastCommercial = clearsCount;
        }
        return { shown: !!ok, reason: ok ? "completed" : "unavailable" };
      }

      if (platform === "gamedistribution") {
        const g = gdSdk();
        if (!g) return { shown: false, reason: "sdk_missing" };
        let ok = false;
        try {
          // Call showAd() synchronously so it stays inside the player's click/tap activation.
          let p;
          try {
            p = g.showAd();
          } catch (_) {
            p = Promise.reject(new Error("showAd threw"));
          }
          const res = await waitForGdAd(p, "commercial");
          ok = res.outcome === "done";
          if (!ok) gdLastAdOutcome = res.outcome;
        } catch (_) {
          ok = false;
        }
        if (ok) {
          lastCommercialAt = now;
          clearsAtLastCommercial = clearsCount;
        }
        return ok
          ? { shown: true, reason: "completed" }
          : { shown: false, reason: "unavailable", detail: gdLastAdOutcome };
      }
      if (platform === "gamepix") {
        if (!gpxHandlersBound) bindGpxHandlers();
        const ads = gpxAds();
        if (!ads || typeof ads.interstitial !== "function") {
          return { shown: false, reason: "sdk_missing" };
        }
        if (!gpxLoaded) await gpxEnsureLoaded();
        let ok = false;
        let detail = null;
        try {
          let pr;
          try {
            pr = ads.interstitial();
          } catch (_) {
            pr = Promise.reject(new Error("interstitial threw"));
          }
          const res = await waitForGpxAd(pr);
          ok = res.outcome === "settled" && !!(res.result && res.result.success === true);
          if (!ok) detail = res.outcome === "settled" ? "not_shown" : res.outcome;
        } catch (_) {
          ok = false;
        }
        if (ok) {
          lastCommercialAt = now;
          clearsAtLastCommercial = clearsCount;
        }
        return ok ? { shown: true, reason: "completed" } : { shown: false, reason: "unavailable", detail };
      }
      if (platform === "y8") {
        if (!y8SdkReady()) return { shown: false, reason: "sdk_missing" };
        let ok = false;
        let detail = null;
        try {
          const res = await runY8Ad("commercial");
          ok = res.outcome === "done" && res.started;
          if (!ok) detail = res.outcome === "done" ? (res.status || (res.started ? "not_shown" : "skipped")) : res.outcome;
        } catch (_) {
          ok = false;
        }
        if (ok) {
          lastCommercialAt = now;
          clearsAtLastCommercial = clearsCount;
        }
        return ok ? { shown: true, reason: "completed" } : { shown: false, reason: "unavailable", detail };
      }
      return { shown: false, reason: "no_ads" };
    } finally {
      adInFlight = false;
      setAudioSuspended(false);
      if (detectPlatform() === "gamedistribution") gdPaused = false;
      if (detectPlatform() === "gamepix" && gpxPaused && gpxAbandoned) {
        // SDK paused for an ad we released by timeout and never resumed: do not leave audio muted.
        gpxPaused = false;
        setGpxPlatformPaused(false);
      }
    }
  }

  async function requestRewardedBreak() {
    if (!hasAds()) {
      return { granted: true, skipped: false, reason: "no_ads" };
    }
    if (adInFlight) {
      return { granted: false, skipped: false, reason: "busy" };
    }

    const platform = detectPlatform();
    const w = getWin();
    // Same order as the commercial break: flag, stop play, suspend audio, then await.
    adInFlight = true;
    gameplayStop();
    // Y8: pause / mute only inside beforeAd.
    // CrazyGames (I37-02c): mute only inside adStarted.
    if (platform !== "y8" && platform !== "crazygames") setAudioSuspended(true);
    try {
      if (platform === "poki") {
        const sdk = w && w.PokiSDK;
        if (!sdk || typeof sdk.rewardedBreak !== "function") {
          return { granted: false, skipped: false, reason: "unavailable" };
        }
        const res = await withTimeout(
          sdk.rewardedBreak(() => setAudioSuspended(true)),
          60_000,
          false,
        );
        return res
          ? { granted: true, skipped: false, reason: "rewarded" }
          : { granted: false, skipped: true, reason: "dismissed" };
      }

      if (platform === "crazygames") {
        let adApi = null;
        try {
          adApi = sdkReady && w && w.CrazyGames && w.CrazyGames.SDK ? w.CrazyGames.SDK.ad : null;
        } catch (_) {
          adApi = null;
        }
        if (!adApi || typeof adApi.requestAd !== "function") {
          return { granted: false, skipped: false, reason: "unavailable" };
        }
        let cgAdSettled = false;
        const res = await withTimeout(
          new Promise((resolve) => {
            try {
              adApi.requestAd("rewarded", {
                adStarted: () => { if (cgAdSettled) return; setAudioSuspended(true); },
                adFinished: () => resolve("rewarded"),
                adError: () => resolve("unavailable"),
              });
            } catch (_) {
              resolve("unavailable");
            }
          }),
          60_000,
          "unavailable",
        );
        cgAdSettled = true;
        return res === "rewarded"
          ? { granted: true, skipped: false, reason: "rewarded" }
          : { granted: false, skipped: false, reason: "unavailable" };
      }
      if (platform === "gamedistribution") {
        const g = gdSdk();
        if (!g) return { granted: false, skipped: false, reason: "unavailable" };
        const waiter = { complete: false, resolve: null };
        gdRewardedWaiter = waiter;
        try {
          let p;
          try {
            p = g.showAd("rewarded");
          } catch (_) {
            p = Promise.reject(new Error("showAd threw"));
          }
          const outcome = (await waitForGdAd(p, "rewarded", waiter)).outcome;
          if (waiter.complete) return { granted: true, skipped: false, reason: "rewarded" };
          if (outcome === "error") return { granted: false, skipped: false, reason: "unavailable" };
          return { granted: false, skipped: true, reason: "dismissed" };
        } finally {
          if (gdRewardedWaiter === waiter) gdRewardedWaiter = null;
        }
      }
      if (platform === "gamepix") {
        if (!gpxHandlersBound) bindGpxHandlers();
        const ads = gpxAds();
        if (!ads || typeof ads.reward !== "function") {
          return { granted: false, skipped: false, reason: "unavailable" };
        }
        if (!gpxLoaded) await gpxEnsureLoaded();
        try {
          let pr;
          try {
            pr = ads.reward();
          } catch (_) {
            pr = Promise.reject(new Error("reward threw"));
          }
          const res = await waitForGpxAd(pr);
          // Reward only on the official success flag of this still-live request.
          if (res.outcome === "settled" && res.result && res.result.success === true) {
            return { granted: true, skipped: false, reason: "rewarded" };
          }
          if (res.outcome === "settled") return { granted: false, skipped: true, reason: "dismissed" };
          return { granted: false, skipped: false, reason: "unavailable", detail: res.outcome };
        } catch (_) {
          return { granted: false, skipped: false, reason: "unavailable" };
        }
      }
      if (platform === "y8") {
        if (!y8SdkReady()) return { granted: false, skipped: false, reason: "unavailable", detail: "sdk_missing" };
        try {
          const res = await runY8Ad("rewarded");
          // Reward only when adViewed fired for this still-live request and the player did not dismiss.
          if (res.outcome === "done" && res.viewed && !res.dismissed) {
            return { granted: true, skipped: false, reason: "rewarded" };
          }
          if (res.dismissed || res.status === "dismissed") return { granted: false, skipped: true, reason: "dismissed" };
          return { granted: false, skipped: false, reason: "unavailable", detail: res.outcome === "done" ? (res.status || "not_viewed") : res.outcome };
        } catch (_) {
          return { granted: false, skipped: false, reason: "unavailable" };
        }
      }
      return { granted: true, skipped: false, reason: "no_ads" };
    } finally {
      adInFlight = false;
      setAudioSuspended(false);
      // Defensive: if the SDK never sent SDK_GAME_START, do not leave the game paused.
      if (detectPlatform() === "gamedistribution") gdPaused = false;
      if (detectPlatform() === "gamepix" && gpxPaused && gpxAbandoned) {
        gpxPaused = false;
        setGpxPlatformPaused(false);
      }
    }
  }

  /** GameDistribution pre-roll: once per page session, on the first cover "start" click. No-op elsewhere. */
  let gdPrerollRequested = false;
  async function requestPreroll() {
    if (detectPlatform() !== "gamedistribution") return { shown: false, reason: "not_gd" };
    if (gdPrerollRequested) return { shown: false, reason: "already" };
    gdPrerollRequested = true;
    if (adInFlight) return { shown: false, reason: "busy" };
    return requestCommercialBreak({ force: true, preroll: true });
  }

  function isAdInFlight() {
    return adInFlight || (gdPaused && detectPlatform() === "gamedistribution") || (gpxPaused && detectPlatform() === "gamepix") || (y8Paused && detectPlatform() === "y8");
  }

  function snapshot() {
    return {
      platform: detectPlatform(),
      isPortal: isPortal(),
      hasAds: hasAds(),
      initialized,
      sdkReady,
      loadingDone,
      gameplayActive,
      adInFlight,
      clearsCount,
      lastCommercialAt,
      cgPlatformMuted,
      gdPaused,
      gpxPaused,
      gpxLoaded,
      y8Paused,
      y8Initialized: y8InitCalled,
    };
  }

  return {
    detectPlatform,
    getPlatform: detectPlatform,
    isPortal,
    hasAds,
    init,
    loadingFinished,
    gameplayStart,
    gameplayStop,
    happyTime,
    recordLevelClear,
    canRequestCommercialBreak,
    requestCommercialBreak,
    requestPreroll,
    requestRewardedBreak,
    isAdInFlight,
    snapshot,
  };
}

export const PortalSDK = createPortalSDK();
export default PortalSDK;
