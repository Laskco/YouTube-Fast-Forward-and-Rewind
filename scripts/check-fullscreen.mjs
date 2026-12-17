import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const extension = resolve('dist/chrome');
// An empty profile path makes Playwright create and clean up a temporary one.
const browser = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    reducedMotion: 'no-preference',
    viewport: { width: 1440, height: 810 },
    args: ['--mute-audio', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});

try {
    const page = browser.pages()[0];
    page.setDefaultTimeout(15000);
    await page.goto('https://www.youtube.com/watch?v=aqz-KE-bpKQ', { waitUntil: 'domcontentloaded' });
    await page.bringToFront();
    const player = page.locator('#movie_player');
    const video = player.locator('video.html5-main-video:visible').first();
    await player.locator('.ffBtnFfrw').waitFor();
    await page.locator('#movie_player:not(.ad-showing)').waitFor();
    await video.evaluate(v => {
        v.muted = true;
        v.pause();
        v.currentTime = 16;
    });
    await page.waitForFunction(v => !v.seeking && v.readyState >= 2 && Math.abs(v.currentTime - 16) < 0.5,
        await video.elementHandle());
    await page.bringToFront();
    await player.hover();
    await player.locator('.ytp-fullscreen-button').first().click();
    await page.locator('#movie_player.ytp-fullscreen').waitFor();
    await page.mouse.move(360, 300);
    await page.locator('#movie_player.ytp-autohide').waitFor({ state: 'attached' });

    // Start each pass with the controls hidden. Continue past YouTube's
    // autohide timeout to catch repeated pointer events being ignored.
    const log = await video.evaluateHandle(v => {
        const result = { seeks: 0, frames: 0, stale: [], moves: 0, starts: [], loops: 0 };
        v.addEventListener('seeking', () => result.seeks++);
        const firstArrow = '#yt-ffrw-skip-indicator .yt-ffrw-arrow-chevron:first-child';
        v.ownerDocument.addEventListener('animationstart', event => {
            if (event.target.matches(firstArrow)) result.starts.push(event.animationName);
        }, true);
        v.ownerDocument.addEventListener('animationiteration', event => {
            if (event.target.matches(firstArrow)) result.loops++;
        }, true);
        // YouTube can consume mousemove before a bubbling listener sees it.
        v.ownerDocument.addEventListener('mousemove', event => {
            if (!event.isTrusted && event.target.id === 'movie_player') result.moves++;
        }, true);
        const sample = (_now, frame) => {
            result.frames++;
            if (!v.seeking && Math.abs(frame.mediaTime - v.currentTime) > 0.25) {
                result.stale.push([frame.mediaTime, v.currentTime]);
            }
            v.requestVideoFrameCallback(sample);
        };
        v.requestVideoFrameCallback(sample);
        return result;
    });

    const time = () => video.evaluate(v => v.currentTime);
    async function checkSkip(delta, activate, delay = 450) {
        const start = await time();
        await activate();
        await page.waitForTimeout(delay);
        const display = await player.evaluate(p => {
            const clock = p.querySelector('.ytp-time-current');
            return {
                seconds: clock.textContent.split(':').reduce((sum, s) => sum * 60 + Number(s), 0),
                hidden: p.classList.contains('ytp-autohide'),
                opacity: Number(globalThis.getComputedStyle(p.querySelector('.ytp-chrome-bottom')).opacity),
            };
        });
        const end = await time();
        assert.ok(Math.abs(end - start - delta) < 1, `Incorrect skip from ${start} to ${end}`);
        assert.ok(!display.hidden && display.opacity > 0.9, 'The native time disappeared while skipping');
        assert.ok(Math.abs(end - display.seconds) < 1.3, `Clock shows ${display.seconds} at ${end}`);
    }

    const expectedStarts = [];
    for (const playing of [false, true]) {
        if (playing) {
            await video.evaluate(v => v.play());
            await page.locator('#movie_player.ytp-autohide').waitFor({ state: 'attached' });
        }
        for (const forward of [true, false, true, false]) {
            const tap = () => page.keyboard.press(forward ? 'ArrowRight' : 'ArrowLeft');
            const delta = forward ? 5 : -5;
            const animation = forward ? 'press-forward' : 'press-backward';
            expectedStarts.push(animation, animation);
            await checkSkip(delta, tap, 350);
            await checkSkip(delta, tap, 480);
        }
    }
    await checkSkip(10, () => player.locator('.ffBtnFfrw').click());
    await checkSkip(-10, () => player.locator('.rwBtnFfrw').click());

    const result = await log.jsonValue();
    assert.deepEqual(result.starts, expectedStarts, 'Each individual tap must restart the first chevron');
    assert.equal(result.loops, 0, 'Taps should never start a continuous animation');
    assert.equal(result.seeks, 18, 'Expected exactly one seek per action');
    assert.equal(result.moves, 18, 'Expected one time-display event per spaced skip');
    assert.ok(result.frames >= 18, 'Insufficient video frame samples');
    assert.deepEqual(result.stale, [], 'A presented frame did not match the settled playback position');
    // Native arrow keys also skip five seconds. Check which handler ran.
    const worker = browser.serviceWorkers()[0];
    const stats = await worker.evaluate(async () => {
        const { tabs, storage } = globalThis.chrome;
        const [tab] = await tabs.query({ url: 'https://*.youtube.com/watch*' });
        await tabs.sendMessage(tab.id, { action: 'flushPendingStats' });
        return storage.local.get(['stats_keyboardSkips', 'stats_buttonSkips']);
    });
    assert.equal(stats.stats_keyboardSkips, 16);
    assert.equal(stats.stats_buttonSkips, 2);
    console.log(`Verified ${result.seeks} fullscreen skips and sampled ${result.frames} video frames.`);
} finally {
    await browser.close();
}
