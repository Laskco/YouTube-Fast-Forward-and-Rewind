import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = process.cwd();

async function source(path) {
    return readFile(join(root, path), 'utf8');
}

function json(value) {
    return JSON.parse(JSON.stringify(value));
}

function eventTarget() {
    return {
        addListener() {},
        removeListener() {},
    };
}

function nextTask() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function storageArea(initial = {}, delay = 0) {
    const data = { ...initial };
    const wait = () => delay ? new Promise(resolve => setTimeout(resolve, delay)) : Promise.resolve();
    return {
        data,
        async get(keys) {
            await wait();
            const list = typeof keys === 'string' ? [keys] : keys;
            if (!list) return { ...data };
            return Object.fromEntries(list.filter(key => key in data).map(key => [key, data[key]]));
        },
        async set(values) {
            await wait();
            Object.assign(data, values);
        },
        async remove(keys) {
            await wait();
            for (const key of typeof keys === 'string' ? [keys] : keys) delete data[key];
        },
    };
}

async function backgroundContext({ sync = {}, local = {}, delay = 0 } = {}) {
    const syncArea = storageArea(sync, delay);
    const localArea = storageArea(local, delay);
    const context = vm.createContext({
        chrome: {
            runtime: { onInstalled: eventTarget(), onMessage: eventTarget() },
            storage: { sync: syncArea, local: localArea },
            tabs: {
                async create() {},
                async query() { return []; },
                async sendMessage() { return { ok: true }; },
            },
        },
        console: { error() {}, info() {} },
        self: { addEventListener() {} },
        setTimeout,
        clearTimeout,
    });
    vm.runInContext(await source('background/background.js'), context);
    return { context, syncArea, localArea };
}

function contentContext({ sync = {}, readyState = 'loading' } = {}) {
    const documentListeners = new Map();
    const document = {
        URL: 'https://www.youtube.com/watch?v=test',
        readyState,
        activeElement: null,
        hidden: false,
        addEventListener(type, listener) {
            const listeners = documentListeners.get(type) ?? [];
            listeners.push(listener);
            documentListeners.set(type, listeners);
        },
        removeEventListener(type, listener) {
            const listeners = documentListeners.get(type) ?? [];
            documentListeners.set(type, listeners.filter(candidate => candidate !== listener));
        },
        querySelector() { return null; },
        querySelectorAll() { return []; },
    };
    const window = { addEventListener() {}, removeEventListener() {} };
    return vm.createContext({
        chrome: {
            runtime: { id: 'test', onMessage: eventTarget(), sendMessage: async () => ({ ok: true }) },
            storage: { sync: storageArea(sync), onChanged: eventTarget() },
        },
        console: { error() {} },
        document,
        window,
        navigator: { userAgent: 'Test Browser' },
        performance,
        URL,
        WeakRef,
        MutationObserver: class { observe() {} disconnect() {} },
        HTMLMediaElement: { HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3 },
        MouseEvent: class {},
        queueMicrotask,
        requestAnimationFrame: callback => callback(),
        clearInterval,
        clearTimeout,
        setInterval,
        setTimeout,
        documentListeners,
    });
}

function popupContext() {
    const document = {
        readyState: 'loading',
        addEventListener() {},
        getElementById() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
    };
    return vm.createContext({
        console,
        document,
        window: { addEventListener() {}, removeEventListener() {} },
        navigator: {},
        URL,
        Event: class {},
        requestAnimationFrame: callback => callback(),
        clearInterval,
        clearTimeout,
        setInterval,
        setTimeout,
    });
}

test('background validation clamps corrupt settings', async () => {
    const { context } = await backgroundContext();
    context.raw = {
        extensionEnabled: 'yes',
        forwardSkipTime: 999,
        seekInterval: 0,
        buttonPosition: 'middle',
        theme: 'neon',
        keyboardForwardKey: ' ',
        keyboardBackwardKey: ' ',
    };
    const settings = json(vm.runInContext('validate(raw)', context));
    assert.equal(settings.extensionEnabled, true);
    assert.equal(settings.forwardSkipTime, 99);
    assert.equal(settings.seekInterval, 50);
    assert.equal(settings.buttonPosition, 'left');
    assert.equal(settings.theme, 'dark');
    assert.equal(settings.keyboardForwardKey, ' ');
    assert.equal(settings.keyboardBackwardKey, 'ArrowLeft');
});

test('stat updates are serialized across concurrent senders', async () => {
    const { context, localArea } = await backgroundContext({ delay: 2 });
    context.delta = { totalSecondsSkipped: 2.5, totalSkips: 1, buttonSkips: 1 };
    const writes = Array.from({ length: 20 }, () => vm.runInContext(
        'queueStatsWork(() => applyStatsDelta(delta))',
        context,
    ));
    await Promise.all(writes);
    assert.equal(localArea.data.stats_totalSecondsSkipped, 50);
    assert.equal(localArea.data.stats_totalSkips, 20);
    assert.equal(localArea.data.stats_buttonSkips, 20);
    assert.equal(localArea.data.stats_keyboardSkips, 0);
});

test('initialization separates synchronized settings from local statistics', async () => {
    const { context, syncArea, localArea } = await backgroundContext({
        sync: { forwardSkipTime: 25, stats_totalSkips: 7, controlsVisibleDuration: 2 },
        local: { forwardSkipTime: 9, stats_totalSkips: 12, _uiAdvancedOpen: true },
    });
    await vm.runInContext("initSettings('update')", context);
    assert.equal(syncArea.data.forwardSkipTime, 25);
    assert.equal(localArea.data.stats_totalSkips, 12);
    assert.equal(localArea.data._uiAdvancedOpen, true);
    assert.equal('stats_totalSkips' in syncArea.data, false);
    assert.equal('forwardSkipTime' in localArea.data, false);
    assert.equal('controlsVisibleDuration' in syncArea.data, false);
});

test('extension updates preserve valid custom progress delays', async () => {
    for (const progressBarUpdateDelay of [10, 100]) {
        const { context, syncArea } = await backgroundContext({ sync: { progressBarUpdateDelay } });
        await vm.runInContext("initSettings('update')", context);
        assert.equal(syncArea.data.progressBarUpdateDelay, progressBarUpdateDelay);
    }
});

test('statistics reset flushes pending tab batches first and aborts on a failed flush', async () => {
    const { context, localArea } = await backgroundContext({
        local: { stats_totalSecondsSkipped: 20, stats_totalSkips: 2, stats_buttonSkips: 2 },
    });
    context.pendingDelta = { totalSecondsSkipped: 5, totalSkips: 1, keyboardSkips: 1 };
    context.chrome.tabs.query = async () => [{ id: 7 }];
    context.chrome.tabs.sendMessage = async () => {
        await vm.runInContext('queueStatsWork(() => applyStatsDelta(pendingDelta))', context);
        return { ok: true };
    };
    const responsePromise = new Promise(resolve => { context.testRespond = resolve; });
    vm.runInContext('handleResetStats({}, {}, testRespond)', context);
    const response = await responsePromise;
    assert.equal(response.ok, true);
    assert.equal(localArea.data.stats_totalSecondsSkipped, 0);
    assert.equal(localArea.data.stats_totalSkips, 0);
    assert.equal(localArea.data.stats_buttonSkips, 0);
    assert.equal(localArea.data.stats_keyboardSkips, 0);

    const failed = await backgroundContext({ local: { stats_totalSkips: 9 } });
    failed.context.chrome.tabs.query = async () => [{ id: 8 }];
    failed.context.chrome.tabs.sendMessage = async () => ({ ok: false, error: 'flush failed' });
    const failedResponsePromise = new Promise(resolve => { failed.context.testRespond = resolve; });
    vm.runInContext('handleResetStats({}, {}, testRespond)', failed.context);
    const failedResponse = await failedResponsePromise;
    assert.equal(failedResponse.ok, false);
    assert.equal(failed.localArea.data.stats_totalSkips, 9);

    const rejected = await backgroundContext({ local: { stats_totalSkips: 6 } });
    rejected.context.chrome.tabs.query = async () => [{ id: 9 }];
    rejected.context.chrome.tabs.sendMessage = async () => { throw new Error('The message port closed'); };
    const rejectedResponsePromise = new Promise(resolve => { rejected.context.testRespond = resolve; });
    vm.runInContext('handleResetStats({}, {}, testRespond)', rejected.context);
    assert.equal((await rejectedResponsePromise).ok, false);
    assert.equal(rejected.localArea.data.stats_totalSkips, 6);

    const noReceiver = await backgroundContext({ local: { stats_totalSkips: 4 } });
    noReceiver.context.chrome.tabs.query = async () => [{ id: 10 }];
    noReceiver.context.chrome.tabs.sendMessage = async () => {
        throw new Error('Could not establish connection. Receiving end does not exist.');
    };
    const noReceiverResponsePromise = new Promise(resolve => { noReceiver.context.testRespond = resolve; });
    vm.runInContext('handleResetStats({}, {}, testRespond)', noReceiver.context);
    assert.equal((await noReceiverResponsePromise).ok, true);
    assert.equal(noReceiver.localArea.data.stats_totalSkips, 0);
});

test('update migration and a simultaneous stats write preserve both batches', async () => {
    const { context, localArea } = await backgroundContext({ local: { stats_totalSkips: 13 }, delay: 2 });
    await vm.runInContext(`Promise.all([
        onInstalled({ reason: 'update' }),
        queueStatsWork(() => applyStatsDelta({ totalSkips: 3, keyboardSkips: 3 })),
    ])`, context);
    assert.equal(localArea.data.stats_totalSkips, 16);
    assert.equal(localArea.data.stats_keyboardSkips, 3);
});

test('a clean update does not rewrite synchronized preferences or local statistics', async () => {
    const { context, syncArea, localArea } = await backgroundContext({ local: { stats_totalSkips: 81 } });
    await vm.runInContext("onInstalled({ reason: 'install' })", context);
    const writes = [];
    for (const area of [syncArea, localArea]) {
        area.set = area.remove = async data => writes.push(json(data));
    }
    await vm.runInContext("onInstalled({ reason: 'update' })", context);
    assert.deepEqual(writes, []);
    syncArea.data.forwardSkipTime = 150;
    await vm.runInContext("onInstalled({ reason: 'update' })", context);
    assert.deepEqual(writes, [{ forwardSkipTime: 99 }]);
});

test('a suspended tab cannot reset statistics late after a timeout', async () => {
    const { context, localArea } = await backgroundContext({ local: { stats_totalSkips: 11 } });
    let timeout, reply;
    context.setTimeout = fn => { timeout = fn; };
    context.chrome.tabs.query = async () => [{ id: 3, discarded: true }, { id: 4 }];
    const contacted = [];
    context.chrome.tabs.sendMessage = id => new Promise(resolve => {
        contacted.push(id);
        reply = resolve;
    });
    const response = new Promise(resolve => { context.respond = resolve; });
    vm.runInContext('handleResetStats({}, {}, respond)', context);
    await nextTask();
    timeout();
    assert.equal((await response).ok, false);
    assert.deepEqual(contacted, [4]);
    reply({ ok: true });
    await nextTask();
    assert.equal(localArea.data.stats_totalSkips, 11);
});

test('background dispatch rejects inherited names as unknown actions', async () => {
    const { context } = await backgroundContext();
    const response = vm.runInContext(`
        let result;
        onRuntimeMessage({ action: 'constructor' }, {}, value => { result = value; });
        result;
    `, context);
    assert.equal(response.ok, false);
});

test('legacy generic video events are removed from diagnostics', async () => {
    const meaningful = {
        ts: '2026-07-09T23:53:55.245Z',
        context: 'inject buttons',
        message: 'Controls were not found',
    };
    const { context, localArea } = await backgroundContext({
        local: {
            recentErrors: [
                { ts: '2026-07-04T00:10:29.450Z', context: 'video error', message: '[object Event]' },
                meaningful,
            ],
        },
    });
    const errors = json(await vm.runInContext('readRecentErrors()', context));
    assert.deepEqual(errors, [meaningful]);
    assert.deepEqual(localArea.data.recentErrors, [meaningful]);
});

test('clearing errors preserves statistics, preferences and later errors', async () => {
    const local = { stats_totalSkips: 5309, stats_totalSecondsSkipped: 53057, _uiAdvancedOpen: true };
    const sync = { forwardSkipTime: 15 };
    const { context, localArea, syncArea } = await backgroundContext({ local, sync, delay: 2 });
    const send = (action, message) => new Promise(resolve => {
        context.onRuntimeMessage({ action, entry: { context: 'player', message } }, {}, resolve);
    });
    const results = await Promise.all([
        send('logError', 'Before clear'), send('clearRecentErrors'), send('logError', 'After clear'),
    ]);
    assert.ok(results.every(result => result.ok));
    assert.deepEqual(json(localArea.data.recentErrors).map(entry => entry.message), ['After clear']);
    assert.ok((await send('clearRecentErrors')).ok);
    assert.deepEqual(localArea.data, local);
    assert.deepEqual(syncArea.data, sync);
});

test('content settings and seeks are bounded safely', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.raw = { seekInterval: 1, forwardSkipTime: 500, extensionEnabled: false };
    const settings = json(vm.runInContext('normalizeContentSettings(raw)', context));
    assert.equal(settings.seekInterval, 50);
    assert.equal(settings.forwardSkipTime, 99);
    assert.equal(settings.extensionEnabled, false);

    context.testVideo = { currentTime: 98, duration: 100, readyState: 4, paused: false, isConnected: true };
    const actualDelta = vm.runInContext(`
        state.settings = { ...CONTENT_DEFAULTS, ignoreBufferingProtection: true };
        VideoWatcher.get = () => testVideo;
        seek(10);
    `, context);
    assert.equal(actualDelta, 2);
    assert.equal(context.testVideo.currentTime, 100);
});

test('extra buttons are opt-in and share the same bounds across extension contexts', async () => {
    const { context: background } = await backgroundContext();
    const content = contentContext();
    const popup = popupContext();
    vm.runInContext(await source('content/content.js'), content);
    vm.runInContext(await source('popup/popup.js'), popup);
    for (const [context, normalize] of [
        [background, 'validate'], [content, 'normalizeContentSettings'], [popup, 'normalizePopupSettings'],
    ]) {
        const defaults = vm.runInContext(`${normalize}({})`, context);
        assert.equal(defaults.extraButtonsEnabled, false);
        assert.equal(defaults.extraForwardSkipTime, 30);
        assert.equal(defaults.extraBackwardSkipTime, 30);
        context.raw = { extraButtonsEnabled: true, extraForwardSkipTime: 150, extraBackwardSkipTime: -5 };
        const settings = vm.runInContext(`${normalize}(raw)`, context);
        assert.equal(settings.extraButtonsEnabled, true);
        assert.equal(settings.extraForwardSkipTime, 99);
        assert.equal(settings.extraBackwardSkipTime, 1);
    }
    const html = await source('popup/popup.html');
    const advanced = html.slice(html.indexOf('id="moreTimingSettings"'), html.indexOf('id="statistics-card"'));
    for (const id of ['extraButtonsToggle', 'extraForwardSkipTime', 'extraBackwardSkipTime']) {
        assert.equal(html.split(`id="${id}"`).length, 2);
        assert.ok(advanced.includes(`id="${id}"`));
    }
});

test('one centered player event reveals the time without hovering the scrubber', async () => {
    const context = contentContext();
    const moves = [];
    context.MouseEvent = class {
        constructor(type, options) { Object.assign(this, { type }, options); }
    };
    context.player = {
        classList: new Set(['ytp-fullscreen']),
        getBoundingClientRect: () => ({ left: 10, top: 8, width: 800, height: 450 }),
        dispatchEvent(event) { moves.push([event.type, event.clientX, event.clientY]); },
    };
    context.player.classList.contains = context.player.classList.has;
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext(`
        getMoviePlayer = () => player;
        VideoWatcher.get = () => ({ currentTime: 15, duration: 200, readyState: 4 });
        state.settings.progressBarUpdateDelay = 2000;
        runButtonSeek(10);
        seek(5);
    `, context);
    assert.deepEqual(moves, [['mousemove', 410, 233]]);
    context.player.classList.add('ytp-autohide');
    vm.runInContext('seek(-5)', context);
    assert.equal(moves.length, 2);
    assert.notEqual(moves[0][1], moves[1][1], 'YouTube ignores repeated identical positions');
    assert.equal(moves[0][2], moves[1][2]);
    await vm.runInContext('Stats.flushNow()', context);
});

test('fullscreen taps animate immediately while only the latest frame wakes the seekbar', async () => {
    const context = contentContext();
    context.document.fullscreenElement = {};
    const callbacks = [];
    const timers = new Map();
    context.setTimeout = (callback, delay) => {
        timers.set(callback, delay);
        return callback;
    };
    context.clearTimeout = id => timers.delete(id);
    context.video = {
        currentTime: 10, duration: 200, readyState: 4, isConnected: true,
        requestVideoFrameCallback(callback) { return callbacks.push(callback); },
        cancelVideoFrameCallback() {},
    };
    context.events = [];
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext(`
        VideoWatcher.get = () => video;
        nudgeProgressBar = () => events.push('time');
        Stats.track = () => {};
        SkipIndicator.show = (seconds, direction) => events.push(direction);
        state.activeSeekKey = 'ArrowRight';
        runKeyboardSeek(keyboardIntentFor('ArrowRight'));
    `, context);
    assert.equal(context.video.currentTime, 15, 'the seek itself is immediate');
    callbacks[0](0, { mediaTime: 10 });
    assert.deepEqual(context.events, ['forward']);
    vm.runInContext("runKeyboardSeek(keyboardIntentFor('ArrowRight'))", context);
    callbacks[1](0, { mediaTime: 15 });
    assert.deepEqual(context.events, ['forward', 'forward']);
    callbacks[2](0, { mediaTime: 19.98 });
    assert.deepEqual(context.events, ['forward', 'forward', 'time']);
    assert.equal(timers.size, 0);
    vm.runInContext('seek(-10)', context);
    assert.equal(timers.size, 1);
    const [[deadline, delay]] = timers;
    assert.ok(delay <= 100);
    deadline();
    callbacks[3](0, { mediaTime: 10 });
    assert.deepEqual(context.events, ['forward', 'forward', 'time', 'time'], 'a stalled decoder still reveals the time once');
    vm.runInContext('seek(10); cleanup()', context);
    callbacks[4](0, { mediaTime: 20 });
    assert.equal(timers.size, 0);
    assert.equal(context.events.length, 4);
});

test('DVR seeks respect the sliding window and count only the distance available', async () => {
    const context = contentContext();
    context.video = {
        readyState: 4, currentTime: 113, duration: Infinity,
        seekable: { length: 1, start: () => 110, end: () => 130 },
    };
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext('VideoWatcher.get = () => video', context);
    assert.equal(vm.runInContext('seek(-10)', context), -3);
    assert.equal(vm.runInContext('seek(60)', context), 20);
    assert.equal(vm.runInContext('seek(10)', context), 0);
    context.video.seekable.length = 0;
    assert.equal(vm.runInContext('seek(-10)', context), 0);
    context.video.duration = NaN;
    assert.equal(vm.runInContext('seek(-10)', context), 0);
    assert.equal(context.video.currentTime, 130);
});

test('a live skip can return to a moving DVR window or cross a gap', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.video = {
        duration: Infinity,
        seekable: { length: 2, start: i => [110, 140][i], end: i => [130, 160][i] },
    };
    const target = (from, delta) => vm.runInContext(`clampedSeekTime(video, ${from}, ${delta})`, context);
    assert.equal(target(109, 5), 114);
    assert.equal(target(161, -5), 156);
    assert.equal(target(125, 20), 145);
    assert.equal(target(145, -20), 125);
    assert.equal(target(125, 10), 130);
    assert.equal(target(145, -10), 140);
});

test('a continuous hold cannot postpone the stats flush indefinitely', async () => {
    const context = contentContext();
    const timers = new Set();
    context.setTimeout = fn => {
        const timer = { fn };
        timers.add(timer);
        return timer;
    };
    context.clearTimeout = id => timers.delete(id);
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext("Stats.track(5, 'keyboard')", context);
    const [first] = timers;
    vm.runInContext("Stats.track(10, 'button')", context);
    assert.equal(timers.size, 1);
    assert.ok(timers.has(first));
    await first.fn();
    assert.equal(vm.runInContext('statsQueue.totalSkips', context), 0);
});

test('buffering protection lets an outstanding paused seek finish before a hold repeats', async () => {
    const context = contentContext();
    context.video = { currentTime: 45, duration: 100, readyState: 1, paused: true, seeking: true };
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext('VideoWatcher.get = () => video', context);
    assert.equal(vm.runInContext('seek(10, true)', context), 0);
    context.video.seeking = false;
    assert.equal(vm.runInContext('seek(10, true)', context), 0);
    context.video.readyState = 2;
    assert.equal(vm.runInContext('seek(10, true)', context), 10);
    context.video.seeking = true;
    assert.equal(vm.runInContext('state.settings.ignoreBufferingProtection = true; seek(-5, true)', context), -5);
    assert.equal(context.video.currentTime, 50);
});

test('rapid clicks and shortcuts cannot stack unbuffered seeks or inflate statistics', async () => {
    const context = contentContext();
    const writes = [];
    let time = 59;
    context.video = {
        get currentTime() { return time; },
        set currentTime(t) { writes.push(t); time = t; this.seeking = true; },
        duration: 634, paused: true, readyState: 4,
        buffered: { length: 2, start: i => [0, 48][i], end: i => [41, 60][i] },
    };
    context.tracked = [];
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext(`
        VideoWatcher.get = () => video;
        Stats.track = (delta, input) => tracked.push([delta, input]);
        for (let i = 0; i < 50; i++) {
            runButtonSeek(10);
            runMediaKeyIntent({ delta: 5 });
        }
    `, context);
    assert.deepEqual(writes, [69]);
    context.video.readyState = 1;
    assert.equal(vm.runInContext('runButtonSeek(-10, true)', context), 0);
    assert.equal(vm.runInContext('runButtonSeek(-10)', context), -10);
    assert.deepEqual(writes, [69, 59]);
    assert.deepEqual(json(context.tracked), [[10, 'button'], [-10, 'button']]);
    Object.assign(context.video, { seeking: false, paused: false, readyState: 2 });
    assert.equal(vm.runInContext('runButtonSeek(10)', context), 0);
    context.video.readyState = 3;
    assert.equal(vm.runInContext('runButtonSeek(10)', context), 10);
    assert.deepEqual(writes, [69, 59, 69]);
});

test('a media error cancels a held shortcut even with buffering protection off', async () => {
    const context = contentContext();
    context.video = { currentTime: 10, duration: 200, readyState: 4 };
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext(`
        VideoWatcher.get = () => video;
        Stats.track = () => {};
        state.settings.ignoreBufferingProtection = true;
        startKeySeek('ArrowRight', { delta: 5 });
        video.error = { code: 2 };
        createVideoListeners(video).error();
    `, context);
    assert.equal(vm.runInContext('state.activeSeekKey', context), null);
    assert.equal(vm.runInContext('state.holdTimeout', context), null);
    assert.equal(vm.runInContext('seek(10)', context), 0);
    assert.equal(context.video.currentTime, 15);
});

test('content statistics flush waits for an in-flight batch and persists the next batch', async () => {
    const context = contentContext();
    const sent = [];
    let releaseFirst;
    context.chrome.runtime.sendMessage = message => {
        sent.push(json(message));
        if (sent.length === 1) {
            return new Promise(resolve => { releaseFirst = () => resolve({ ok: true }); });
        }
        return Promise.resolve({ ok: true });
    };
    vm.runInContext(await source('content/content.js'), context);

    const first = vm.runInContext("Stats.track(5, 'button'); Stats.flushNow()", context);
    const second = vm.runInContext("Stats.track(3, 'keyboard'); Stats.flushNow()", context);
    releaseFirst();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.deepEqual(sent.map(message => message.delta), [
        { totalSecondsSkipped: 5, totalSkips: 1, buttonSkips: 1, keyboardSkips: 0 },
        { totalSecondsSkipped: 3, totalSkips: 1, buttonSkips: 0, keyboardSkips: 1 },
    ]);
});

test('statistics retry with backoff and include new skips exactly once on recovery', async () => {
    const context = contentContext();
    const timers = new Map();
    context.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
    context.clearTimeout = id => timers.delete(id);
    const messages = [];
    let offline = true;
    context.chrome.runtime.sendMessage = async message => {
        messages.push(json(message));
        return { ok: !offline };
    };
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext("Stats.track(-10, 'button')", context);
    for (const delay of [500, 2000]) {
        const [[fn, ms]] = timers;
        assert.equal(ms, delay);
        await fn();
    }
    assert.equal(messages.filter(m => m.action === 'logError').length, 1);
    offline = false;
    vm.runInContext("Stats.track(5, 'keyboard')", context);
    assert.deepEqual([...timers.values()], [4000]);
    await vm.runInContext('Stats.flushNow()', context);
    assert.deepEqual(messages.at(-1).delta, {
        totalSecondsSkipped: 15, totalSkips: 2, buttonSkips: 1, keyboardSkips: 1,
    });
    assert.equal(timers.size, 0);
});

test('keyboard shortcuts never consume keys outside a video watch page', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.document.URL = 'https://www.youtube.com/results?search_query=test';
    context.keyEvent = {
        key: 'ArrowRight',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: null,
        prevented: false,
        stopped: false,
        preventDefault() { this.prevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
    };
    vm.runInContext('state.settings = { ...CONTENT_DEFAULTS }; state.keysAttached = true; handleKey(keyEvent); syncKeyboardAttachment()', context);
    assert.equal(context.keyEvent.prevented, false);
    assert.equal(context.keyEvent.stopped, false);
    assert.equal(vm.runInContext('state.keysAttached', context), true);
});

test('keyboard shortcuts do not override focused editable controls', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.document.activeElement = { tagName: 'INPUT', isContentEditable: false };
    context.keyEvent = {
        key: ' ',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: { closest() { return {}; } },
        prevented: false,
        stopped: false,
        preventDefault() { this.prevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
    };
    vm.runInContext(`
        state.settings = { ...CONTENT_DEFAULTS, keyboardForwardKey: ' ' };
        handleKey(keyEvent);
    `, context);
    assert.equal(context.keyEvent.prevented, false);
    assert.equal(context.keyEvent.stopped, false);
});

test('clicked YouTube player buttons do not disable custom keyboard skips', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.playerButton = {
        tagName: 'DIV',
        isContentEditable: false,
        closest(selector) { return selector.startsWith('button,') ? this : null; },
    };
    context.document.activeElement = context.playerButton;
    context.keyEvent = {
        key: 'ArrowRight',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: context.playerButton,
        prevented: false,
        stopped: false,
        preventDefault() { this.prevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
    };
    context.intent = null;
    vm.runInContext(`
        state.settings = { ...CONTENT_DEFAULTS, keyboardForward: 17 };
        runKeyIntent = (_event, value) => { intent = value; };
        handleKey(keyEvent);
    `, context);
    assert.equal(context.keyEvent.prevented, true);
    assert.equal(context.keyEvent.stopped, true);
    assert.deepEqual(json(context.intent), {
        key: 'ArrowRight',
        direction: 'forward',
        amount: 17,
        delta: 17,
    });

    context.document.activeElement = {
        tagName: 'INPUT',
        isContentEditable: false,
        closest() { return {}; },
    };
    context.editableEvent = {
        ...context.keyEvent,
        prevented: false,
        stopped: false,
    };
    vm.runInContext('handleKey(editableEvent)', context);
    assert.equal(context.editableEvent.prevented, false);
    assert.equal(context.editableEvent.stopped, false);
});

test('focused player sliders cannot strand custom keyboard shortcuts', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.slider = {
        tagName: 'DIV',
        isContentEditable: false,
        closest(selector) { return selector.includes('[role="slider"]') ? this : null; },
    };
    context.document.activeElement = context.slider;
    context.keyEvent = {
        key: 'ArrowRight',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: context.slider,
        prevented: false,
        stopped: false,
        preventDefault() { this.prevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
    };
    context.intent = null;
    vm.runInContext(`
        state.settings = { ...CONTENT_DEFAULTS, keyboardForward: 17 };
        runKeyIntent = (_event, value) => { intent = value; };
        handleKey(keyEvent);
    `, context);
    assert.equal(context.keyEvent.prevented, true);
    assert.equal(context.keyEvent.stopped, true);
    assert.equal(context.intent.amount, 17);
});

test('startup attaches configured shortcuts without requiring a settings toggle', async () => {
    const context = contentContext({
        readyState: 'complete',
        sync: {
            extensionEnabled: true,
            keyboardShortcutsEnabled: true,
            keyboardForward: 17,
            keyboardForwardKey: 'ArrowRight',
            navigationInitDelay: 0,
        },
    });
    context.document.activeElement = { tagName: 'BODY', isContentEditable: false };
    context.keyEvent = {
        key: 'ArrowRight',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: { closest() { return null; } },
        prevented: false,
        stopped: false,
        preventDefault() { this.prevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
    };
    context.intent = null;
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext('runKeyIntent = (_event, value) => { intent = value; }', context);
    await nextTask();
    const keydownListeners = context.documentListeners.get('keydown') ?? [];
    assert.equal(keydownListeners.length, 1);
    keydownListeners[0](context.keyEvent);
    assert.equal(context.keyEvent.prevented, true);
    assert.equal(context.keyEvent.stopped, true);
    assert.equal(context.intent.amount, 17);
    vm.runInContext('cleanup()', context);
});

test('a transient settings failure recovers without enabling defaults or stale retries', async () => {
    const context = contentContext({ readyState: 'complete' });
    let attempts = 0;
    context.chrome.storage.sync.get = async () => {
        if (++attempts === 1) throw new Error('Storage unavailable');
        return { keyboardForward: 27 };
    };
    let retry;
    context.setTimeout = fn => { retry = fn; return fn; };
    context.clearTimeout = () => {};
    vm.runInContext(await source('content/content.js'), context);
    await nextTask();
    assert.equal(context.documentListeners.get('keydown')?.length ?? 0, 0);
    await retry();
    assert.equal(context.documentListeners.get('keydown').length, 1);
    assert.equal(vm.runInContext('state.settings.keyboardForward', context), 27);
    vm.runInContext('cleanup()', context);
});

test('a storage change racing startup still installs the lifecycle and shortcuts once', async () => {
    const context = contentContext({ readyState: 'complete' });
    const reads = [];
    context.chrome.storage.sync.get = () => new Promise(resolve => reads.push(resolve));
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext("onStorageChanged({ keyboardForward: { newValue: 17 } }, 'sync')", context);
    reads[1]({ keyboardForward: 17 });
    await nextTask();
    reads[0]({ keyboardForward: 5 });
    await nextTask();
    assert.equal(vm.runInContext('state.settings.keyboardForward', context), 17);
    assert.equal(context.documentListeners.get('keydown').length, 1);
    assert.equal(context.documentListeners.get('fullscreenchange').length, 1);
    vm.runInContext('cleanup()', context);
});

test('mouse activation of player buttons preserves page keyboard focus', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.mouseEvent = {
        button: 0,
        prevented: false,
        preventDefault() { this.prevented = true; },
    };
    context.keyboardEvent = {
        button: -1,
        prevented: false,
        preventDefault() { this.prevented = true; },
    };
    vm.runInContext('preservePageKeyboardFocus(mouseEvent); preservePageKeyboardFocus(keyboardEvent)', context);
    assert.equal(context.mouseEvent.prevented, true);
    assert.equal(context.keyboardEvent.prevented, false);
});

test('same-URL navigation is stable when player buttons are intentionally disabled', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext(`
        state.settings = { ...CONTENT_DEFAULTS, buttonSkipEnabled: false };
        state.lastUrl = document.URL;
        navigationCalls = 0;
        handleNavigation = () => { navigationCalls += 1; };
        onNavigation();
    `, context);
    assert.equal(vm.runInContext('navigationCalls', context), 0);
    vm.runInContext('state.settings.buttonSkipEnabled = true; onNavigation()', context);
    assert.equal(vm.runInContext('navigationCalls', context), 1);
});

test('button-disabled mode disconnects player mutation observation', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.disconnects = 0;
    vm.runInContext(`
        state.settings = { ...CONTENT_DEFAULTS, buttonSkipEnabled: false };
        state.playerObserver = { disconnect() { disconnects += 1; } };
        state.observerInitTimeout = setTimeout(() => {}, 10000);
        syncButtonRuntime();
    `, context);
    assert.equal(context.disconnects, 1);
    assert.equal(vm.runInContext('state.playerObserver', context), null);
    assert.equal(vm.runInContext('state.observerInitTimeout', context), null);
});

test('player cleanup removes only extension-owned legacy containers', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    context.removed = [];
    const container = (name, owned, containsButton) => ({
        hasAttribute(attribute) { return owned && attribute === 'data-ffrw-controls'; },
        querySelector() { return containsButton ? {} : null; },
        remove() { context.removed.push(name); },
    });
    context.ownedContainer = container('owned', true, false);
    context.legacyContainer = container('legacy', false, true);
    context.foreignContainer = container('foreign', false, false);
    context.document.querySelectorAll = selector => selector === '.buttonsContainer'
        ? [context.ownedContainer, context.legacyContainer, context.foreignContainer]
        : [];
    vm.runInContext('PlayerUI.remove()', context);
    assert.deepEqual(context.removed, ['owned', 'legacy']);
});

test('manual button reinjection reports disabled and not-ready states truthfully', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    const buttonDisabled = json(vm.runInContext(`
        state.settings = { ...CONTENT_DEFAULTS, buttonSkipEnabled: false };
        response = null;
        forceInjectButtons(value => { response = value; });
        response;
    `, context));
    assert.deepEqual(buttonDisabled, { status: 'button_disabled' });

    const playerNotReady = json(vm.runInContext(`
        state.settings.buttonSkipEnabled = true;
        tryInject = () => false;
        response = null;
        forceInjectButtons(value => { response = value; });
        response;
    `, context));
    assert.deepEqual(playerNotReady, { status: 'player_not_ready' });
});

test('out-of-order storage reads cannot overwrite newer content settings', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    const resolvers = [];
    context.chrome.storage.sync.get = () => new Promise(resolve => resolvers.push(resolve));
    vm.runInContext(`
        state.settings = { ...CONTENT_DEFAULTS };
        onStorageChanged({ ignoreBufferingProtection: { newValue: false } }, 'sync');
        onStorageChanged({ ignoreBufferingProtection: { newValue: true } }, 'sync');
    `, context);
    assert.equal(resolvers.length, 2);
    resolvers[1]({ ignoreBufferingProtection: true });
    await nextTask();
    resolvers[0]({ ignoreBufferingProtection: false });
    await nextTask();
    assert.equal(vm.runInContext('state.settings.ignoreBufferingProtection', context), true);
});

test('player controls activate with Enter and Space without repeating', async () => {
    const context = contentContext();
    const listeners = {};
    context.testButton = {
        addEventListener(type, listener) { listeners[type] = listener; },
        removeEventListener() {},
        querySelector() { return null; },
    };
    context.seekCalls = [];
    vm.runInContext(await source('content/content.js'), context);
    vm.runInContext(`
        runButtonSeek = delta => { seekCalls.push(delta); return delta; };
        PlayerUI._wireButton(testButton, 10, '.seek', '.text');
    `, context);
    const keyEvent = (key, repeat = false) => ({
        key,
        repeat,
        prevented: false,
        stopped: false,
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
    });
    const enter = keyEvent('Enter');
    const space = keyEvent(' ');
    const repeat = keyEvent('Enter', true);
    listeners.keydown(enter);
    listeners.keydown(space);
    listeners.keydown(repeat);
    assert.deepEqual(json(context.seekCalls), [10, 10]);
    assert.equal(enter.prevented, true);
    assert.equal(space.stopped, true);
    assert.equal(repeat.prevented, false);
});

test('a hold follows one pointer and suppresses only its release click', async () => {
    const context = contentContext();
    const handlers = new Map();
    const seeks = [];
    const button = {
        isConnected: true,
        querySelector() { return null; },
        addEventListener(type, fn) { handlers.set(type, fn); },
    };
    context.window.addEventListener = (type, fn) => handlers.set(type, fn);
    context.window.removeEventListener = type => handlers.delete(type);
    context.setTimeout = fn => handlers.set('threshold', fn);
    context.setInterval = fn => handlers.set('repeat', fn);
    context.clearInterval = () => handlers.delete('repeat');
    context.button = button;
    vm.runInContext(await source('content/content.js'), context);
    context.runButtonSeek = delta => { seeks.push(delta); return delta; };
    vm.runInContext("PlayerUI._wireButton(button, -30, '.extra-seek', '.extra-label')", context);
    const down = { pointerId: 5, button: 0, isPrimary: true };
    handlers.get('pointerdown')(down);
    handlers.get('threshold')();
    handlers.get('pointerup')({ pointerId: 6 });
    handlers.get('repeat')();
    handlers.get('pointerup')(down);
    assert.equal(handlers.has('repeat'), false);
    assert.equal(handlers.has('pointerup'), false);
    handlers.get('click')({ detail: 1 });
    assert.deepEqual(seeks, [-30, -30]);
    handlers.get('pointerdown')(down);
    handlers.get('pointerup')(down);
    handlers.get('click')({ detail: 1 });
    assert.deepEqual(seeks, [-30, -30, -30]);
});

test('popup normalization repairs invalid values and duplicate hotkeys', async () => {
    const context = popupContext();
    vm.runInContext(await source('popup/popup.js'), context);
    context.raw = {
        seekInterval: -5,
        navigationInitDelay: 9000,
        keyboardForwardKey: 'Q',
        keyboardBackwardKey: 'q',
        stats_totalSkips: 2.9,
        theme: 'purple',
    };
    const settings = json(vm.runInContext('normalizePopupSettings(raw)', context));
    assert.equal(settings.seekInterval, 50);
    assert.equal(settings.navigationInitDelay, 5000);
    assert.equal(settings.keyboardForwardKey, 'q');
    assert.equal(settings.keyboardBackwardKey, 'ArrowLeft');
    assert.equal(settings.stats_totalSkips, 2);
    assert.equal(settings.theme, 'dark');
    assert.equal(vm.runInContext('formatTime(3661)', context), '1h 1m 1s');
    context.validTab = { id: 1, url: 'https://www.youtube.com/watch?v=test' };
    context.invalidTab = { id: 2, url: 'https://example.com/' };
    assert.equal(vm.runInContext('isYouTubeTab(validTab)', context), true);
    assert.equal(vm.runInContext('isYouTubeTab(invalidTab)', context), false);
});

test('browser builds contain only supported background declarations', async () => {
    const [sourceManifest, chromeManifest, firefoxManifest, packageJson] = await Promise.all([
        source('manifest.json').then(JSON.parse),
        source('dist/chrome/manifest.json').then(JSON.parse),
        source('dist/firefox/manifest.json').then(JSON.parse),
        source('package.json').then(JSON.parse),
    ]);
    assert.equal(sourceManifest.version, packageJson.version);
    assert.equal(sourceManifest.minimum_chrome_version, '111');
    assert.equal(sourceManifest.browser_specific_settings.gecko.strict_min_version, '140.0');
    assert.equal('gecko_android' in sourceManifest.browser_specific_settings, false);
    assert.equal(chromeManifest.background.service_worker, 'background/background.js');
    assert.equal('scripts' in chromeManifest.background, false);
    assert.equal('browser_specific_settings' in chromeManifest, false);
    assert.deepEqual(firefoxManifest.background.scripts, ['background/background.js']);
    assert.equal('service_worker' in firefoxManifest.background, false);
    assert.deepEqual(
        firefoxManifest.browser_specific_settings.gecko.data_collection_permissions.required,
        ['none'],
    );
    assert.deepEqual(sourceManifest.content_scripts[0].css, [
        'content/css/player.css',
        'content/css/indicator.css',
    ]);
    assert.match(await source('popup/popup.html'), new RegExp(`v${packageJson.version.replaceAll('.', '\\.')}`));
});

test('popup controls retain keyboard access, contextual labels, and scoped disabled semantics', async () => {
    const [html, css, script, readme] = await Promise.all([
        source('popup/popup.html'),
        source('popup/popup.css'),
        source('popup/popup.js'),
        source('README.md'),
    ]);
    assert.match(html, /id="love-heart"[^>]*aria-label="Celebrate"/);
    assert.match(html, /class="setting-label">Re-inject Buttons:/);
    assert.doesNotMatch(css, /\.toggle-switch input\s*\{[^}]*display:\s*none/s);
    assert.match(css, /\.toggle-switch input:focus-visible \+ \.slider/);
    assert.match(script, /function setRegionDisabled\(/);
    assert.doesNotMatch(script, /card\?\.setAttribute\('aria-disabled'/);
    assert.match(script, /btnFwd: 'Forward Button'/);
    assert.match(script, /spinnerAccessibleLabel\(input\)/);
    assert.doesNotMatch(script, /editing \? 'Save Presets' : 'Edit Presets'/);
    assert.doesNotMatch(html, /Action Delay/);
    for (const galleryImage of [
        'Seamless.PNG',
        'SkipTimes.PNG',
        'CustomizablePresets.PNG',
        'FineTune.PNG',
    ]) {
        assert.match(readme, new RegExp(`assets/${galleryImage.replace('.', '\\.')}`));
        await access(join(root, `assets/${galleryImage}`));
    }
});

test('every runtime file referenced by the manifest exists', async () => {
    const manifest = JSON.parse(await source('manifest.json'));
    const paths = new Set([
        ...Object.values(manifest.icons),
        manifest.action.default_popup,
        ...Object.values(manifest.action.default_icon),
        ...manifest.background.scripts,
        manifest.background.service_worker,
        ...manifest.content_scripts.flatMap(entry => [...entry.js, ...entry.css]),
    ]);
    await Promise.all([...paths].map(path => access(join(root, path))));
});

test('both skip pairs share the Delhi pill and retain their order on either side', async () => {
    const context = contentContext();
    vm.runInContext(await source('content/content.js'), context);
    const bar = {
        querySelector() { return { nextSibling: 'chapters' }; },
        insertBefore(container, next) {
            assert.equal(next, 'chapters');
            this.buttons = container.buttons;
        },
        prepend(...buttons) { this.buttons = buttons; },
    };
    context.bar = bar;
    context.document.createElement = () => ({
        classList: new Set(), style: {}, setAttribute() {},
        append(...buttons) { this.buttons = buttons; },
    });
    vm.runInContext(`
        VideoWatcher.get = () => ({ readyState: 4 });
        getLeftControls = getRightControls = () => bar;
        PlayerUI._makeBtn = (name, delta, extra = false) => ({
            classList: new Set([name]), style: {}, delta, extra,
        });
        state.settings.extraBackwardSkipTime = 45;
        state.settings.extraForwardSkipTime = 20;
        PlayerUI._inject();
    `, context);
    assert.deepEqual(bar.buttons.map(b => b.delta), [-10, 10]);
    vm.runInContext('state.settings.extraButtonsEnabled = true; PlayerUI._inject()', context);
    assert.deepEqual(bar.buttons.map(b => b.delta), [-45, -10, 10, 20]);
    assert.deepEqual(bar.buttons.map(b => b.extra), [true, false, false, true]);
    bar.buttons.forEach((button, index) => {
        assert.ok(button.classList.has(index < 2 ? 'ytp-prev-button' : 'ytp-next-button'));
        if (index === 1 || index === 2) assert.equal(button.style.borderRadius, '0');
    });
    vm.runInContext("state.settings.buttonPosition = 'right'; PlayerUI._inject()", context);
    assert.deepEqual(bar.buttons.map(b => b.delta), [-45, -10, 10, 20]);
    assert.ok(bar.buttons.every(b => b.classList.size === 1));
});

test('player buttons retain the exact pre-refactor YouTube layout contract', async () => {
    const contentScript = await source('content/content.js');
    const playerStyles = await source('content/css/player.css');
    assert.match(contentScript, /container:\s*'buttonsContainer'/);
    assert.match(contentScript, /OWNED_CONTAINER_ATTRIBUTE = 'data-ffrw-controls'/);
    assert.match(contentScript, /document\.createElement\('div'\)/);
    assert.match(contentScript, /'display:flex;width:auto;padding:0 7px;'/);
    assert.match(contentScript, /btn\.setAttribute\('role', 'button'\)/);
    assert.match(contentScript, /btn\.tabIndex = 0/);
    assert.match(contentScript, /this\._addBtnListener\(btn, 'mousedown', preservePageKeyboardFocus\)/);
    assert.match(contentScript, /this\._addBtnListener\(btn, 'keydown'/);
    assert.match(contentScript, /height:\s*36,\s*\n\s*width:\s*36,/);
    assert.match(contentScript, /'margin:auto;padding:0;transform:rotate\(180deg\);'/);
    assert.match(contentScript, /rwdBtn\.classList\.add\('ytp-prev-button'/);
    assert.match(contentScript, /fwdBtn\.classList\.add\('ytp-next-button', 'ytp-playlist-ui'/);
    assert.match(contentScript, /'display:flex;padding:0;margin:auto 7px auto -1px;'/);
    assert.doesNotMatch(playerStyles, /\.ytp-button/);
    assert.match(playerStyles, /#movie_player\.ytp-fullscreen \.buttonsContainer/);
});
