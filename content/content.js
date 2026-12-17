/**
 * YouTube Fast Forward & Rewind – content script
 *
 * Architecture:
 *  - cfg           : immutable frozen constants
 *  - state         : single mutable object; mutated in place, never spread
 *  - Stats         : batched stat tracking to avoid storage read-write races
 *  - VideoWatcher  : finds & caches the video element, tracks buffering state
 *  - VideoSrc      : scoped MutationObserver for in-page video changes
 *  - PlayerUI      : injects / removes control buttons into the player DOM
 *  - SkipIndicator : the translucent seek-direction overlay
 *  - KeyHandler    : keyboard + media-key continuous-seek logic
 *  - init / cleanup: lifecycle wiring
 */

'use strict';

// ─── Constants ────────────────────────────────────────────────────────────────

function deepFreeze(obj) {
    Object.freeze(obj);
    Object.values(obj).forEach(v => { if (v && typeof v === 'object') deepFreeze(v); });
    return obj;
}

const cfg = deepFreeze({
    sel: {
        video:            '#movie_player video, video.html5-main-video, #player-container-id video, #id-tv-container video',
        chromeControls:   '.ytp-chrome-controls',
        timeDisplay:      '.ytp-time-display.notranslate',
        rightControlsFallbacks: [
            '.ytp-right-controls-left',
            '.ytp-right-controls',
            '.vjs-control-bar',
            '.shaka-bottom-controls',
            '.ypcs-control-buttons-right',
        ],
        leftControlsFallbacks: [
            '.ytp-left-controls',
            '.ypcs-control-buttons-left',
        ],
        previewPlayer: '#inline-preview-player',
    },
    cls: {
        fwdBtn:    'ffBtnFfrw',
        rwdBtn:    'rwBtnFfrw',
        extraFwdBtn: 'extraFfBtnFfrw',
        extraRwdBtn: 'extraRwBtnFfrw',
        container: 'buttonsContainer',
    },
    indicatorId: 'yt-ffrw-skip-indicator',
    retry: { maxAttempts: 100, delayMs: 100 },
    observerRetry: { maxAttempts: 40, delayMs: 250 },
    timing: {
        holdThreshold:      400,
        rapidTapWindow:     300,
        indicatorHideDelay: 500,
        feedbackDeadline:   100,
    },
    debounce: {
        mutation:   400,
        navigation: 200,
        fullscreen: 100,
        resize:     150,
    },
});

const CONTENT_DEFAULTS = Object.freeze({
    extensionEnabled: true,
    buttonSkipEnabled: true,
    keyboardShortcutsEnabled: true,
    forwardSkipTime: 10,
    backwardSkipTime: 10,
    extraButtonsEnabled: false,
    extraForwardSkipTime: 30,
    extraBackwardSkipTime: 30,
    keyboardForward: 5,
    keyboardBackward: 5,
    keyboardForwardKey: 'ArrowRight',
    keyboardBackwardKey: 'ArrowLeft',
    seekInterval: 150,
    progressBarUpdateDelay: 150,
    navigationInitDelay: 250,
    ignoreBufferingProtection: false,
    buttonPosition: 'left',
});
const CONTENT_SETTING_KEYS = Object.keys(CONTENT_DEFAULTS);
const EXTENSION_BUTTON_QUERY = [cfg.cls.rwdBtn, cfg.cls.fwdBtn, cfg.cls.extraRwdBtn, cfg.cls.extraFwdBtn]
    .map(name => `.${name}`).join(',');
const OWNED_CONTAINER_ATTRIBUTE = 'data-ffrw-controls';

function boundedInteger(value, fallback, min, max) {
    const number = Number(value ?? fallback);
    if (!Number.isFinite(number)) return fallback;
    return Math.round(Math.max(min, Math.min(max, number)));
}

function normalizeContentHotkey(value, fallback) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 64) return fallback;
    return value.length === 1 ? value.toLowerCase() : value;
}

function normalizeContentSettings(raw = {}) {
    const normalized = { ...CONTENT_DEFAULTS };
    ['extensionEnabled', 'buttonSkipEnabled', 'keyboardShortcutsEnabled', 'ignoreBufferingProtection', 'extraButtonsEnabled']
        .forEach(key => { if (typeof raw[key] === 'boolean') normalized[key] = raw[key]; });
    for (const key of ['forwardSkipTime', 'backwardSkipTime', 'extraForwardSkipTime',
        'extraBackwardSkipTime', 'keyboardForward', 'keyboardBackward']) {
        normalized[key] = boundedInteger(raw[key], CONTENT_DEFAULTS[key], 1, 99);
    }
    normalized.seekInterval = boundedInteger(raw.seekInterval, 150, 50, 2000);
    normalized.progressBarUpdateDelay = boundedInteger(raw.progressBarUpdateDelay, 150, 0, 2000);
    normalized.navigationInitDelay = boundedInteger(raw.navigationInitDelay, 250, 0, 5000);
    normalized.keyboardForwardKey = normalizeContentHotkey(raw.keyboardForwardKey, 'ArrowRight');
    normalized.keyboardBackwardKey = normalizeContentHotkey(raw.keyboardBackwardKey, 'ArrowLeft');
    if (normalized.keyboardForwardKey === normalized.keyboardBackwardKey) {
        normalized.keyboardBackwardKey = normalized.keyboardForwardKey === 'ArrowLeft' ? 'ArrowRight' : 'ArrowLeft';
    }
    normalized.buttonPosition = raw.buttonPosition === 'right' ? 'right' : 'left';
    return normalized;
}

// ─── Player DOM helpers ───────────────────────────────────────────────────────

function isInPreviewPlayer(element) {
    return !!element?.closest(cfg.sel.previewPlayer);
}

function findLastControl(selectors) {
    const player = getMoviePlayer() ?? document;
    for (const sel of selectors) {
        const candidates = player.querySelectorAll(sel);
        for (let i = candidates.length - 1; i >= 0; i--) {
            if (!isInPreviewPlayer(candidates[i])) return candidates[i];
        }
    }
    return null;
}

function getRightControls() {
    return findLastControl(cfg.sel.rightControlsFallbacks);
}

function getLeftControls() {
    return findLastControl(cfg.sel.leftControlsFallbacks);
}

const PLAYER_CONTAINER_SELECTORS = [
    '#movie_player',
    '.html5-video-player',
    '#c4-player',
    '.shaka-video-container',
    '#player-container .video-js',
    '.main-video-section > .video-container',
    '#player-container-id',
    '#id-tv-container',
];
const PLAYER_CONTAINER_QUERY = PLAYER_CONTAINER_SELECTORS.join(',');

function getMoviePlayer() {
    if (state.cachedMoviePlayer?.isConnected && !isInPreviewPlayer(state.cachedMoviePlayer)) return state.cachedMoviePlayer;
    state.cachedMoviePlayer = findMoviePlayer();
    return state.cachedMoviePlayer;
}

function findMoviePlayer() {
    for (const selector of PLAYER_CONTAINER_SELECTORS) {
        for (const element of document.querySelectorAll(selector)) {
            if (element.isConnected && !isInPreviewPlayer(element)) return element;
        }
    }
    return null;
}

// ─── State ────────────────────────────────────────────────────────────────────

const state = {
    settings: { ...CONTENT_DEFAULTS },
    lastUrl:  '',

    retryAttempts:        0,
    observerAttempts:     0,
    observerInitTimeout:  null,
    navigationInitTimeout: null,
    waitGeneration:       0,
    retryTimer:          null,

    navObserver:    null,
    playerObserver: null,
    observedPlayer: null,

    videoListeners: null,
    keysAttached:  false,
    activeSeekKey: null,
    activeSeekCode: null,
    seekInterval:  null,
    holdTimeout:   null,
    indicatorTimeout: null,

    activePress: null,
    suppressClick: null,

    cachedMoviePlayer: null,
    settingsReadGeneration: 0,
    settingsRetryTimer: null,
};

// ─── Logging ──────────────────────────────────────────────────────────────────

function createErrorEntry(ctx, err) {
    return {
        ts:      new Date().toISOString(),
        context: ctx,
        message: err instanceof Error ? err.message : String(err),
        stack:   err instanceof Error ? err.stack   : undefined,
    };
}

function logError(ctx, err) {
    console.error('[FFRW]', ctx, err);
    if (!chrome.runtime?.id) return;
    chrome.runtime.sendMessage({ action: 'logError', entry: createErrorEntry(ctx, err) }).catch(() => {});
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function debounce(fn, wait) {
    let t;
    const debounced = (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), wait); };
    debounced.cancel = () => { clearTimeout(t); t = null; };
    return debounced;
}

function isWatchPage() {
    try {
        const url = new URL(document.URL);
        const isYouTube = url.hostname === 'youtube.com' || url.hostname.endsWith('.youtube.com');
        return isYouTube && url.pathname === '/watch';
    } catch {
        return false;
    }
}

function sameWatchVideo(previousUrl) {
    if (document.URL === previousUrl) return true;
    if (!previousUrl || !isWatchPage()) return false;
    const previous = new URL(previousUrl);
    const current = new URL(document.URL);
    const id = current.searchParams.get('v');
    return Boolean(id) && previous.pathname === '/watch' && previous.origin === current.origin
        && previous.searchParams.get('v') === id;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

function isEditable(el) {
    // A web component receives the retargeted key event when its input has focus.
    let focused = el;
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
    return Boolean(focused?.isContentEditable) || EDITABLE_TAGS.has(focused?.tagName?.toUpperCase());
}

const isFirefox = (() => { const r = navigator.userAgent.includes('Firefox'); return () => r; })();

// ─── Stats ────────────────────────────────────────────────────────────────────

const statsQueue = { totalSecondsSkipped: 0, totalSkips: 0, buttonSkips: 0, keyboardSkips: 0 };
let statsFlushTimer = null;
let statsFlushInFlight = null;
let statsRetryDelay = 0;

function resetStatsQueue() {
    const delta = { ...statsQueue };
    statsQueue.totalSecondsSkipped = statsQueue.totalSkips = statsQueue.buttonSkips = statsQueue.keyboardSkips = 0;
    return delta;
}

function restoreStatsQueue(delta) {
    statsQueue.totalSecondsSkipped += delta.totalSecondsSkipped;
    statsQueue.totalSkips          += delta.totalSkips;
    statsQueue.buttonSkips         += delta.buttonSkips;
    statsQueue.keyboardSkips       += delta.keyboardSkips;
}

async function persistStatsDelta(delta) {
    const response = await chrome.runtime.sendMessage({ action: 'recordStats', delta });
    if (!response?.ok) throw new Error(response?.error || 'Could not save statistics');
}

async function flushStats() {
    clearTimeout(statsFlushTimer);
    statsFlushTimer = null;
    if (statsFlushInFlight) {
        await statsFlushInFlight;
        return flushStats();
    }
    if (!chrome.runtime?.id) return false;
    if (statsQueue.totalSkips <= 0 && statsQueue.totalSecondsSkipped <= 0) return true;
    const delta = resetStatsQueue();
    const operation = (async () => {
        try {
            await persistStatsDelta(delta);
            statsRetryDelay = 0;
            return true;
        } catch (e) {
            restoreStatsQueue(delta);
            // Preserve the batch during outages without filling the entire
            // diagnostics log or waking the background every two seconds.
            if (!statsRetryDelay) logError('stats', e);
            statsRetryDelay = Math.min(60000, statsRetryDelay * 2 || 2000);
            if (chrome.runtime?.id && statsFlushTimer === null) {
                statsFlushTimer = setTimeout(flushStats, statsRetryDelay);
            }
            return false;
        }
    })();
    statsFlushInFlight = operation;
    try {
        return await operation;
    } finally {
        if (statsFlushInFlight === operation) statsFlushInFlight = null;
    }
}

const Stats = {
    track(delta, source) {
        statsQueue.totalSecondsSkipped += Math.abs(delta);
        statsQueue.totalSkips          += 1;
        statsQueue.buttonSkips         += source === 'button'   ? 1 : 0;
        statsQueue.keyboardSkips       += source === 'keyboard' ? 1 : 0;
        // Keep long holds visible in the popup and bound the unflushed batch.
        if (statsFlushTimer === null) statsFlushTimer = setTimeout(flushStats, 500);
    },
    flushNow() {
        clearTimeout(statsFlushTimer);
        statsFlushTimer = null;
        return flushStats();
    },
};

// ─── VideoWatcher ─────────────────────────────────────────────────────────────

const VideoWatcher = {
    _ref: null,

    _usableCachedVideo() {
        const cached = this._ref?.deref();
        if (!cached) return null;
        if (isUsableCachedVideo(cached)) return cached;
        this._detach(cached);
        return null;
    },

    _bestVideo() {
        // Skip hover previews, detached videos and transient NaN timestamps.
        // Limit selection to the active player, including during ad breaks.
        const player = getMoviePlayer();
        if (!player) return null;
        let fallback = null;
        let nested = null;
        for (const video of player.querySelectorAll(cfg.sel.video)) {
            if (!isUsableCachedVideo(video)) continue;
            const owner = video.closest(PLAYER_CONTAINER_QUERY);
            // During a swap the only playable video may be inside another
            // player wrapper. Prefer direct ownership when both are present.
            if (owner !== player) {
                nested ??= video;
                continue;
            }
            if (video.classList.contains('html5-main-video')) return video;
            fallback ??= video;
        }
        return fallback ?? nested;
    },

    get() {
        const cached = this._usableCachedVideo();
        if (cached) return cached;
        const best = this._bestVideo();
        if (best) { this._attach(best); return best; }
        return null;
    },

    _attach(v) {
        this._detach(this._ref?.deref());
        const listeners = createVideoListeners(v);
        addVideoListeners(v, listeners);
        this._ref            = new WeakRef(v);
        state.videoListeners = listeners;
    },

    _detach(v) {
        cancelSeekFeedback();
        if (v === observedVideo) teardownVideoSrcObserver();
        _intendedTime = null;
        const activeListeners = state.videoListeners;
        state.videoListeners = null;
        this._ref = null;
        detachVideoListeners(v, activeListeners);
    },

    release() { this._detach(this._ref?.deref()); },
};

function isUsableCachedVideo(video) {
    return video?.isConnected
        && !video.error && !video.hidden
        && video.style.display !== 'none'
        && video.style.visibility !== 'hidden'
        && !isInPreviewPlayer(video)
        && Number.isFinite(video.currentTime)
        && video.readyState >= HTMLMediaElement.HAVE_METADATA;
}

function detachVideoListeners(video, activeListeners) {
    if (!video || !activeListeners) return;
    for (const [eventName, listener] of Object.entries(activeListeners)) {
        video.removeEventListener(eventName, listener);
    }
}

function addVideoListeners(video, listeners) {
    Object.entries(listeners).forEach(([eventName, listener]) => {
        video.addEventListener(eventName, listener);
    });
}

function createVideoListeners(video) {
    const onSeeking = () => {
        const changedTarget = !isFirefox() && _intendedTime !== null && Math.abs(video.currentTime - _intendedTime) > 0.5;
        if (changedTarget || !isRecentExtensionSeek()) {
            cancelSeekFeedback();
            _intendedTime = null;
            stopKeySeek();
            PlayerUI.stopHold();
        }
    };
    const resetSeek = () => {
        cancelSeekFeedback();
        stopKeySeek();
        PlayerUI.stopHold(true);
        _intendedTime = null;
    };

    return {
        seeking: onSeeking,
        seeked: () => { _intendedTime = null; },
        ended: () => {
            _intendedTime = null;
            stopKeySeek();
            PlayerUI.stopHold();
        },
        loadstart: resetSeek,
        error: resetSeek,
        emptied: resetSeek,
    };
}

// ─── VideoSrc observer ────────────────────────────────────────────────────────

let _videoSrcObserver = null, _srcDebounceTimer = null, observedVideo = null;

function observeVideoSrc() {
    const v = VideoWatcher._ref?.deref();
    if (v && observedVideo === v) return;
    teardownVideoSrcObserver();
    if (!v?.isConnected) return;
    observedVideo = v;
    _videoSrcObserver = new MutationObserver(() => {
        clearTimeout(_srcDebounceTimer);
        _srcDebounceTimer = setTimeout(() => {
            _srcDebounceTimer = null;
            if (!isWatchPage() || !state.settings.extensionEnabled) return;
            VideoWatcher.get();
            if (state.settings.buttonSkipEnabled) tryInject(0);
        }, 150);
    });
    _videoSrcObserver.observe(v, { attributeFilter: ['src'] });
}

function teardownVideoSrcObserver() {
    observedVideo = null;
    _videoSrcObserver?.disconnect(); _videoSrcObserver = null;
    if (_srcDebounceTimer !== null) { clearTimeout(_srcDebounceTimer); _srcDebounceTimer = null; }
}

// ─── Seek ─────────────────────────────────────────────────────────────────────

let _intendedTime = null;
let _lastExtensionSeekAt = 0;

function monotonicNow() {
    return typeof performance?.now === 'function' ? performance.now() : Date.now();
}

function isRecentExtensionSeek() {
    return monotonicNow() - _lastExtensionSeekAt < 250;
}

function canSeekTo(v, target, repeating) {
    if (state.settings.ignoreBufferingProtection) return true;
    // A paused seek can stall without "waiting". Read the media state on
    // every press so clicks and shortcuts can't race the event handlers.
    const ready = v.paused ? HTMLMediaElement.HAVE_CURRENT_DATA : HTMLMediaElement.HAVE_FUTURE_DATA;
    if (!v.seeking && v.readyState >= ready) return true;
    if (repeating) return false;

    // Let a deliberate tap return to loaded footage without starting
    // another network seek. Never queue inputs for later playback.
    const ranges = v.buffered;
    for (let i = 0; i < ranges.length; i++) {
        if (target >= ranges.start(i) && target < ranges.end(i)) return true;
    }
    return false;
}

function seekBase(v) {
    const canReuseIntendedTime = isFirefox()
        && _intendedTime !== null
        && Math.abs(_intendedTime - v.currentTime) < 2;
    return canReuseIntendedTime ? _intendedTime : v.currentTime;
}

function clampedSeekTime(v, base, delta) {
    // currentTime can be NaN briefly during ad transitions or video element
    // reuse. Math.max(0, NaN) returns NaN, and setting currentTime = NaN
    // silently snaps the video to the beginning — so guard explicitly.
    if (!Number.isFinite(base) || !Number.isFinite(delta)) return null;
    // A live stream can have an infinite duration but only a sliding DVR
    // window. Count the distance we can actually travel at either edge.
    if (v.duration === Infinity) {
        const ranges = v.seekable;
        const target = base + delta;
        let edge = null;
        // A pause can leave currentTime just outside the DVR window.
        // Prefer a valid destination even if the source has expired, and
        // allow a skip to cross a gap when it lands in another range.
        for (let i = 0; i < ranges.length; i++) {
            const start = ranges.start(i);
            const end = ranges.end(i);
            if (target >= start && target <= end) return target;
            if (target < start) return delta < 0 && start <= base ? start : edge;
            if (end >= base) edge = end;
        }
        return edge;
    }
    if (!Number.isFinite(v.duration)) return null;
    return Math.max(0, Math.min(v.duration, base + delta));
}

function seek(delta, repeating = false) {
    const v = VideoWatcher.get();
    if (!v || v.error || v.readyState < HTMLMediaElement.HAVE_METADATA) return 0;

    const base = seekBase(v);
    const clamped = clampedSeekTime(v, base, delta);
    if (clamped === null || !canSeekTo(v, clamped, repeating)) return 0;
    const actualDelta = clamped - base;
    if (Math.abs(actualDelta) < 0.001) return 0;
    _lastExtensionSeekAt = monotonicNow();
    try { v.currentTime = clamped; } catch (e) { logError('seek', e); return 0; }

    _intendedTime = clamped;
    scheduleSeekFeedback(v, clamped);
    return actualDelta;
}

// A fullscreen decoder can still be presenting the old frame after the
// currentTime write. Wait for the destination before waking YouTube's
// controls. The keyboard animation follows the keypress independently.
let pendingFeedback = null;

function cancelSeekFeedback() {
    const pending = pendingFeedback;
    if (!pending) return;
    pendingFeedback = null;
    clearTimeout(pending.timer);
    if (pending.frame !== null) pending.video.cancelVideoFrameCallback(pending.frame);
}

function scheduleSeekFeedback(video, target) {
    const player = getMoviePlayer();
    const fullscreen = document.fullscreenElement || player?.classList.contains('ytp-fullscreen');
    // A rapid series of seeks shares one deadline so that even a paused or
    // buffering player with no frame callbacks still shows the native time.
    const deadline = pendingFeedback?.deadline ?? monotonicNow() + cfg.timing.feedbackDeadline;
    cancelSeekFeedback();
    if (!fullscreen || typeof video.requestVideoFrameCallback !== 'function') {
        nudgeProgressBar();
        return;
    }
    const pending = { video, deadline, frame: null };
    pendingFeedback = pending;
    const finish = () => {
        if (pendingFeedback !== pending) return;
        cancelSeekFeedback();
        if (video.isConnected && isWatchPage() && !document.hidden) nudgeProgressBar();
    };
    const onFrame = (_now, frame) => {
        if (pendingFeedback !== pending) return;
        if (Math.abs(frame.mediaTime - target) < 0.25) finish();
        else pending.frame = video.requestVideoFrameCallback(onFrame);
    };
    pending.timer = setTimeout(finish, Math.max(0, deadline - monotonicNow()));
    pending.frame = video.requestVideoFrameCallback(onFrame);
}

let _lastPBUpdate = 0;
let progressOffset = 0;

function nudgeProgressBar() {
    const now = Date.now();
    const player = getMoviePlayer();
    if (!player) return;
    if (now - _lastPBUpdate < state.settings.progressBarUpdateDelay && !player.classList.contains('ytp-autohide')) return;
    _lastPBUpdate = now;
    // YouTube ignores repeated identical coordinates for autohide. Alternate
    // near the center so the time stays visible without hovering the timeline.
    const rect = player.getBoundingClientRect();
    player.dispatchEvent(new MouseEvent('mousemove', {
        bubbles: true, cancelable: true,
        clientX: rect.left + rect.width / 2 + progressOffset,
        clientY: rect.top + rect.height / 2,
    }));
    progressOffset = progressOffset === 0 ? 6 : 0;
}

// ─── SkipIndicator ────────────────────────────────────────────────────────────

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvgElement(tagName, attributes = {}) {
    const element = document.createElementNS(SVG_NS, tagName);
    Object.entries(attributes).forEach(([name, value]) => element.setAttribute(name, String(value)));
    return element;
}

function createSkipIndicatorElement() {
    const element = document.createElement('div');
    element.id = cfg.indicatorId;
    element.setAttribute('aria-hidden', 'true');

    const arrows = createSvgElement('svg', {
        id: 'yt-ffrw-skip-indicator-arrows',
        viewBox: '0 0 32 24',
    });
    ['6,0 12,6 6,12', '14,0 20,6 14,12', '22,0 28,6 22,12'].forEach(points => {
        arrows.appendChild(createSvgElement('polyline', {
            class: 'yt-ffrw-arrow-chevron',
            points,
        }));
    });

    const text = document.createElement('span');
    text.id = 'yt-ffrw-skip-indicator-text';
    element.append(arrows, text);
    return element;
}

const SkipIndicator = {
    _el: null,
    _lastTap: -Infinity,

    get el() {
        if (this._el?.isConnected) return this._el;
        const mp = getMoviePlayer();
        if (!mp) return null;
        const el = createSkipIndicatorElement();
        mp.appendChild(el);
        this._el = el;
        return el;
    },

    show(seconds, direction, holding) {
        const el = this.el;
        if (!el) return;
        const forward = direction === 'forward';
        const animation = forward ? 'anim-forward' : 'anim-backward';
        const sameDirection = el.classList.contains(animation);
        if (holding && sameDirection && el.classList.contains('holding')) return;
        const now = monotonicNow();
        const sweeping = el.classList.contains('rapid-tap') && el.classList.contains('visible');
        const rapid = !holding && sameDirection && (sweeping || now - this._lastTap < cfg.timing.rapidTapWindow);
        this._lastTap = holding ? -Infinity : now;
        clearTimeout(state.indicatorTimeout);
        state.indicatorTimeout = null;
        // A burst has one continuous sweep. Further taps extend the
        // visibility window without resetting the arrows mid-frame.
        if (rapid && sweeping) return;
        if (!rapid && !holding && sameDirection && !el.classList.contains('holding')) {
            el.classList.remove(animation, 'rapid-tap');
            void window.getComputedStyle(el.querySelector('.yt-ffrw-arrow-chevron')).animationName;
        }
        el.querySelector('#yt-ffrw-skip-indicator-text').textContent = `${seconds}s`;
        el.classList.toggle('position-right', forward);
        el.classList.toggle('position-left', !forward);
        el.classList.toggle('anim-forward', forward);
        el.classList.toggle('anim-backward', !forward);
        el.classList.toggle('rapid-tap', rapid);
        el.classList.toggle('holding', holding);
        el.classList.add('visible');
    },

    scheduleHide() {
        clearTimeout(state.indicatorTimeout);
        state.indicatorTimeout = setTimeout(() => this._el?.classList.remove('visible', 'holding'), cfg.timing.indicatorHideDelay);
    },

    remove() {
        clearTimeout(state.indicatorTimeout);
        state.indicatorTimeout = null;
        this._lastTap = -Infinity;
        this._el?.remove();
        this._el = null;
    },
};

// ─── PlayerUI ─────────────────────────────────────────────────────────────────

const BUTTON_SVG = {
    fwd: {
        textClass: 'f-icon-text',
        seekClass: 'f-seek',
        anchor: 'end',
        path: 'M21.43,7.61V0L0,10.72,21.43,21.43v-7.6H74.19V51.56H66.55V58H80.87V7.61Z',
        seekPoints: ['59,26.5 47,39 59,51.5','44,26.5 32,39 44,51.5','29,26.5 17,39 29,51.5'],
        textX: seconds => seconds < 10 ? '58%' : '68%',
    },
    rwd: {
        textClass: 'b-icon-text',
        seekClass: 'b-seek',
        anchor: 'start',
        path: 'M60.88.72,59.44,0V7.61H0V58H14.32V51.56H6.68V13.83H59.44v7.6L80.87,10.72Z',
        seekPoints: ['22,26.5 34,39 22,51.5','37,26.5 49,39 37,51.5','52,26.5 64,39 52,51.5'],
        textX: seconds => seconds < 10 ? '38%' : '28%',
    },
};

function appendSeekChevrons(group, points) {
    points.forEach(pointList => {
        group.appendChild(createSvgElement('polyline', {
            fill: 'none',
            stroke: 'white',
            'stroke-width': 5,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            points: pointList,
        }));
    });
}

function runButtonSeek(delta, repeating = false) {
    if (injectionDisabled()) return 0;
    const actualDelta = seek(delta, repeating);
    if (!actualDelta) return 0;
    Stats.track(actualDelta, 'button');
    return actualDelta;
}

// A YouTube navigation can swap the movie before its navigation events
// arrive. A press belongs only to the page and video it started on.
function captureSeekSource() {
    const url = document.URL;
    const ref = VideoWatcher._ref;
    return () => sameWatchVideo(url) && !document.hidden && VideoWatcher._ref === ref
        && (!ref || isUsableCachedVideo(ref.deref()));
}

function preservePageKeyboardFocus(event) {
    if (event.button === 0) event.preventDefault();
}

const PlayerUI = {
    _buttons: [],
    _btnListeners:  [],

    _buildExtraSVG(seconds, type) {
        const svg = createSvgElement('svg', {
            height: 36, width: 36, viewBox: '0 0 36 36',
            'aria-hidden': 'true', focusable: 'false',
        });
        svg.style.cssText = 'margin:auto;padding:0;';
        // Mirror the symbol alone so the number stays upright in both directions.
        const arrow = createSvgElement('path', {
            d: 'M5 23 H23 V20 L31 24.25 L23 28.5 V25.5 H5 Z',
            fill: 'white',
        });
        if (type === 'rwd') arrow.setAttribute('transform', 'translate(36 0) scale(-1 1)');
        const text = createSvgElement('text', {
            class: 'extra-label', x: 18, y: 18.8,
            'text-anchor': 'middle', fill: 'white',
        });
        text.style.cssText = "font: bold 14px 'Roboto','Arial',sans-serif;user-select:none;";
        text.textContent = String(seconds);
        const hold = createSvgElement('g', {
            class: 'extra-seek hidden', transform: 'translate(30 24.5) scale(-0.31)',
        });
        appendSeekChevrons(hold, BUTTON_SVG[type].seekPoints);
        svg.append(arrow, text, hold);
        return svg;
    },

    _buildSVG(seconds, type) {
        const art = BUTTON_SVG[type];
        const svg = createSvgElement('svg', {
            height: 36,
            width: 36,
            viewBox: '0 0 80.87 58.01',
            'aria-hidden': 'true',
            focusable: 'false',
        });
        svg.style.cssText = 'margin:auto;padding:0;transform:rotate(180deg);';
        const text = createSvgElement('text', {
            class: art.textClass,
            x: art.textX(seconds),
            y: '45%',
            'text-anchor': art.anchor,
            'dominant-baseline': 'middle',
            fill: 'white',
        });
        text.style.cssText = "font-size:28pt;font-weight:bold;font-family:'Roboto','Arial',sans-serif;user-select:none;transform:rotate(180deg);transform-origin:center;";
        text.textContent = String(seconds);

        const seekGroup = createSvgElement('g', {
            class: `${art.seekClass} hidden`,
        });
        appendSeekChevrons(seekGroup, art.seekPoints);
        svg.append(text, seekGroup, createSvgElement('path', { fill: '#fff', d: art.path }));
        return svg;
    },

    _addBtnListener(btn, type, fn) { btn.addEventListener(type, fn); this._btnListeners.push({ btn, type, fn }); },

    _removeBtnListeners() {
        for (const { btn, type, fn } of this._btnListeners) {
            try { btn.removeEventListener(type, fn); } catch { /* Detached nodes are already harmless. */ }
        }
        this._btnListeners = [];
    },

    _makeBtn(className, delta, extra = false) {
        const seconds = Math.abs(delta);
        const type = delta > 0 ? 'fwd' : 'rwd';
        const direction = type === 'fwd' ? 'Forward' : 'Rewind';
        const btn = document.createElement('div');
        btn.classList.add('ytp-button', 'ytp-autohide-fade-transition', className);
        btn.style.cssText = 'display:flex;width:auto;padding:0 7px;';
        // The smaller artwork already has a 5px inset. Keep the outside
        // padding for the pill and take the extra space out of the inner gap.
        if (extra) {
            if (delta < 0) btn.style.paddingRight = '0';
            else btn.style.paddingLeft = '0';
        }
        btn.setAttribute('role', 'button');
        btn.tabIndex = 0;
        btn.setAttribute('aria-label', `${extra ? 'Extra ' : ''}${direction} ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`);
        // Before v5 these controls were not focusable, so mouse clicks never
        // moved keyboard focus into YouTube's player. Preserve that behavior
        // for pointer users without removing keyboard accessibility.
        this._addBtnListener(btn, 'mousedown', preservePageKeyboardFocus);
        btn.appendChild(extra ? this._buildExtraSVG(seconds, type) : this._buildSVG(seconds, type));
        const art = BUTTON_SVG[type];
        this._wireButton(btn, delta, extra ? '.extra-seek' : '.' + art.seekClass, extra ? '.extra-label' : '.' + art.textClass);
        return btn;
    },

    _attachHoldSeek(btn, delta, iconSel, textSel) {
        this._addBtnListener(btn, 'pointerdown', event => {
            if (event.button !== 0 || !event.isPrimary) return;
            this.stopHold();
            state.suppressClick = null;
            const press = { btn, iconSel, textSel, pointerId: event.pointerId };
            const sameSource = captureSeekSource();
            state.activePress = press;
            const repeat = () => {
                if (!btn.isConnected || !sameSource()) {
                    this.stopHold();
                    return;
                }
                if (runButtonSeek(delta, true)) state.suppressClick = btn;
            };
            press.timer = setTimeout(() => {
                btn.querySelector(iconSel)?.classList.remove('hidden');
                btn.querySelector(textSel)?.classList.add('hidden');
                press.interval = setInterval(repeat, state.settings.seekInterval);
                repeat();
            }, cfg.timing.holdThreshold);

            // Only the active pointer needs release listeners, including when
            // it leaves the button or YouTube consumes the bubbling event.
            press.release = e => {
                if (e.pointerId !== press.pointerId) return;
                this.stopHold(e.type === 'pointercancel' || !sameSource());
            };
            press.cancel = () => this.stopHold(true);
            window.addEventListener('pointerup', press.release, true);
            window.addEventListener('pointercancel', press.release, true);
            window.addEventListener('blur', press.cancel);
            document.addEventListener('contextmenu', press.cancel);
            document.addEventListener('visibilitychange', press.cancel);
        });
    },

    stopHold(cancelled = true) {
        const press = state.activePress;
        if (!press) return;
        // If navigation or a media reset cancels a press, its later native
        // click must not seek the replacement video.
        if (cancelled) state.suppressClick = press.btn;
        state.activePress = null;
        clearTimeout(press.timer);
        clearInterval(press.interval);
        press.btn.querySelector(press.iconSel)?.classList.add('hidden');
        press.btn.querySelector(press.textSel)?.classList.remove('hidden');
        window.removeEventListener('pointerup', press.release, true);
        window.removeEventListener('pointercancel', press.release, true);
        window.removeEventListener('blur', press.cancel);
        document.removeEventListener('contextmenu', press.cancel);
        document.removeEventListener('visibilitychange', press.cancel);
    },

    _isPlaced(pos) {
        const expected = state.settings.extraButtonsEnabled ? 4 : 2;
        if (this._buttons.length !== expected) return false;
        const player = getMoviePlayer();
        if (!player) return false;
        const found = player.querySelectorAll(EXTENSION_BUTTON_QUERY);
        if (found.length !== expected || this._buttons.some((btn, i) => btn !== found[i])) return false;
        const parent = this._buttons[0].parentElement;
        if (!parent || !this._buttons.every(btn => btn.parentElement === parent)) return false;
        if (pos === 'right') return parent === getRightControls();
        return parent.hasAttribute(OWNED_CONTAINER_ATTRIBUTE) && parent.parentElement === getLeftControls();
    },

    inject() {
        try { return this._inject(); }
        catch (e) { logError('inject buttons', e); this.remove(); return false; }
    },

    _inject() {
        const { buttonPosition: pos } = state.settings;
        if (!VideoWatcher.get()) {
            if (this._buttons.length) this.remove();
            return false;
        }
        if (!this._isPlaced(pos)) {
            const bar = pos === 'right' ? getRightControls() : getLeftControls();
            if (!bar) return false;
            this.remove();
            this._buttons = this._makeSkipButtons();
            if (pos === 'right') bar.prepend(...this._buttons);
            else this._placeLeftButtons(bar, this._buttons);
        }
        observeVideoSrc();
        return true;
    },

    _makeSkipButtons() {
        const s = state.settings;
        const buttons = [
            this._makeBtn(cfg.cls.rwdBtn, -s.backwardSkipTime),
            this._makeBtn(cfg.cls.fwdBtn, s.forwardSkipTime),
        ];
        if (s.extraButtonsEnabled) {
            buttons.unshift(this._makeBtn(cfg.cls.extraRwdBtn, -s.extraBackwardSkipTime, true));
            buttons.push(this._makeBtn(cfg.cls.extraFwdBtn, s.extraForwardSkipTime, true));
        }
        buttons.forEach(btn => { btn.style.margin = '0'; });
        return buttons;
    },

    _wireButton(btn, delta, iconSel, textSel) {
        this._addBtnListener(btn, 'click', event => {
            // A hold already sought on the timer. A new pointerdown clears
            // suppression, and assistive-technology clicks have detail zero.
            if (state.suppressClick === btn && event.detail !== 0) {
                state.suppressClick = null;
                return;
            }
            runButtonSeek(delta);
        });
        this._addBtnListener(btn, 'keydown', event => {
            if (!['Enter', ' '].includes(event.key) || event.repeat) return;
            event.preventDefault();
            event.stopPropagation();
            runButtonSeek(delta);
        });
        this._attachHoldSeek(btn, delta, iconSel, textSel);
    },

    _placeLeftButtons(left, buttons) {
        const container = document.createElement('div');
        container.classList.add(cfg.cls.container, 'ytp-autohide-fade-transition');
        container.setAttribute(OWNED_CONTAINER_ATTRIBUTE, '');
        container.style.cssText = 'display:flex;padding:0;margin:auto 7px auto -1px;';
        // Use the same YouTube sizing on the outer pair. Only the outside
        // corners are rounded, including in fullscreen and compact layouts.
        for (let i = 0; i < buttons.length / 2; i++) {
            const rwdBtn = buttons[i];
            const fwdBtn = buttons[buttons.length - i - 1];
            fwdBtn.classList.add('ytp-next-button', 'ytp-playlist-ui');
            rwdBtn.classList.add('ytp-prev-button');
            fwdBtn.style.borderTopLeftRadius = fwdBtn.style.borderBottomLeftRadius = '0';
            rwdBtn.style.borderTopRightRadius = rwdBtn.style.borderBottomRightRadius = '0';
            if (i > 0) fwdBtn.style.borderRadius = rwdBtn.style.borderRadius = '0';
        }
        container.append(...buttons);
        const time = left.querySelector(cfg.sel.timeDisplay);
        left.insertBefore(container, time ? time.nextSibling : null);
    },

    remove() {
        this.stopHold();
        state.suppressClick = null;
        this._buttons = [];
        this._removeBtnListeners();
        document.querySelectorAll(`.${cfg.cls.container}`).forEach(container => {
            if (isOwnedButtonContainer(container)) container.remove();
        });
        document.querySelectorAll(EXTENSION_BUTTON_QUERY).forEach(el => el.remove());
    },
};

function isOwnedButtonContainer(container) {
    return container.hasAttribute(OWNED_CONTAINER_ATTRIBUTE)
        || Boolean(container.querySelector(EXTENSION_BUTTON_QUERY));
}

// ─── Retry injection ──────────────────────────────────────────────────────────

function clearRetryTimer() {
    if (state.retryTimer === null) return;
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
}

function injectionDisabled() {
    return !state.settings.extensionEnabled || !state.settings.buttonSkipEnabled || !isWatchPage();
}

function resetRetryState() {
    state.retryAttempts = 0;
}

function scheduleRetry() {
    const myGen = state.waitGeneration;
    state.retryTimer = setTimeout(() => {
        state.retryTimer = null;
        if (state.waitGeneration !== myGen) return;
        tryInject(state.retryAttempts);
    }, cfg.retry.delayMs);
}

function tryInject(attempt = 0) {
    clearRetryTimer();
    if (injectionDisabled()) { PlayerUI.remove(); resetRetryState(); return false; }
    if (PlayerUI.inject()) { resetRetryState(); return true; }
    state.retryAttempts = attempt + 1;
    if (state.retryAttempts >= cfg.retry.maxAttempts) { resetRetryState(); return false; }
    scheduleRetry();
    return false;
}

// ─── Media Keys ───────────────────────────────────────────────────────────────

const MEDIA_KEYS = new Set(['MediaPlayPause','MediaPlay','MediaPause','MediaStop','MediaTrackNext','MediaTrackPrevious','MediaFastForward','MediaRewind']);

// ─── KeyHandler ───────────────────────────────────────────────────────────────

function normalizeHotkey(key) {
    return typeof key === 'string' && key.length === 1 ? key.toLowerCase() : key;
}

function keyboardIntentFor(key) {
    const normalizedKey = normalizeHotkey(key);
    const s = state.settings;
    if (normalizedKey === s.keyboardForwardKey) {
        return { key: normalizedKey, direction: 'forward', amount: s.keyboardForward, delta: s.keyboardForward };
    }
    if (normalizedKey === s.keyboardBackwardKey) {
        return { key: normalizedKey, direction: 'backward', amount: s.keyboardBackward, delta: -s.keyboardBackward };
    }
    return null;
}

function isInteractiveEventTarget(e) {
    // This is the focus guard used by the final pre-v5 release. Player buttons,
    // links, and sliders must not disable configured shortcuts; only genuine
    // editing contexts retain their native keyboard input.
    return e.isComposing || isEditable(document.activeElement) || isEditable(e.target)
        || isEditable(e.composedPath?.()[0])
        || Boolean(e.target?.closest?.('[contenteditable="true"]'));
}

function consumeKeyboardEvent(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
}

function handleKey(e) {
    if (!state.settings.extensionEnabled || !state.settings.keyboardShortcutsEnabled) return;
    const intent = keyboardIntentFor(e.key);
    if (!intent || !isWatchPage()) return;
    if (isInteractiveEventTarget(e)) { stopKeySeek(); return; }
    if (!MEDIA_KEYS.has(e.key) && (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey)) return;
    consumeKeyboardEvent(e);
    // Only our own timer repeats. An OS repeat arriving after a blur, scrub,
    // direction change or settings update must not restart a cancelled hold.
    if (!e.repeat) runKeyIntent(e, intent);
}

function onKeyDown(e) {
    if (!MEDIA_KEYS.has(e.key)) handleKey(e);
}

function onKeyUp(e) {
    if (MEDIA_KEYS.has(e.key)) { handleKey(e); return; }
    // Releasing "1" while Shift is down reports "!" but still has code Digit1.
    if (state.activeSeekCode && e.code === state.activeSeekCode) stopKeySeek();
    else stopIfActiveKey(e.key);
}

function onKeyVisibility() {
    if (document.hidden) {
        Stats.flushNow();
        stopKeySeek();
        cancelSeekFeedback();
        SkipIndicator.remove();
    }
}

function stopKeySeek() {
    if (!state.activeSeekKey) return;
    clearTimeout(state.holdTimeout); clearInterval(state.seekInterval);
    state.holdTimeout = state.seekInterval = state.activeSeekKey = null;
    state.activeSeekCode = null;
    SkipIndicator.scheduleHide();
}

function stopIfActiveKey(key) {
    if (normalizeHotkey(key) === state.activeSeekKey) stopKeySeek();
}

function runKeyIntent(e, intent) {
    if (MEDIA_KEYS.has(e.key)) {
        runMediaKeyIntent(intent);
        return;
    }
    startKeySeek(e.key, intent, e.code);
}

function runMediaKeyIntent(intent) {
    stopKeySeek();
    runKeyboardSeek(intent);
    SkipIndicator.scheduleHide();
}

function runKeyboardSeek(intent, repeating = false) {
    const actualDelta = seek(intent.delta, repeating);
    if (actualDelta) {
        Stats.track(actualDelta, 'keyboard');
    } else {
        // A press against the start or end still gets visual feedback, but
        // must not inflate the statistics or announce a blocked network seek.
        const video = VideoWatcher._ref?.deref();
        if (!video || clampedSeekTime(video, video.currentTime, intent.delta) !== video.currentTime) return;
    }
    SkipIndicator.show(intent.amount, intent.direction, repeating);
}

function startKeySeek(key, intent, code = null) {
    const normalizedKey = normalizeHotkey(key);
    if (state.activeSeekKey === normalizedKey) return;
    stopKeySeek();
    state.activeSeekKey = normalizedKey;
    state.activeSeekCode = code;
    runKeyboardSeek(intent);
    const sameSource = captureSeekSource();
    state.holdTimeout = setTimeout(() => {
        if (state.activeSeekKey !== normalizedKey) return;
        const repeatSeek = () => {
            if (!sameSource() || isEditable(document.activeElement)) {
                stopKeySeek();
                return;
            }
            runKeyboardSeek(intent, true);
        };
        state.seekInterval = setInterval(repeatSeek, state.settings.seekInterval ?? 150);
        repeatSeek();
    }, cfg.timing.holdThreshold);
}

const KeyHandler = {
    attach() {
        if (state.keysAttached) return;
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('keyup',   onKeyUp,   true);
        window.addEventListener('blur', stopKeySeek);
        state.keysAttached = true;
    },
    detach() {
        if (!state.keysAttached) return;
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('keyup',   onKeyUp,   true);
        window.removeEventListener('blur', stopKeySeek);
        stopKeySeek(); state.keysAttached = false;
    },
};

// ─── Player MutationObserver ──────────────────────────────────────────────────

const debouncedTryInject = debounce(() => { if (state.settings.extensionEnabled) tryInject(0); }, cfg.debounce.mutation);

// YouTube updates captions, timestamps and the progress bar constantly. Check
// each changed subtree once and ignore our own insertions.
const OBSERVED_CONTROL_QUERY = [
    cfg.sel.chromeControls,
    ...cfg.sel.rightControlsFallbacks,
    ...cfg.sel.leftControlsFallbacks,
    EXTENSION_BUTTON_QUERY,
].join(',');

function touchesControls(node) {
    return node.nodeType === 1 && (node.matches(OBSERVED_CONTROL_QUERY) || node.querySelector(OBSERVED_CONTROL_QUERY));
}

function mutationNeedsReinject(mutation) {
    for (const node of mutation.removedNodes) {
        if (touchesControls(node)) return true;
    }
    for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1 || node.hasAttribute(OWNED_CONTAINER_ATTRIBUTE) || PlayerUI._buttons.includes(node)) continue;
        if (touchesControls(node)) return true;
    }
    return false;
}

function playerMutationCb(mutations) {
    if (state.observedPlayer && !state.observedPlayer.isConnected) {
        // A replacement root is outside the old subtree. Rebind observation
        // as well as reinjecting the buttons.
        syncButtonRuntime();
        return;
    }
    if (mutations.some(mutationNeedsReinject)) debouncedTryInject();
}

function onVideoMetadata(event) {
    // Recover after a slow start, including when both retry windows expired.
    if (state.navigationInitTimeout !== null || injectionDisabled()) return;
    const video = event.target;
    if (!video.matches?.(cfg.sel.video) || isInPreviewPlayer(video)) return;
    if (video === observedVideo && state.observedPlayer?.isConnected) return;
    syncButtonRuntime();
}

function observePlayer(attempt = 0) {
    clearTimeout(state.observerInitTimeout);
    state.observerInitTimeout = null;
    state.playerObserver?.disconnect(); state.playerObserver = null;
    if (!state.settings.extensionEnabled || !state.settings.buttonSkipEnabled || !isWatchPage()) return;
    const mp = getMoviePlayer();
    state.observedPlayer = mp;
    if (!mp) {
        state.observerAttempts = attempt + 1;
        if (state.observerAttempts >= cfg.observerRetry.maxAttempts) return;
        state.observerInitTimeout = setTimeout(() => observePlayer(state.observerAttempts), cfg.observerRetry.delayMs);
        return;
    }
    state.observerAttempts = 0;
    state.playerObserver = new MutationObserver(playerMutationCb);
    state.playerObserver.observe(mp, { childList: true, subtree: true });
    if (mp.parentElement) state.playerObserver.observe(mp.parentElement, { childList: true });
}

// ─── Navigation ───────────────────────────────────────────────────────────────

function onNavigation() {
    const url = document.URL;
    const sameVideo = sameWatchVideo(state.lastUrl);
    state.lastUrl = url;
    if (sameVideo && (!isWatchPage() || !state.settings.buttonSkipEnabled
        || PlayerUI._isPlaced(state.settings.buttonPosition))) return;
    handleNavigation();
}

const debouncedNav = debounce(onNavigation, cfg.debounce.navigation);

function resetNavigationState() {
    stopKeySeek();
    PlayerUI.stopHold(true);
    SkipIndicator.remove();
    stopButtonObservation();
    state.cachedMoviePlayer = null;
    clearTimeout(state.navigationInitTimeout);
    state.navigationInitTimeout = null;
    VideoWatcher.release();
    _intendedTime = null;
    _lastPBUpdate = 0;
}

function syncKeyboardAttachment() {
    // Keep the listener attached while shortcuts are enabled, as v4.4.4 did.
    // handleKey already restricts consumption to watch pages. Avoiding
    // navigation-time detach/reattach gaps also prevents a toggle from being
    // required to recover the shortcut listener.
    if (state.settings.extensionEnabled && state.settings.keyboardShortcutsEnabled) KeyHandler.attach();
    else KeyHandler.detach();
}

function scheduledNavigationIsStale() {
    return [state.settings.extensionEnabled, document.URL === state.lastUrl, isWatchPage()].includes(false);
}

function stopButtonObservation() {
    state.waitGeneration++;
    clearRetryTimer();
    resetRetryState();
    debouncedTryInject.cancel();
    teardownVideoSrcObserver();
    state.playerObserver?.disconnect();
    state.playerObserver = null;
    state.observedPlayer = null;
    clearTimeout(state.observerInitTimeout);
    state.observerInitTimeout = null;
    state.observerAttempts = 0;
}

function syncButtonRuntime() {
    if (!state.settings.buttonSkipEnabled) {
        stopButtonObservation();
        PlayerUI.remove();
        return;
    }
    observePlayer();
    tryInject(0);
}

function finishNavigationInit() {
    state.navigationInitTimeout = null;
    if (scheduledNavigationIsStale()) { PlayerUI.remove(); return; }
    VideoWatcher.get();
    syncButtonRuntime();
}

function handleNavigation() {
    resetNavigationState();

    if (!state.settings.extensionEnabled) { cleanup(); return; }
    syncKeyboardAttachment();
    if (!isWatchPage()) { PlayerUI.remove(); return; }

    const delay = state.settings.navigationInitDelay ?? 250;
    state.navigationInitTimeout = setTimeout(finishNavigationInit, delay);
}

// ─── Cleanup ──────────────────────────────────────────────────────────────────

function cleanup() {
    state.settingsReadGeneration++;
    clearTimeout(state.settingsRetryTimer);
    state.settingsRetryTimer = null;
    resetNavigationState();
    PlayerUI.remove();
    KeyHandler.detach();
    document.removeEventListener('visibilitychange', onKeyVisibility);
    document.removeEventListener('loadedmetadata', onVideoMetadata, true);
    document.removeEventListener('fullscreenchange',    debouncedFullscreen);
    window.removeEventListener('resize',               debouncedResize);
    window.removeEventListener('yt-navigate-finish',   debouncedNav);
    window.removeEventListener('yt-page-data-updated', debouncedNav);
    window.removeEventListener('popstate',             debouncedNav);
    debouncedNav.cancel(); debouncedFullscreen.cancel(); debouncedResize.cancel();
    state.navObserver?.disconnect();
    state.navObserver = null;
    state.lastUrl = '';
    Stats.flushNow();
}

// ─── Fullscreen / resize ──────────────────────────────────────────────────────

const debouncedFullscreen = debounce(() => { if (state.settings.extensionEnabled && isWatchPage() && state.settings.buttonSkipEnabled) tryInject(0); }, cfg.debounce.fullscreen);
const debouncedResize     = debounce(() => { if (state.settings.extensionEnabled && isWatchPage() && state.settings.buttonSkipEnabled) tryInject(0); }, cfg.debounce.resize);

// ─── Initialize ───────────────────────────────────────────────────────────────

function attachLifecycleListeners() {
    document.addEventListener('visibilitychange', onKeyVisibility);
    document.addEventListener('loadedmetadata', onVideoMetadata, true);
    document.addEventListener('fullscreenchange',    debouncedFullscreen);
    window.addEventListener('resize',               debouncedResize);
    window.addEventListener('yt-navigate-finish',   debouncedNav);
    window.addEventListener('yt-page-data-updated', debouncedNav);
    window.addEventListener('popstate',             debouncedNav);
}

function observeTitleNavigation() {
    state.navObserver = new MutationObserver(debouncedNav);
    state.navObserver.observe(document.querySelector('title') ?? document.head, { childList: true, characterData: true, subtree: true });
}

function init() {
    cleanup();
    return refreshSettings();
}

async function refreshSettings(attempt = 0) {
    clearTimeout(state.settingsRetryTimer);
    state.settingsRetryTimer = null;
    const readGeneration = ++state.settingsReadGeneration;
    try {
        const settings = await reloadSettingsFromStorage();
        if (readGeneration === state.settingsReadGeneration) applyStorageSettings(settings);
    } catch (e) {
        if (readGeneration !== state.settingsReadGeneration) return;
        // Keep a working configuration during a transient storage failure.
        // On startup, do not enable defaults before the user's settings arrive.
        if (attempt < 2 && chrome.runtime?.id) {
            state.settingsRetryTimer = setTimeout(() => refreshSettings(attempt + 1), 500 * (attempt + 1));
        } else {
            logError('load settings', e);
        }
    }
}

// ─── Message listener ─────────────────────────────────────────────────────────

function forceInjectButtons(respond) {
    if (!state.settings.extensionEnabled) { respond({ status: 'disabled' }); return true; }
    if (!isWatchPage()) { respond({ status: 'not_on_watch_page' }); return true; }
    if (!state.settings.buttonSkipEnabled) { respond({ status: 'button_disabled' }); return true; }
    PlayerUI.remove();
    const injected = tryInject(0);
    respond({ status: injected ? 'ok' : 'player_not_ready' });
    return true;
}

function buttonSettingsChanged(old, current) {
    const watchedKeys = ['buttonSkipEnabled', 'buttonPosition', 'forwardSkipTime', 'backwardSkipTime',
        'extraButtonsEnabled', 'extraForwardSkipTime', 'extraBackwardSkipTime'];
    return watchedKeys.some(key => old[key] !== current[key]);
}

function applyLiveSettings(old) {
    const keyboardChanged = ['keyboardShortcutsEnabled', 'keyboardForwardKey', 'keyboardBackwardKey',
        'keyboardForward', 'keyboardBackward', 'seekInterval']
        .some(key => old[key] !== state.settings[key]);
    if (keyboardChanged) {
        cancelSeekFeedback();
        stopKeySeek();
        SkipIndicator.remove();
    }
    if (old.seekInterval !== state.settings.seekInterval) PlayerUI.stopHold();
    syncKeyboardAttachment();
    if (!isWatchPage()) { PlayerUI.remove(); return; }
    if (buttonSettingsChanged(old, state.settings)) { PlayerUI.remove(); syncButtonRuntime(); }
}

function flushPendingStats(respond) {
    Stats.flushNow().then(
        ok => respond({ ok, error: ok ? undefined : 'Could not flush pending statistics' }),
        error => respond({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
}

function onRuntimeMessage(msg, _sender, respond) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.action === 'injectButtons') return forceInjectButtons(respond);
    return msg.action === 'flushPendingStats' ? flushPendingStats(respond) : false;
}

chrome.runtime.onMessage.addListener(onRuntimeMessage);

// ─── Storage change listener ──────────────────────────────────────────────────

const LIVE_KEYS = new Set(CONTENT_SETTING_KEYS);

function hasLiveSettingChange(changes) {
    return Object.keys(changes).some(k => LIVE_KEYS.has(k));
}

async function reloadSettingsFromStorage() {
    const synced = await chrome.storage.sync.get(CONTENT_SETTING_KEYS);
    return normalizeContentSettings(synced);
}

function applyStorageSettings(newSettings) {
    const old = state.settings;
    state.settings = newSettings;
    if (!newSettings.extensionEnabled) {
        if (old.extensionEnabled) cleanup();
        return;
    }
    // A sync change can supersede the initial async read. Whichever read wins
    // must install lifecycle listeners before handling incremental updates.
    if (!state.navObserver) {
        if (document.readyState === 'loading') return;
        state.lastUrl = document.URL;
        attachLifecycleListeners();
        observeTitleNavigation();
        handleNavigation();
        return;
    }
    applyLiveSettings(old);
}

function onStorageChanged(changes, area) {
    if (area !== 'sync' || !hasLiveSettingChange(changes)) return;
    void refreshSettings();
}

chrome.storage.onChanged.addListener(onStorageChanged);

// ─── Bootstrap ────────────────────────────────────────────────────────────────

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

window.addEventListener('pagehide', event => {
    Stats.flushNow();
    cancelSeekFeedback();
    stopKeySeek();
    PlayerUI.stopHold(true);
    if (!event.persisted) cleanup();
});
window.addEventListener('pageshow', event => {
    if (event.persisted && !state.lastUrl) init();
});
window.addEventListener('beforeunload', () => Stats.flushNow());
