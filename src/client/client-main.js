// Bundled by scripts/build.mjs. React comes from the host module loader.
import { DEFAULT_SETTINGS_PATH } from '../shared/default-settings.js';
import { isArchiveDate } from '../shared/archive-date.js';
import { SHARP_ASSET_PATH, WEATHER_ASSET_PATH } from '../shared/renderer-assets.js';
import { PREFERENCES_KEY, BOOT_CACHE_KEY, BOOT_STYLE_ID, makeBootCache } from '../shared/boot-theme.js';
import { SHELL_WALLPAPER_CSS } from '../shared/shell-wallpaper.js';
import { MARKETPLACE_THEME_CSS, SYSTEM_TWEAKS_CSS, pluginPageCSS } from './compatibility.js';
import { wallpaperFilters } from '../shared/wallpaper-filter.js';
import { sidebarBackgroundCSS, sidebarColors, mountSidebarBackground, SIDEBAR_SURFACES } from './wallpaper/sidebar-background.js';
import { createWeatherController, customEndpoint, WEATHER_PROVIDERS } from './weather/weather.js';
import { createWeatherPane, PRECIPITATION_CANVAS, WEATHER_EFFECTS, WEATHER_LAYOUT_CSS, weatherLooks } from './weather/weather-effects.js';
import { weatherBackdrop } from './weather/weather-backdrop.js';
import { FACING_BEARINGS } from './weather/window-light.js';
import { alignWallpaper } from './wallpaper/wallpaper-alignment.js';
import { decodeWallpaperImage, isParallaxModeAvailable, listenForReducedMotion, mountParallaxWallpaper, parallaxDataUrl, PARALLAX_MODES } from './wallpaper/wallpaper-parallax.js';
import { loadParallaxData } from './wallpaper/parallax-data.js';
import { createDepthParallaxRenderer } from './wallpaper/parallax-depth-renderer.js';
import { renderPaletteMiniature, PALETTE_PREVIEW_CSS } from './theme/palette-preview.js';

const weatherChoices = ['off', 'location', ...WEATHER_EFFECTS];
const SHARP_DOCS_URL = 'https://github.com/nzlov/dsh-bing-wallpaper/blob/main/docs/sharp-install';

async function loadSharpParallaxRenderer(options) {
  const { createSharpParallaxRenderer } = await import(SHARP_ASSET_PATH);
  options.signal.throwIfAborted();
  return createSharpParallaxRenderer(options);
}

function activeWeatherEffect({ settings, observation }) {
  if (!settings.enabled) return null;
  const { mode, effect } = settings.weather;
  if (mode === 'fixed') return effect;
  return mode === 'location' ? observation?.effect ?? null : null;
}

function canPrefetchParallax(mode, reducedMotion) {
  const hasWebGL = window.WebGL2RenderingContext || (mode === 'depth' && window.WebGLRenderingContext);
  return hasWebGL && !document.hidden && !window.frameElement?.matches('iframe[data-dsh-tile-layout]') && !reducedMotion?.matches;
}

function matchesWallpaperSource(source, settings) {
  return source?.market === settings.market && (source.resolution || '1080p') === settings.resolution;
}

function isImagePalette(palette, mode) {
  const isRgb = rgb => Array.isArray(rgb) && rgb.length === 3 && rgb.every(value => Number.isFinite(value) && value >= 0 && value <= 255);
  const isList = colors => Array.isArray(colors) && colors.length > 0 && colors.every(isRgb);
  return isRgb(palette) || isList(palette) || isList(palette?.[mode]);
}

export function createPlugin(React, core, dictionaries, createAppearanceController) {
  const h = React.createElement, NS = 'bing-daily-theme', SOURCE = '@nzlov/dsh-bing-wallpaper';
  const KEY = PREFERENCES_KEY;
  return {
    inject: ['slots', 'theme', 'locale'],
    apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, 'en', dictionaries.en));
      ctx.effect(() => ctx.locale.register(NS, 'zh', dictionaries.zh));
      const t = ctx.locale.bind(NS);
      function cachedPreferences() {
        try { return localStorage.getItem(KEY); } catch { return null; }
      }
      let cached;
      try { cached = JSON.parse(cachedPreferences()); } catch { /* Start from the profile default. */ }
      let settings = core.normalizeSettings(cached);
      let followsDefault = !cached || cached.followsDefault === true;
      let revision = 0;
      let state = { settings, followsDefault, defaultBusy: false, defaultNotice: '', busy: false, issue: '', meta: null, url: '', accent: null, scheme: ctx.theme.getTheme().active.colorScheme, storageIssue: false,
        historyIndex: null, historyBusy: false, historyIssue: '' };
      const listeners = new Set();
      const publish = patch => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
      const weather = createWeatherController(publish);
      const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
      const useState = () => React.useSyncExternalStore(subscribe, () => state);
      let startupWallpaper, mountedParallax;
      let alive = true, tokenDisposer, controller, pendingRefresh, paletteRequest, parallaxPrefetch;
      let historyIndexRequest, historyRequestId = 0;
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
      const appearance = createAppearanceController(ctx.theme, () => {
        settings = { ...settings, mode: 'follow' }; save(); publish({ settings, followsDefault, defaultNotice: '' });
      }, core.scheduledScheme);
      let lastCheck = 0, lastDay = '', generation = 0, updateWindowLight;
      function discardParallaxPrefetch() {
        parallaxPrefetch?.controller.abort();
        parallaxPrefetch = undefined;
      }
      function prefetchParallax(meta, url) {
        discardParallaxPrefetch();
        const { parallaxMode, parallaxStrength } = settings;
        if (!parallaxStrength || !isParallaxModeAvailable(meta, parallaxMode) || !canPrefetchParallax(parallaxMode, reducedMotion)) return;
        const dataUrl = parallaxDataUrl(url, parallaxMode);
        if (!dataUrl) return;
        const controller = new AbortController();
        const task = loadParallaxData(dataUrl, controller.signal, fetch, 'low');
        const entry = { dataUrl, controller, task };
        parallaxPrefetch = entry;
        const settle = () => {
          entry.settled = true;
          if (parallaxPrefetch === entry && entry.consumed) parallaxPrefetch = undefined;
        };
        void task.then(settle, settle);
        return entry;
      }
      async function loadParallaxForRenderer(url, signal) {
        signal.throwIfAborted();
        if (parallaxPrefetch?.dataUrl === url) {
          if (parallaxPrefetch.settled) {
            const { task } = parallaxPrefetch;
            parallaxPrefetch = undefined;
            return task;
          }
          parallaxPrefetch.consumed = true;
        }
        return loadParallaxData(url, signal);
      }
      function save(follow = false) {
        followsDefault = follow;
        revision++;
        let storageIssue = false;
        try { localStorage.setItem(KEY, JSON.stringify({ ...settings, followsDefault })); }
        catch { storageIssue = true; }
        if (state.storageIssue !== storageIssue) publish({ storageIssue });
      }
      async function profileDefault(action, startup = false) {
        if (state.defaultBusy) return;
        const version = revision, before = cachedPreferences();
        const writing = action === 'save';
        publish({ defaultBusy: true, defaultNotice: '' });
        try {
          const response = await fetch(DEFAULT_SETTINGS_PATH, {
            credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(8000),
            ...(writing && { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) }),
          });
          if (!response.ok) throw new Error();
          const value = await response.json();
          if (value !== null && typeof value?.enabled !== 'boolean') throw new Error();
          if (!alive || version !== revision || before !== cachedPreferences()) return;
          const next = core.normalizeSettings(value);
          if (next.day === next.night) throw new Error();
          if (startup) {
            settings = next;
            syncTokens();
          } else update(next, false);
          save(true);
          publish({ settings, followsDefault, defaultNotice: writing ? 'defaultSaved' : '' });
        } catch {
          if (alive && version === revision) publish({ defaultNotice: writing ? 'defaultSaveFailed' : 'defaultLoadFailed' });
        } finally {
          if (alive) publish({ defaultBusy: false });
        }
      }
      function restoreTheme() { appearance.restore(); }
      function syncMode() { appearance.sync(settings); }
      function syncTokens({ photoOnly = false } = {}) {
        const photoSource = state.meta ?? startupWallpaper;
        const matches = matchesWallpaperSource(photoSource, settings);
        const hasPalette = settings.dynamic && state.accent;
        if (!settings.enabled || !settings.dynamic || (photoSource && !matches)) {
          try { localStorage.removeItem(BOOT_CACHE_KEY); } catch { /* Best-effort startup cache only. */ }
        }
        if (!settings.enabled || (!state.url && !hasPalette)) {
          tokenDisposer?.(); tokenDisposer = undefined; return;
        }
        const tokens = core.makeTokens(settings.dynamic ? state.accent : [112, 112, 112], settings.strength, settings.dynamic ? settings.paletteMode : 'monochrome', settings.dynamic ? settings.textColorMode : 'theme', settings.dynamic ? { pureBlackDark: settings.pureBlackDark, systemTweaks: settings.systemTweaks } : {});
        if (!photoOnly || !tokenDisposer) {
          const overrides = hasPalette ? tokens : { '--dsw-alias-bg-base': tokens['--dsw-alias-bg-base'] };
          const previous = tokenDisposer;
          tokenDisposer = ctx.theme.overrideTokens(SOURCE, overrides);
          previous?.();
        }
        if (settings.dynamic && (!photoSource || matches)) {
          // Persist the displayed photo independently of the newest palette.
          try { localStorage.setItem(BOOT_CACHE_KEY, JSON.stringify(makeBootCache(settings, tokens, photoSource?.imageUrl, state.accent))); }
          catch { /* Palette persistence must not break wallpaper or theme application. */ }
        }
      }
      function update(patch, persist = true) {
        const next = core.normalizeSettings({ ...settings, ...patch });
        const backgroundOnly = Object.keys(next).every(key => ['filterMode', 'filterAmounts', 'parallaxMode', 'parallaxStrength', 'leftSidebar', 'rightSidebar', 'weather'].includes(key) || next[key] === settings[key]);
        if (!backgroundOnly && next.day === next.night) { publish({ issue: 'sameTime' }); return; }
        if (JSON.stringify(next) === JSON.stringify(settings)) return;
        if (!next.parallaxStrength || next.parallaxMode !== settings.parallaxMode) discardParallaxPrefetch();
        const weatherChanged = next.enabled !== settings.enabled || JSON.stringify(next.weather) !== JSON.stringify(settings.weather);
        // Local background controls can update without reloading the photo or theme.
        if (backgroundOnly) {
          settings = next; if (persist) save(); publish({ settings, followsDefault, defaultNotice: '' });
          if (weatherChanged) void weather.sync(settings);
          return;
        }
        const wasEnabled = settings.enabled, sourceChanged = next.market !== settings.market || next.resolution !== settings.resolution;
        const pinnedChanged = next.pinnedDate !== settings.pinnedDate;
        if (sourceChanged || pinnedChanged) {
          // Invalidate even a request still decoding: a slow old source must not
          // overwrite a newer choice. Keep its displayed photo until success.
          generation++; controller?.abort(); discardPalette(); lastCheck = 0; lastDay = '';
          discardParallaxPrefetch();
          stopHistoryRequest();
          publish({ busy: false, historyBusy: false, historyIssue: '', ...(sourceChanged ? { historyIndex: null } : {}) });
        }
        if (next.mode !== settings.mode || !next.enabled) restoreTheme();
        settings = next; if (persist) save(); publish({ settings, followsDefault, defaultNotice: '', issue: '' }); syncTokens(); syncMode();
        if (weatherChanged) void weather.sync(settings);
        if (!settings.enabled) {
          generation++; controller?.abort(); discardPalette(); discardParallaxPrefetch(); stopHistoryRequest();
          publish({ busy: false, historyBusy: false, historyIssue: '' });
        } else if (!wasEnabled || sourceChanged || pinnedChanged) void refresh();
      }
      function discardPalette() {
        paletteRequest?.controller.abort();
        paletteRequest = undefined;
      }
      function applyPalette(palette) {
        if (!isImagePalette(palette, settings.paletteMode)) return;
        publish({ accent: palette });
        if (settings.dynamic) syncTokens();
      }
      function refreshPalette(meta) {
        const url = meta.imageUrl.replace('/api/image?', '/api/palette?');
        if (paletteRequest && paletteRequest.url !== url) discardPalette();
        applyPalette(meta.imagePalette);
        if (meta.palettePending !== true) return;
        if (paletteRequest) return paletteRequest.task;

        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
        const entry = { url, controller };
        paletteRequest = entry;
        entry.task = Promise.resolve().then(async () => {
          signal.throwIfAborted();
          const response = await fetch(url, { credentials: 'same-origin', signal });
          if (!response.ok) return;
          const { imagePalette } = await response.json();
          if (alive && paletteRequest === entry && !signal.aborted) applyPalette(imagePalette);
        }).catch(() => { /* Keep the active palette if analysis or its request fails. */ })
          .finally(() => { if (paletteRequest === entry) paletteRequest = undefined; });
        return entry.task;
      }
      function refresh({ force = false } = {}) {
        if (!alive || !settings.enabled) return;
        if (pendingRefresh?.generation === generation) return pendingRefresh.task;
        const current = generation, market = settings.market, resolution = settings.resolution, pinnedDate = settings.pinnedDate;
        const requestController = new AbortController(); controller = requestController;
        const signal = requestController.signal, timeout = setTimeout(() => requestController.abort(), 30000);
        const task = Promise.resolve().then(() => loadWallpaper({ current, market, resolution, pinnedDate, signal, force })).finally(() => {
          clearTimeout(timeout);
          if (pendingRefresh?.task !== task) return;
          pendingRefresh = undefined;
          controller = undefined;
          if (alive && current === generation) publish({ busy: false });
        });
        pendingRefresh = { generation: current, task };
        lastCheck = Date.now();
        publish({ busy: true, issue: '', historyIssue: '' });
        return task;
      }
      function validWallpaperMeta(meta, market, resolution, pinnedDate) {
        if (!meta || typeof meta !== 'object' || meta.market !== market || (meta.resolution || '1080p') !== resolution) return false;
        if (typeof meta.imageUrl !== 'string' || meta.imageUrl.length > 300) return false;
        const marketPrefix = market === 'zh-CN' ? '' : `market=${market}&`;
        const resPrefix = resolution === '1080p' ? '' : `resolution=${resolution}&`;
        const idPattern = market === 'nasa' ? 'NASA\\.[a-f0-9]{16}\\.(?:jpg|jpeg|png|webp)' : 'OHR\\.[A-Za-z0-9][A-Za-z0-9_-]*_1920x1080\\.jpg';
        const expectedImage = new RegExp(`^\\/bing-daily-theme\\/api\\/image\\?${marketPrefix}${resPrefix}id=${idPattern}$`);
        if (!expectedImage.test(meta.imageUrl)) return false;
        return !pinnedDate || meta.date === pinnedDate;
      }
      async function loadWallpaper({ current, market, resolution, pinnedDate, signal, force, expired = false }) {
        let preparedParallax;
        try {
          signal.throwIfAborted();
          const params = `market=${market}${resolution === '1080p' ? '' : `&resolution=${resolution}`}`;
          const response = await fetch(pinnedDate
            ? `/bing-daily-theme/api/archive?${params}&date=${pinnedDate}&deferPalette=1`
            : `/bing-daily-theme/api/daily?${params}&deferPalette=1${force ? '&force=1' : ''}`, { signal, credentials: 'same-origin', cache: 'no-store' });
          if (response.status === 404 && pinnedDate) {
            // Bing's rolling archive dropped the pinned day: forget it and fall back to the latest picture.
            if (!alive || current !== generation) return;
            settings = core.normalizeSettings({ ...settings, pinnedDate: '' });
            save();
            publish({ settings, followsDefault, defaultNotice: '', issue: 'historyExpired' });
            return loadWallpaper({ current, market, resolution, pinnedDate: '', signal, force, expired: true });
          }
          if (!response.ok) throw new Error(`Metadata HTTP ${response.status}`);
          const meta = await response.json();
          if (!validWallpaperMeta(meta, market, resolution, pinnedDate)) throw new Error('Invalid wallpaper source or URL');
          if (!alive || current !== generation) return;
          const url = meta.imageUrl;
          const samePhoto = url === state.url;
          const photoPending = samePhoto ? state.photo : decodeWallpaperImage(url, signal);
          if (!samePhoto) preparedParallax = prefetchParallax(meta, url);
          void refreshPalette(meta);
          const photo = await photoPending;
          if (!alive || current !== generation) return;
          publish({
            meta, url, photo, issue: expired ? 'historyExpired' : meta.stale ? 'stale' : '',
            imageWidth: meta.imageWidth || photo.naturalWidth,
            imageHeight: meta.imageHeight || photo.naturalHeight,
          });
          syncTokens({ photoOnly: true });
          lastDay = core.localDate();
          const { parallaxMode, parallaxStrength } = settings;
          if (force && samePhoto && parallaxStrength && isParallaxModeAvailable(meta, parallaxMode)
            && mountedParallax?.dataUrl === parallaxDataUrl(url, parallaxMode)) {
            mountedParallax.controller.retryNow();
          }
        } catch (error) {
          if (preparedParallax && parallaxPrefetch === preparedParallax) discardParallaxPrefetch();
          if (alive && current === generation) publish({ issue: state.url ? (state.meta?.market !== market || (state.meta?.resolution || '1080p') !== resolution) ? 'sourceFailed' : 'fetchFailed' : 'firstFetchFailed' });
        }
      }
      // The arrows switch Bing's archived day straight away: the chosen day becomes the current wallpaper.
      const HISTORY_INDEX_TTL = 5 * 60 * 1000;
      function historyKey() { return `${settings.market}:${settings.resolution}`; }
      function historyAnchor() { return settings.pinnedDate || state.meta?.date || ''; }
      function stopHistoryRequest() {
        historyRequestId++;
        const entry = historyIndexRequest;
        historyIndexRequest = undefined;
        entry?.controller.abort();
      }
      async function loadHistoryIndex({ force = false } = {}) {
        if (!alive || !settings.enabled || settings.market === 'nasa') return;
        const market = settings.market, resolution = settings.resolution, key = `${market}:${resolution}`, day = core.localDate();
        const cached = state.historyIndex;
        if (!force && cached && cached.key === key && cached.day === day && Date.now() - cached.fetchedAt < HISTORY_INDEX_TTL) return;
        if (historyIndexRequest?.key === key && historyIndexRequest.day === day) return historyIndexRequest.task;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
        const entry = { key, day, controller };
        historyIndexRequest = entry;
        entry.task = (async () => {
          const response = await fetch(`/bing-daily-theme/api/archive?market=${market}${resolution === '1080p' ? '' : `&resolution=${resolution}`}${force ? '&force=1' : ''}`, { credentials: 'same-origin', cache: 'no-store', signal });
          if (!response.ok) return;
          const payload = await response.json();
          if (!alive || historyIndexRequest !== entry || signal.aborted) return;
          if (payload?.market !== market || (payload.resolution || '1080p') !== resolution || !Array.isArray(payload.days)) return;
          const days = [...new Set(payload.days.filter(item => item && typeof item === 'object' && isArchiveDate(item.date)).map(item => item.date))].sort().reverse().slice(0, 8);
          if (!days.length) return;
          publish({ historyIndex: { key, day, fetchedAt: Date.now(), days } });
        })().catch(() => { /* Browsing reports its own failure; a quiet index refresh is optional. */ })
          .finally(() => { if (historyIndexRequest === entry) historyIndexRequest = undefined; });
        return entry.task;
      }
      async function applyHistoryTarget(pinnedDate, previousPin) {
        if (pinnedDate !== previousPin) {
          generation++; controller?.abort(); discardPalette(); lastCheck = 0; lastDay = ''; discardParallaxPrefetch();
          settings = core.normalizeSettings({ ...settings, pinnedDate });
          save();
          publish({ settings, followsDefault, defaultNotice: '', issue: '' });
          syncTokens(); syncMode();
        }
        // The previous photo stays visible until the chosen day's image is decoded; only then does it replace the
        // wallpaper. On failure the previous photo stays and the previous pin is restored.
        try {
          await refresh({ force: true });
          if (!alive) return;
          const applied = !state.issue && (pinnedDate ? state.meta?.date === pinnedDate : state.meta?.market === settings.market && (state.meta?.resolution || '1080p') === settings.resolution);
          if (!applied && pinnedDate !== previousPin && settings.pinnedDate === pinnedDate) {
            settings = core.normalizeSettings({ ...settings, pinnedDate: previousPin });
            save();
            publish({ settings });
          }
        } catch { /* refresh() reports failures through state.issue. */ }
      }
      async function browseHistory(direction) {
        if (!alive || !settings.enabled || settings.market === 'nasa' || state.historyBusy || state.busy) return;
        const market = settings.market, resolution = settings.resolution, key = `${market}:${resolution}`;
        const requestId = ++historyRequestId;
        publish({ historyBusy: true, historyIssue: '' });
        try {
          await loadHistoryIndex();
          if (!alive || requestId !== historyRequestId || state.busy) return;
          const index = state.historyIndex;
          if (!index || index.key !== key) throw new Error('History index unavailable');
          const dates = index.days, position = dates.indexOf(historyAnchor());
          let targetIndex;
          if (direction === 'newer') {
            if (position <= 0) return;
            targetIndex = position - 1;
          } else {
            targetIndex = position < 0 ? 0 : position + 1;
            if (targetIndex >= dates.length) return;
          }
          const target = dates[targetIndex];
          // The newest archived day is what the live daily endpoint serves, so choosing it clears the pin.
          const previousPin = settings.pinnedDate;
          const pinnedDate = target === dates[0] ? '' : target;
          await applyHistoryTarget(pinnedDate, previousPin);
        } catch {
          if (alive && requestId === historyRequestId) publish({ historyIssue: 'historyFetchFailed' });
        } finally {
          if (alive && requestId === historyRequestId) publish({ historyBusy: false });
        }
      }
      function tick() {
        syncMode();
        updateWindowLight?.();
        // A pinned day stays until the user steps forward to the latest archive day (or the pin expires).
        if (settings.enabled && !settings.pinnedDate && (core.localDate() !== lastDay || state.meta?.market !== settings.market || (state.meta?.resolution || '1080p') !== settings.resolution || ['fetchFailed', 'firstFetchFailed', 'sourceFailed', 'stale'].includes(state.issue) || Date.now() - lastCheck >= 3600000) && Date.now() - lastCheck >= 60000) void refresh();
      }
      ctx.on('theme/change', snapshot => {
        publish({ scheme: snapshot.active.colorScheme });
        appearance.changed(snapshot);
      });
      function useLocale() {
        return React.useSyncExternalStore(fn => ctx.locale.subscribe(fn), () => ctx.locale.getSnapshot());
      }
      const css = `
.bdt-page{max-width:720px;padding:24px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.6}
.bdt-page h2{font-size:20px;margin:0 0 16px;font-weight:600}.bdt-page p{margin:6px 0 18px;color:var(--dsw-alias-label-secondary)}
.bdt-photo{position:relative;margin:0;overflow:hidden;border-radius:12px;background:var(--dsw-alias-bg-layer-2)}.bdt-preview{position:relative;overflow:hidden;width:100%;aspect-ratio:16/9;min-height:240px;background:var(--dsw-alias-bg-layer-2)}
.bdt-preview-image{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:cover;max-width:none}
.bdt-card{padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);margin:16px 0}
.bdt-card>h3{margin:0;padding-bottom:8px;font-size:16px;font-weight:600}
.bdt-row{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:12px 0;flex-wrap:wrap}
:is(.bdt-card,.bdt-weather-form)>:not(:last-child),.bdt-sidebar-group[open]>summary,.bdt-sidebar-group .bdt-row:not(:last-child){border-bottom:1px solid var(--dsw-alias-border-l1)}
.bdt-control{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.bdt-page select,.bdt-page input:is([type=time],[type=text],[type=url],[type=number]),.bdt-page button{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:7px 10px;min-height:36px;max-width:100%}
.bdt-weather-form input{box-sizing:border-box;width:16rem}.bdt-weather-form input[type=number]{width:8rem}.bdt-weather-form .bdt-control{max-width:100%}
.bdt-weather-actions{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:10px;padding:12px 0}.bdt-weather-summary{display:flex;align-items:center;gap:4px 10px;flex-wrap:wrap;overflow-wrap:anywhere}
.bdt-page button{cursor:pointer}.bdt-page button:disabled{cursor:wait;opacity:.55}.bdt-page :focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px}.bdt-page input{accent-color:var(--dsw-alias-brand-primary)}
.bdt-page .bdt-wallpaper-select{box-sizing:border-box;width:12rem;min-height:44px}.bdt-filter-range{width:12rem;max-width:100%;min-width:0;min-height:44px}.bdt-control output{flex:0 0 5ch;min-width:5ch;white-space:nowrap;text-align:end;font-variant-numeric:tabular-nums}
.bdt-page a{color:var(--dsw-alias-brand-primary)}.bdt-muted{color:var(--dsw-alias-label-secondary);font-size:12px}.bdt-field-hint{margin:-4px 0 12px}.bdt-swatches{display:flex;gap:8px;margin-top:10px}.bdt-swatch{width:24px;height:24px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2)}
.bdt-photo-caption{position:absolute;inset:auto 0 0;max-height:calc(100% - 64px);overflow:auto;padding:30px 16px 14px;color:var(--dsw-alias-tooltip-label);background:linear-gradient(to bottom,transparent,color-mix(in srgb,var(--dsw-alias-tooltip-bg) 82%,transparent) 26px,color-mix(in srgb,var(--dsw-alias-tooltip-bg) 90%,transparent));font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.bdt-photo-heading{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px}.bdt-photo-heading strong{min-width:0;font-size:14px}.bdt-photo-date{white-space:nowrap}.bdt-photo-details{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:5px}.bdt-page .bdt-photo-caption a{min-width:0;color:inherit;text-underline-offset:2px}.bdt-photo-caption .bdt-swatches{flex-shrink:0;margin:0;gap:6px}.bdt-photo-caption .bdt-swatch{width:20px;height:20px;border-color:color-mix(in srgb,var(--dsw-alias-tooltip-label) 55%,transparent)}
.bdt-page .bdt-photo-refresh{position:absolute;top:12px;inset-inline-end:12px;display:flex;align-items:center;justify-content:center;width:44px;height:44px;min-height:44px;padding:0;border-radius:50%;border:1px solid color-mix(in srgb,var(--dsw-alias-tooltip-label) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-tooltip-bg) 86%,transparent);color:var(--dsw-alias-tooltip-label)}.bdt-photo-refresh svg{width:20px;height:20px}.bdt-page .bdt-photo-refresh:disabled{cursor:not-allowed}.bdt-page .bdt-photo-refresh[aria-busy=true]{cursor:wait}.bdt-page .bdt-photo-refresh:focus-visible{outline-color:var(--dsw-alias-tooltip-label);box-shadow:0 0 0 5px var(--dsw-alias-tooltip-bg)}.bdt-photo-refresh[aria-busy=true] svg{animation:bdt-refresh-spin 1s linear infinite}.bdt-photo-status{display:block;margin:8px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px}
@keyframes bdt-refresh-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.bdt-photo-refresh[aria-busy=true] svg{animation:none}}
.bdt-page .bdt-photo-nav{position:absolute;top:50%;z-index:2;display:flex;align-items:center;justify-content:center;width:44px;height:44px;min-height:44px;padding:0;border-radius:50%;border:1px solid color-mix(in srgb,var(--dsw-alias-tooltip-label) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-tooltip-bg) 72%,transparent);color:var(--dsw-alias-tooltip-label);transform:translateY(-50%);transition:background .15s ease,opacity .15s ease}
.bdt-page .bdt-photo-prev{inset-inline-start:12px}.bdt-page .bdt-photo-next{inset-inline-end:12px}
.bdt-photo-nav svg{width:20px;height:20px;display:block}
.bdt-page .bdt-photo-nav:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-tooltip-bg) 94%,transparent)}
.bdt-page .bdt-photo-nav:disabled{cursor:not-allowed;opacity:.4}
.bdt-page .bdt-photo-nav:focus-visible{outline-color:var(--dsw-alias-tooltip-label);box-shadow:0 0 0 5px var(--dsw-alias-tooltip-bg)}
.bdt-palette-group{min-width:0;padding:12px 0;margin:0;border:0}.bdt-palette-group legend{padding:0;font:inherit}
.bdt-palette-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:12px;margin-top:12px}
.bdt-palette-option{display:block;position:relative;min-width:0}.bdt-palette-choice{position:absolute;inset-inline-start:12px;top:12px;width:1px;height:1px;opacity:0;margin:0}
.bdt-palette-card{display:flex;flex-direction:column;gap:9px;height:100%;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:pointer}
.bdt-palette-choice:enabled+.bdt-palette-card:hover{border-color:var(--dsw-alias-brand-primary)}.bdt-palette-choice:checked+.bdt-palette-card{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary)}.bdt-palette-choice:focus-visible+.bdt-palette-card{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:4px}
.bdt-palette-caption{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}.bdt-palette-name{min-width:0;overflow-wrap:anywhere;line-height:1.4}.bdt-palette-check{display:flex;align-items:center;justify-content:center;flex:0 0 18px;height:18px;border-radius:50%;font-size:12px;visibility:hidden;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground)}.bdt-palette-choice:checked+.bdt-palette-card .bdt-palette-check{visibility:visible}
.bdt-palette-group:disabled .bdt-palette-card{cursor:not-allowed}.bdt-palette-group:disabled .bdt-palette-name{color:var(--dsw-alias-label-secondary)}
.bdt-palette-group,.bdt-palette-card,.bdt-mini,.bdt-mini *{box-sizing:border-box}
.bdt-sidebar-group{min-width:0}.bdt-sidebar-group summary{padding:12px 0;font:inherit;font-weight:600;cursor:pointer}
.bdt-sidebar-group fieldset{min-width:0;margin:0;padding:0;border:0}.bdt-sidebar-legend{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
${PALETTE_PREVIEW_CSS}
@media(max-width:560px){.bdt-page{padding:16px}.bdt-row{gap:8px}.bdt-row>label{width:100%}.bdt-row:has(.bdt-wallpaper-select,.bdt-filter-range)>.bdt-control,.bdt-page .bdt-wallpaper-select{width:100%}.bdt-filter-range{flex:1}}`;
      function Wallpaper() {
        const s = useState();
        // The cached backdrop covers the shell until the decoded image's style is committed.
        React.useLayoutEffect(() => {
          if (s.url || !s.settings.enabled) document.getElementById(BOOT_STYLE_ID)?.remove();
        }, [s.url, s.settings.enabled]);
        // DSH's transparent session tiles share the outer window's wallpaper and weather.
        const tiled = Boolean(window.frameElement?.matches('iframe[data-dsh-tile-layout]'));
        const condition = s.url && !tiled ? activeWeatherEffect(s) : null;
        const { parallaxMode, parallaxStrength } = s.settings;
        const parallaxUrl = s.settings.enabled && parallaxStrength > 0 && !tiled && isParallaxModeAvailable(s.meta, parallaxMode)
          ? parallaxDataUrl(s.url, parallaxMode) : '';
        const { mode, facing } = s.settings.weather;
        const dayStart = s.settings.mode === 'schedule' ? s.settings.day : null;
        const nightStart = s.settings.mode === 'schedule' ? s.settings.night : null;
        const { windKmh, windDegrees } = (mode === 'location' && s.observation) || {};
        const look = weatherLooks[condition];
        const [weatherRenderer, setWeatherRenderer] = React.useState(() => null);
        React.useEffect(() => {
          if (!look || weatherRenderer) return;
          let cancelled = false;
          void import(WEATHER_ASSET_PATH).then(renderer => {
            if (!cancelled) setWeatherRenderer(renderer);
          }).catch(() => { /* Keep showing the static wallpaper if the module fails to load. */ });
          return () => { cancelled = true; };
        }, [look, weatherRenderer]);
        const active = Boolean(look);
        const colors = React.useMemo(() => core.makeTokens(s.settings.dynamic ? s.accent : [112, 112, 112], s.settings.strength, s.settings.dynamic ? s.settings.paletteMode : 'monochrome', s.settings.dynamic ? s.settings.textColorMode : 'theme', s.settings.dynamic ? { pureBlackDark: s.settings.pureBlackDark, systemTweaks: s.settings.systemTweaks } : {}),
          [s.accent, s.settings.strength, s.settings.dynamic, s.settings.paletteMode, s.settings.textColorMode, s.settings.pureBlackDark, s.settings.systemTweaks]);
        const backdrop = React.useMemo(() => active ? weatherBackdrop(s.settings, colors, s.scheme) : null,
          [active, s.settings, colors, s.scheme]);
        const engine = React.useRef(null);
        const refreshCrop = React.useRef(null);
        const parallaxRef = React.useRef(null);
        React.useLayoutEffect(() => {
          if (!parallaxUrl) return;
          const createRenderer = parallaxMode === 'sharp' ? loadSharpParallaxRenderer : createDepthParallaxRenderer;
          const controller = mountParallaxWallpaper({
            document, window, url: s.url, photo: s.photo, dataUrl: parallaxUrl, createRenderer,
            imageWidth: s.imageWidth, imageHeight: s.imageHeight, settings: s.settings,
            loadData: loadParallaxForRenderer,
          });
          const mounted = { dataUrl: parallaxUrl, controller };
          mountedParallax = mounted;
          parallaxRef.current = controller;
          return () => {
            if (mountedParallax === mounted) mountedParallax = undefined;
            parallaxRef.current = null;
            controller.dispose();
          };
        }, [parallaxUrl, s.url, s.photo, parallaxMode]);
        React.useLayoutEffect(() => {
          parallaxRef.current?.update({ imageWidth: s.imageWidth, imageHeight: s.imageHeight, settings: s.settings });
        }, [s.imageWidth, s.imageHeight, s.settings]);
        React.useLayoutEffect(() => {
          if (!active || !weatherRenderer) return;
          const layer = createWeatherPane(document);
          layer.setAttribute('data-bdt-weather', '');
          layer.setAttribute('aria-hidden', 'true');
          document.body.prepend(layer);
          const scene = weatherRenderer.createWeatherEngine(document, layer.querySelector(PRECIPITATION_CANVAS), look, condition, s.photo, facing);
          engine.current = scene;
          const updateLight = () => scene?.updateLight(new Date());
          updateWindowLight = updateLight;
          return () => {
            if (updateWindowLight === updateLight) updateWindowLight = undefined;
            scene?.dispose();
            engine.current = null;
            layer.remove();
          };
        }, [active, weatherRenderer]);
        React.useLayoutEffect(() => {
          engine.current?.updateLight(new Date(), s.scheme, dayStart, nightStart);
        }, [active, weatherRenderer, s.scheme, dayStart, nightStart]);
        React.useLayoutEffect(() => {
          engine.current?.setBackdrop(backdrop);
        }, [weatherRenderer, backdrop]);
        React.useLayoutEffect(() => {
          engine.current?.setEffect(look, condition, s.photo);
        }, [weatherRenderer, condition, look, s.photo]);
        React.useLayoutEffect(() => {
          engine.current?.setWeather(windKmh, windDegrees, facing);
        }, [weatherRenderer, look, s.photo, windKmh, windDegrees, facing]);
        React.useLayoutEffect(() => {
          refreshCrop.current?.();
          parallaxRef.current?.syncSidebars();
        }, [weatherRenderer, s.settings.leftSidebar.background, s.settings.rightSidebar.background]);
        React.useLayoutEffect(() => {
          if (!s.settings.enabled || !s.url) return;
          const stopAlignment = alignWallpaper({
            document, window, surfaces: SIDEBAR_SURFACES, imageWidth: s.imageWidth, imageHeight: s.imageHeight,
            mountBackground: surface => mountSidebarBackground(document, surface, active),
            onLayout: (width, height, surfaces) => {
              if (active) {
                const panes = surfaces.map(([layer, box]) => [layer, box,
                  layer?.parentElement?.closest('[data-sidebar-right-panel]') ? 'right' : 'left']);
                refreshCrop.current = () => engine.current?.layout(width, height, panes);
                refreshCrop.current();
              }
              parallaxRef.current?.syncSidebars();
            },
          });
          return () => {
            stopAlignment();
            refreshCrop.current = null;
          };
        }, [s.settings.enabled, s.url, s.imageWidth, s.imageHeight, active]);
        if (!s.settings.enabled || !s.url) return null;
        const image = `url(${JSON.stringify(s.url)})`;
        const visibilityMatte = colors['--dsw-alias-bg-base'][s.scheme];
        const overlays = s.settings.strength < 100 ? [visibilityMatte] : [];
        const filter = wallpaperFilters.css({ selector: 'html', image, overlays, settings: s.settings, fixed: true, aligned: true });
        const mainBase = visibilityMatte.replace(/^rgba\((\d+, \d+, \d+), [^)]+\)$/, 'rgb($1)');
        const { base, matte } = sidebarColors(colors, s.scheme);
        const sidebars = sidebarBackgroundCSS({ settings: s.settings, image, overlays: [], matte, base });
        const parallaxCSS = parallaxUrl ? `
[data-bdt-sidebar-image]>[data-bdt-sidebar-canvas]{display:block;width:100%;height:100%;pointer-events:none}
html[data-bdt-parallax-active]::before{display:none}
html[data-bdt-parallax-active] [data-bdt-sidebar-image]{background-image:none!important}
` : '';
        return h('style', null, `html{background-color:${mainBase};background-image:none}${filter}${SHELL_WALLPAPER_CSS}${sidebars}${parallaxCSS}${active ? WEATHER_LAYOUT_CSS : ''}${s.settings.dynamic ? MARKETPLACE_THEME_CSS : ''}${s.settings.dynamic && s.settings.systemTweaks ? SYSTEM_TWEAKS_CSS : ''}${pluginPageCSS(s.settings.dynamic)}`);
      }
      function WeatherForm({ config, observation, status, row }) {
        const [draft, setDraft] = React.useState(config);
        const [locating, setLocating] = React.useState(false);
        const [error, setError] = React.useState('');
        const edit = (key, value) => { setError(''); setDraft(current => ({ ...current, [key]: value })); };
        function locate() {
          const failed = () => { setLocating(false); setError('weatherLocateFailed'); };
          if (!navigator.geolocation) { failed(); return; }
          setLocating(true); setError('');
          navigator.geolocation.getCurrentPosition(({ coords }) => {
            edit('location', `${coords.latitude.toFixed(2)}, ${coords.longitude.toFixed(2)}`);
            setLocating(false);
          }, failed, { timeout: 10000, maximumAge: 300000 });
        }
        function submit(event) {
          event.preventDefault();
          if (!draft.location.trim()) { setError('weatherLocationNeeded'); return; }
          if (draft.provider === 'custom' && !customEndpoint(draft.endpoint)) { setError('weatherEndpointInvalid'); return; }
          const refreshMinutes = Number(draft.refreshMinutes);
          if (!Number.isSafeInteger(refreshMinutes) || refreshMinutes < 1) { setError('weatherRefreshMinutesInvalid'); return; }
          update({ weather: { ...settings.weather, ...draft, refreshMinutes } });
          void weather.sync(settings, true);
        }
        const message = error || status;
        const wind = observation?.windKmh;
        const direction = observation?.windDegrees;
        const summary = observation && [observation.place, t(`weather.${observation.effect}`),
          wind != null ? `${t('weatherWind')} ${wind} km/h` : null,
          direction != null ? `${t('weatherWindDirection')} ${direction}°` : null].filter(Boolean).join(' · ');
        return h('form', { className: 'bdt-weather-form', onSubmit: submit },
          row('weatherLocation', h('input', { id: 'bdt-weatherLocation', type: 'text', required: true, maxLength: 200,
            placeholder: t('weatherLocationPlaceholder'), value: draft.location, disabled: locating, onChange: e => edit('location', e.target.value) }),
            h('button', { type: 'button', disabled: locating, onClick: locate }, t(locating ? 'weatherLocating' : 'weatherLocate'))),
          row('weatherProvider', h('select', { id: 'bdt-weatherProvider', className: 'bdt-wallpaper-select', value: draft.provider,
            onChange: e => edit('provider', e.target.value) }, ...WEATHER_PROVIDERS.map(value => h('option', { key: value, value }, t(`weatherProvider.${value}`))))),
          draft.provider === 'custom' && h('div', null,
            row('weatherEndpoint', h('input', { id: 'bdt-weatherEndpoint', type: 'url', required: true, maxLength: 2048,
              'aria-describedby': 'bdt-weatherEndpointHint', value: draft.endpoint, placeholder: 'https://example.com/weather', onChange: e => edit('endpoint', e.target.value) })),
            h('p', { id: 'bdt-weatherEndpointHint', className: 'bdt-muted' }, t('weatherEndpointHint'))),
          row('weatherRefreshMinutes', h('input', { id: 'bdt-weatherRefreshMinutes', type: 'number', min: 1, step: 1, required: true,
            value: draft.refreshMinutes, onChange: e => edit('refreshMinutes', e.target.value) })),
          h('div', { className: 'bdt-weather-actions' },
            h('div', { className: 'bdt-weather-summary' },
              h('span', { role: 'status', className: 'bdt-muted' }, message ? t(message) : summary),
              observation && config.provider !== 'custom' && h('a', { href: config.provider === 'open-meteo' ? 'https://open-meteo.com/' : 'https://wttr.in/',
                className: 'bdt-muted', target: '_blank', rel: 'noopener noreferrer' }, t(`weatherProvider.${config.provider}`))),
            h('button', { type: 'submit', disabled: locating }, t('weatherApply'))));
      }
      function Settings() {
        const locale = useLocale();
        const s = useState(), prefs = s.settings;
        const { facing, ...weatherConfig } = prefs.weather;
        const weatherChoice = prefs.weather.mode === 'fixed' ? prefs.weather.effect : prefs.weather.mode;
        const selectWeather = choice => {
          const patch = choice === 'off' || choice === 'location' ? { mode: choice } : { mode: 'fixed', effect: choice };
          update({ weather: { ...prefs.weather, ...patch } });
        };
        const [sidebarOpen, setSidebarOpen] = React.useState(() => Object.fromEntries(
          ['leftSidebar', 'rightSidebar'].map(key => [key, prefs[key].visibilityMode === 'custom'])));
        const group = (key, ...controls) => {
          const titleId = `bdt-group-${key}`;
          return h('section', { className: 'bdt-card', 'aria-labelledby': titleId },
            h('h3', { id: titleId }, t(`settingsGroup.${key}`)), ...controls);
        };
        const row = (label, control, hint, title = t(label)) => h('div', { key: label, className: 'bdt-row' }, h('label', { htmlFor: `bdt-${label}` }, title), h('div', { className: 'bdt-control' }, control, hint));
        const checkbox = key => h('input', { id: `bdt-${key}`, type: 'checkbox', checked: prefs[key], onChange: e => update({ [key]: e.target.checked }) });
        const filterOption = wallpaperFilters.options[prefs.filterMode], filterAmount = prefs.filterAmounts[prefs.filterMode];
        const filterLabel = `filterAmount.${prefs.filterMode}`, filterId = `bdt-${filterLabel}`;
        const parallaxAvailable = isParallaxModeAvailable(s.meta, prefs.parallaxMode);
        const showParallaxHint = s.meta && !parallaxAvailable;
        const parallaxValue = parallaxAvailable ? prefs.parallaxStrength : 0;
        const parallaxText = parallaxValue > 0 ? `${parallaxValue}%` : t('parallaxOff');
        const sidebarControls = key => {
          const sidebar = prefs[key], option = wallpaperFilters.options[sidebar.filterMode];
          const change = patch => update({ [key]: { ...sidebar, ...patch } });
          const id = field => `bdt-${key}.${field}`;
          const scopedRow = (field, control, hint, label = field) => row(`${key}.${field}`, control, hint, t(label));
          return h('details', { key, id: `bdt-${key}`, className: 'bdt-sidebar-group', open: sidebarOpen[key],
            onToggle: e => { const open = e.currentTarget.open; setSidebarOpen(current => ({ ...current, [key]: open })); },
          },
            h('summary', null, t(key)),
            h('fieldset', { disabled: !prefs.enabled },
              h('legend', { className: 'bdt-sidebar-legend' }, t(key)),
              scopedRow('background', h('select', { id: id('background'), className: 'bdt-wallpaper-select', value: sidebar.background, onChange: e => change({ background: e.target.value }) },
                ...['wallpaper', 'theme'].map(mode => h('option', { key: mode, value: mode }, t(`sidebarBackground.${mode}`)))), null, 'sidebarBackground'),
              scopedRow('visibilityMode', h('select', { id: id('visibilityMode'), className: 'bdt-wallpaper-select', value: sidebar.visibilityMode, disabled: sidebar.background !== 'wallpaper', onChange: e => change({ visibilityMode: e.target.value }) },
                ...['inherit', 'custom'].map(mode => h('option', { key: mode, value: mode }, t(`sidebarVisibility.${mode}`)))), null, 'sidebarVisibility'),
              sidebar.visibilityMode === 'custom' && scopedRow('visibility', h('input', { id: id('visibility'), className: 'bdt-filter-range', type: 'range', min: 10, max: 100, step: 1,
                value: sidebar.visibility, disabled: sidebar.background !== 'wallpaper', 'aria-valuetext': `${sidebar.visibility}%`,
                onChange: e => change({ visibility: Number(e.target.value) }),
              }), h('output', { htmlFor: id('visibility') }, `${sidebar.visibility}%`), 'sidebarVisibilityAmount'),
              scopedRow('tint', h('input', { id: id('tint'), type: 'checkbox', checked: sidebar.tint, disabled: sidebar.background !== 'wallpaper', onChange: e => change({ tint: e.target.checked }) }), null, 'sidebarTint'),
              scopedRow('filterMode', h('select', { id: id('filterMode'), className: 'bdt-wallpaper-select', value: sidebar.filterMode, disabled: sidebar.background !== 'wallpaper', onChange: e => change({ filterMode: e.target.value }) },
                ...['inherit', ...wallpaperFilters.modes].map(mode => h('option', { key: mode, value: mode }, t(`filter.${mode}`))))),
              option && scopedRow('filterAmount', h('input', { id: id('filterAmount'), className: 'bdt-filter-range', type: 'range', min: 0, max: option.max, step: 1,
                value: sidebar.filterAmounts[sidebar.filterMode], disabled: sidebar.background !== 'wallpaper',
                'aria-valuetext': option.unit === 'px' ? `${sidebar.filterAmounts[sidebar.filterMode]} ${t('filterPixels')}` : `${sidebar.filterAmounts[sidebar.filterMode]}%`,
                onChange: e => change({ filterAmounts: { ...sidebar.filterAmounts, [sidebar.filterMode]: Number(e.target.value) } }),
              }), h('output', { htmlFor: id('filterAmount') }, `${sidebar.filterAmounts[sidebar.filterMode]}${option.unit}`), `filterAmount.${sidebar.filterMode}`),
              scopedRow('toolbar', h('input', { id: id('toolbar'), type: 'checkbox', checked: sidebar.toolbar, onChange: e => change({ toolbar: e.target.checked }) }), null, 'sidebarToolbar')));
        };
        const tokens = React.useMemo(() => core.makeTokens(prefs.dynamic ? s.accent : [112, 112, 112], prefs.strength, prefs.dynamic ? prefs.paletteMode : 'monochrome', prefs.dynamic ? prefs.textColorMode : 'theme', prefs.dynamic ? { pureBlackDark: prefs.pureBlackDark, systemTweaks: prefs.systemTweaks } : {}), [s.accent, prefs.strength, prefs.paletteMode, prefs.dynamic, prefs.textColorMode, prefs.pureBlackDark, prefs.systemTweaks]);
        // Each option previews its own real palette. Selection/theme changes
        // must not recalculate all ten paired palettes or fetch another image.
        const palettes = React.useMemo(() => core.PALETTE_MODES.map(mode => ({ mode, tokens: core.makeTokens(s.accent, prefs.strength, mode, prefs.textColorMode, { pureBlackDark: prefs.pureBlackDark, systemTweaks: prefs.systemTweaks }) })), [s.accent, prefs.strength, prefs.textColorMode, prefs.pureBlackDark, prefs.systemTweaks]);
        const paletteGroup = React.useId();
        // Prefetch the archive window once so the navigation arrows know their bounds.
        React.useEffect(() => {
          if (prefs.enabled && prefs.market !== 'nasa') void loadHistoryIndex();
        }, [prefs.enabled, prefs.market, prefs.resolution, s.meta?.date, s.historyIndex]);
        const historyAvailable = prefs.market !== 'nasa';
        const shownMeta = s.meta;
        const shownUrl = s.url;
        const shownIsNasa = shownMeta?.market === 'nasa';
        const copyrightUrl = typeof shownMeta?.copyrightUrl === 'string'
          && (shownIsNasa ? /^https:\/\/www\.nasa\.gov\// : /^https:\/\/(?:www|cn)\.bing\.com\//).test(shownMeta.copyrightUrl)
          ? shownMeta.copyrightUrl
          : (shownIsNasa ? 'https://www.nasa.gov/image-of-the-day/' : 'https://www.bing.com/');
        const historyIndex = s.historyIndex?.key === historyKey() ? s.historyIndex : null;
        const historyDates = historyIndex?.days || [];
        const historyPosition = historyDates.indexOf(historyAnchor());
        const canBrowseOlder = historyAvailable && prefs.enabled && !s.busy && !s.historyBusy && (historyPosition >= 0 ? historyPosition < historyDates.length - 1 : !historyIndex || historyDates.length > 0);
        const canBrowseNewer = historyAvailable && prefs.enabled && !s.busy && !s.historyBusy && historyPosition > 0;
        const navButton = (direction, enabled) => h('button', {
          className: `bdt-photo-nav bdt-photo-${direction === 'older' ? 'prev' : 'next'}`, type: 'button', disabled: !enabled,
          'aria-label': t(direction === 'older' ? 'historyPrev' : 'historyNext'), title: t(direction === 'older' ? 'historyPrev' : 'historyNext'),
          onClick: () => void browseHistory(direction),
        }, h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
          h('path', { d: direction === 'older' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7' })));
        return h('section', { className: 'bdt-page', 'aria-label': t('title') },
          h('style', null, css), h('h2', null, t('title')),
          h('figure', { className: 'bdt-photo' },
            shownUrl ? h('div', { className: 'bdt-preview' },
              h('img', { className: 'bdt-preview-image', src: shownUrl, alt: shownMeta?.title || t('preview') }))
              : h('div', { className: 'bdt-preview', role: 'img', 'aria-label': t('preview') }),
            shownMeta && h('figcaption', { className: 'bdt-photo-caption' },
              h('div', { className: 'bdt-photo-heading' }, h('strong', null, shownMeta.title || t('preview')), h('span', { className: 'bdt-photo-date' }, `${shownMeta.date} · ${t(`market.${shownMeta.market}`)}`)),
              h('div', { className: 'bdt-photo-details' }, h('a', { href: copyrightUrl, target: '_blank', rel: 'noopener noreferrer' }, shownMeta.copyright || t(shownIsNasa ? 'source.nasa' : 'source')),
                prefs.dynamic && h('div', { className: 'bdt-swatches', 'aria-label': t('palette') }, ...['light', 'dark'].map(mode => h('span', { key: mode, className: 'bdt-swatch', title: t(mode), style: { backgroundColor: tokens['--dsw-alias-brand-primary'][mode] } }))))),
            historyAvailable && navButton('older', canBrowseOlder),
            historyAvailable && navButton('newer', canBrowseNewer),
            h('button', { className: 'bdt-photo-refresh', type: 'button', disabled: s.busy || s.historyBusy || !prefs.enabled, 'aria-label': t('refresh'), title: t('refresh'), 'aria-busy': s.busy, onClick: () => refresh({ force: true }) },
              h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
                h('path', { d: 'M3 12a9 9 0 0 1 15.36-6.36L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.36 6.36L3 16M8 16H3v5' })))),
          h('span', { className: 'bdt-photo-status', role: 'status', 'aria-live': 'polite' }, !prefs.enabled ? t('paused') : s.historyBusy ? t('historyLoading') : s.historyIssue ? t(s.historyIssue) : s.busy ? t('loading') : s.issue ? t(s.issue) : t(s.meta ? (s.meta.resolution || '1080p') !== prefs.resolution ? 'sourceFailed' : s.meta.market === prefs.market ? 'ready' : 'sourceFailed' : 'waiting')),
          h('div', { className: 'bdt-row' },
            h('span', null, t(s.followsDefault ? 'followingDefault' : 'deviceSettings')),
            h('div', { className: 'bdt-control' },
              h('button', { type: 'button', disabled: s.defaultBusy, onClick: () => profileDefault('save') }, t('saveDefault')),
              h('button', { type: 'button', disabled: s.defaultBusy, onClick: () => profileDefault('load') }, t('useDefault')))),
          s.defaultNotice && h('p', { role: 'status' }, t(s.defaultNotice)),
          group('wallpaper',
            row('enabled', checkbox('enabled')),
            row('market', h('select', { id: 'bdt-market', value: prefs.market, onChange: e => update({ market: e.target.value }), className: 'bdt-wallpaper-select' }, ...['zh-CN', 'en-US', 'nasa'].map(market => h('option', { key: market, value: market }, t(`market.${market}`))))),
            row('resolution', h('select', { id: 'bdt-resolution', value: prefs.resolution, disabled: !prefs.enabled, onChange: e => update({ resolution: e.target.value }), className: 'bdt-wallpaper-select' }, ...core.RESOLUTIONS.map(resolution => h('option', { key: resolution, value: resolution }, t(`resolution.${resolution}`)))))),
          group('appearance',
            row('mode', h('select', { id: 'bdt-mode', value: prefs.mode, onChange: e => update({ mode: e.target.value }) }, ...['schedule', 'system', 'follow', 'light', 'dark'].map(mode => h('option', { key: mode, value: mode }, t(mode))))),
            prefs.mode === 'schedule' && ['day', 'night'].map(key => row(key, h('input', { id: `bdt-${key}`, type: 'time', value: prefs[key], onChange: e => update({ [key]: e.target.value }) })))),
          group('background',
            row('strength', h('input', { id: 'bdt-strength', type: 'range', min: 10, max: 100, step: 1, value: prefs.strength, 'aria-valuetext': `${prefs.strength}%`, onChange: e => update({ strength: Number(e.target.value) }) }), h('output', { htmlFor: 'bdt-strength' }, `${prefs.strength}%`)),
            row('filterMode', h('select', { id: 'bdt-filterMode', className: 'bdt-wallpaper-select', value: prefs.filterMode, disabled: !prefs.enabled, onChange: e => update({ filterMode: e.target.value }) },
              ...wallpaperFilters.modes.map(mode => h('option', { key: mode, value: mode }, t(`filter.${mode}`))))),
            filterOption && row(filterLabel, h('input', { id: filterId, className: 'bdt-filter-range', type: 'range', min: 0, max: filterOption.max, step: 1,
              value: filterAmount, disabled: !prefs.enabled, 'aria-valuetext': filterOption.unit === 'px' ? `${filterAmount} ${t('filterPixels')}` : `${filterAmount}%`,
              onChange: e => update({ filterAmounts: { ...prefs.filterAmounts, [prefs.filterMode]: Number(e.target.value) } }),
            }), h('output', { htmlFor: filterId }, `${filterAmount}${filterOption.unit}`)),
            h('div', null,
              row('parallaxMode', h('select', { id: 'bdt-parallaxMode', className: 'bdt-wallpaper-select', value: prefs.parallaxMode, disabled: !prefs.enabled,
                'aria-describedby': showParallaxHint ? 'bdt-parallaxHint' : undefined,
                onChange: e => update({ parallaxMode: e.target.value }),
              }, ...PARALLAX_MODES.map(mode => h('option', { key: mode, value: mode }, t(`parallaxMode.${mode}`))))),
              row('parallax', h('input', { id: 'bdt-parallax', className: 'bdt-filter-range', type: 'range', min: 0, max: 100, step: 1,
                value: parallaxValue, disabled: !prefs.enabled || !parallaxAvailable,
                'aria-valuetext': parallaxText,
                onChange: e => update({ parallaxStrength: Number(e.target.value) }),
              }), h('output', { htmlFor: 'bdt-parallax' }, parallaxText)),
              showParallaxHint && h('p', { id: 'bdt-parallaxHint', className: 'bdt-muted bdt-field-hint' }, t(`parallaxUnavailable.${prefs.parallaxMode}`), ' ',
                prefs.parallaxMode === 'sharp' && h('a', { href: `${SHARP_DOCS_URL}${locale?.active === 'zh' ? '.zh-CN' : ''}.md`, target: '_blank', rel: 'noopener noreferrer' }, t('parallaxSetup.sharp'))))),
          group('sidebars', ...['leftSidebar', 'rightSidebar'].map(sidebarControls)),
          group('weather',
            row('weatherChoice', h('select', { id: 'bdt-weatherChoice', className: 'bdt-wallpaper-select', value: weatherChoice, disabled: !prefs.enabled,
              onChange: e => selectWeather(e.target.value) },
              ...weatherChoices.map(choice => h('option', { key: choice, value: choice },
                t(WEATHER_EFFECTS.includes(choice) ? `weather.${choice}` : `weatherChoice.${choice}`))))),
            prefs.enabled && prefs.weather.mode !== 'off' && row('weatherFacing', h('select', {
              id: 'bdt-weatherFacing', className: 'bdt-wallpaper-select', value: facing,
              onChange: e => update({ weather: { ...prefs.weather, facing: e.target.value } }),
            }, ...Object.keys(FACING_BEARINGS).map(value => h('option', { key: value, value }, t(`weatherFacing.${value}`))))),
            prefs.enabled && prefs.weather.mode === 'location' && h(WeatherForm, { key: JSON.stringify(weatherConfig), config: weatherConfig,
              observation: s.observation, status: s.weatherStatus, row })),
          group('colours',
            row('dynamic', checkbox('dynamic')),
            row('textColorMode', h('select', { id: 'bdt-textColorMode', className: 'bdt-wallpaper-select', value: prefs.textColorMode, disabled: !prefs.dynamic, onChange: e => update({ textColorMode: e.target.value }) },
              ...core.TEXT_COLOR_MODES.map(mode => h('option', { key: mode, value: mode }, t(`textColorMode.${mode}`))))),
            row('pureBlackDark', h('input', { id: 'bdt-pureBlackDark', type: 'checkbox', checked: prefs.pureBlackDark, disabled: !prefs.dynamic, onChange: e => update({ pureBlackDark: e.target.checked }) })),
            row('systemTweaks', h('input', { id: 'bdt-systemTweaks', type: 'checkbox', checked: prefs.systemTweaks, disabled: !prefs.dynamic, onChange: e => update({ systemTweaks: e.target.checked }) })),
            h('fieldset', { className: 'bdt-palette-group', disabled: !prefs.dynamic },
              h('legend', null, t('paletteMode')),
              h('div', { className: 'bdt-palette-grid' }, ...palettes.map(({ mode, tokens: previewTokens }) =>
                h('label', { key: mode, className: 'bdt-palette-option', htmlFor: `${paletteGroup}-${mode}` },
                  h('input', { id: `${paletteGroup}-${mode}`, className: 'bdt-palette-choice', type: 'radio', name: paletteGroup, value: mode, checked: prefs.paletteMode === mode, onChange: () => update({ paletteMode: mode }) }),
                  h('span', { className: 'bdt-palette-card' }, renderPaletteMiniature(h, previewTokens),
                    h('span', { className: 'bdt-palette-caption' }, h('span', { className: 'bdt-palette-name' }, t(`palette.${mode}`)), h('span', { className: 'bdt-palette-check', 'aria-hidden': true }, '✓')))))))),
          s.storageIssue && h('p', { role: 'status' }, t('storageFailed')));
      }
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'bing-daily-theme.wallpaper', order: -100 }, Wallpaper));
      ctx.effect(() => {
        const register = () => ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'bing-daily-theme', order: 25, label: () => t('title') }, Settings));
        let dispose = register();
        const unsubscribe = ctx.locale.subscribe(() => { dispose(); dispose = register(); });
        return () => { unsubscribe(); dispose(); };
      });
      ctx.effect(() => {
        const timer = setInterval(tick, 60000);
        const wake = () => {
          if (document.visibilityState !== 'visible') return;
          if (followsDefault) void profileDefault('load');
          tick();
          void weather.sync(settings);
        };
        const online = () => { if (followsDefault) void profileDefault('load'); lastCheck = 0; tick(); };
        const storage = event => {
          if (event.key !== KEY) return;
          try {
            // A drag can queue many cross-window events. Ignore superseded
            // values and never echo a received value back into localStorage.
            if (event.newValue !== localStorage.getItem(KEY)) return;
            const record = JSON.parse(event.newValue);
            const follow = !record || record.followsDefault === true;
            revision++;
            if (follow !== followsDefault) {
              followsDefault = follow;
              publish({ followsDefault, defaultNotice: '' });
            }
            update(core.normalizeSettings(record), false);
          } catch { /* Ignore invalid third-party storage writes. */ }
        };
        const stopReducedMotionListener = listenForReducedMotion(reducedMotion, () => {
          if (reducedMotion.matches) discardParallaxPrefetch();
        });
        document.addEventListener('visibilitychange', wake); window.addEventListener('online', online); window.addEventListener('storage', storage);
        // HTTP cache can be disabled while the last wallpaper palette is still available.
        try {
          const boot = JSON.parse(localStorage.getItem(BOOT_CACHE_KEY));
          if (settings.enabled && settings.dynamic && boot?.version === 3 && matchesWallpaperSource(boot, settings)) {
            startupWallpaper = boot;
            if (isImagePalette(boot.accent, settings.paletteMode)) {
              publish({ accent: boot.accent });
              syncTokens();
            }
          }
        } catch { /* Start with daily metadata if storage is unavailable. */ }
        const start = () => {
          if (!alive) return;
          syncMode(); void refresh(); void weather.sync(settings);
        };
        if (followsDefault) void profileDefault('load', true).then(start);
        else start();
        return () => {
          stopReducedMotionListener();
          weather.dispose(); alive = false; generation++; clearInterval(timer); controller?.abort(); stopHistoryRequest(); discardPalette(); discardParallaxPrefetch();
          mountedParallax?.controller.dispose();
          mountedParallax = undefined;
          document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', online); window.removeEventListener('storage', storage);
          document.getElementById(BOOT_STYLE_ID)?.remove();
          tokenDisposer?.(); restoreTheme(); listeners.clear();
        };
      });
    },
  };
}
