import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

// A seekable, silent track lets the real media element supply time and
// readiness events without depending on a codec download or YouTube access.
function silentTrack() {
    const rate = 8000;
    const samples = rate * 120;
    const wav = Buffer.alloc(44 + samples, 128);
    wav.write('RIFF');
    wav.writeUInt32LE(36 + samples, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24);
    wav.writeUInt32LE(rate, 28);
    wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(samples, 40);
    return wav.toString('base64');
}

const extension = resolve('dist/chrome');
const browser = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    offline: true,
    reducedMotion: 'no-preference',
    args: ['--mute-audio', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});

try {
    const url = 'https://www.youtube.com/watch?v=local-test';
    const page = browser.pages()[0];
    browser.setDefaultTimeout(5000);
    await browser.route('https://**/*', route => route.request().url() === url
        ? route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Local player test</title>
            <div id="movie_player">
                <video id="old" muted preload="auto" src="data:audio/wav;base64,${silentTrack()}"></video>
                <div class="ytp-chrome-controls">
                    <div class="ytp-left-controls" style="display:flex">
                        <div class="ytp-time-display notranslate">Time</div>
                    </div>
                </div>
            </div>` })
        : route.abort());
    const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
    const errors = [];
    const popup = await browser.newPage();
    for (const tab of [page, popup]) tab.on('pageerror', error => errors.push(error.message));
    await popup.goto(new URL('/popup/popup.html', worker.url()).href);
    await popup.locator('#forwardSkipTime').fill('27');
    await popup.close();
    await page.goto(url);
    await page.bringToFront();
    const button = page.locator('.ffBtnFfrw');
    await page.getByRole('button', { name: 'Forward 27 seconds', exact: true }).waitFor();
    const video = page.locator('#old');
    const time = () => video.evaluate(v => v.currentTime);
    const indicator = page.locator('#yt-ffrw-skip-indicator');
    await page.keyboard.press('ArrowLeft');
    await indicator.waitFor();
    assert.equal(await time(), 0);
    assert.ok(await indicator.evaluate(el => el.classList.contains('visible')), 'Missing feedback at zero');
    await button.click();
    assert.equal(await time(), 27, 'Closing a focused number field lost the edit');

    // YouTube can reuse the active media element while showing an ad.
    const player = page.locator('#movie_player');
    await player.evaluate(el => el.classList.add('ad-showing'));
    await button.click();
    assert.equal(await time(), 54, 'The ad marker blocked the forward button');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await time(), 49, 'The ad marker blocked the rewind shortcut');
    await player.evaluate(el => el.classList.remove('ad-showing'));
    await page.keyboard.press('ArrowRight');
    assert.equal(await time(), 54, 'The shortcut stopped working after the ad');
    await page.locator('.rwBtnFfrw').click();
    assert.equal(await time(), 44, 'The rewind button stopped working after the ad');

    // Updating a timestamp is not a change of video.
    await button.hover();
    await page.mouse.down();
    await page.evaluate(() => globalThis.history.replaceState(null, '', '/watch?v=local-test&t=44'));
    await page.mouse.up();
    assert.equal(await time(), 71, 'A timestamp change swallowed the click');
    await video.evaluate(v => { v.currentTime = 27; });

    // A changed key label must not strand a repeat timer.
    await worker.evaluate(() => globalThis.chrome.storage.sync.set({
        keyboardForwardKey: '1', extraButtonsEnabled: true,
    }));
    await page.locator('.extraFfBtnFfrw').waitFor();
    await page.keyboard.down('Digit1');
    await page.keyboard.down('Shift');
    await page.keyboard.up('Digit1');
    await page.keyboard.up('Shift');
    await page.waitForTimeout(700);
    assert.equal(await time(), 32);

    await page.evaluate(() => {
        const host = globalThis.document.createElement('div');
        globalThis.document.body.append(host);
        const input = globalThis.document.createElement('input');
        host.attachShadow({ mode: 'open' }).append(input);
        input.focus();
    });
    await page.keyboard.press('ArrowLeft');
    assert.equal(await time(), 32, 'A text field lost its arrow key');
    await page.locator('input').blur();
    await page.keyboard.down('ArrowLeft');
    await page.evaluate(() => globalThis.history.pushState(null, '', '/watch?v=replacement'));
    await page.waitForTimeout(700);
    await page.keyboard.up('ArrowLeft');
    assert.equal(await time(), 27, 'A hold followed navigation');

    // Releasing a button after navigation must not turn the cancelled press
    // into a click on the next video.
    await button.hover();
    await page.mouse.down();
    await page.evaluate(() => globalThis.history.pushState(null, '', '/watch?v=third'));
    await page.waitForTimeout(600);
    await page.mouse.up();
    assert.equal(await time(), 27, 'A cancelled press issued a skip');

    await page.keyboard.down('ArrowLeft');
    await video.evaluate(v => {
        const fresh = v.cloneNode();
        fresh.id = 'fresh';
        fresh.className = 'html5-main-video';
        fresh.currentTime = 60;
        v.style.display = 'none';
        const wrapper = v.ownerDocument.createElement('div');
        wrapper.className = 'html5-video-player';
        wrapper.append(fresh);
        v.after(wrapper);
    });
    const fresh = page.locator('#fresh');
    await page.waitForFunction(() => globalThis.document.querySelector('#fresh').readyState >= 3);
    await page.waitForTimeout(700);
    await page.keyboard.up('ArrowLeft');
    assert.equal(await fresh.evaluate(v => v.currentTime), 60, 'A hold moved to the replacement video');
    await button.click();
    assert.equal(await fresh.evaluate(v => v.currentTime), 87, 'The replacement video was ignored');
    assert.equal(await time(), 22, 'A hidden video received a skip');

    // A burst should extend the sweep, never restart the entrance or
    // move the arrows once the original stagger has finished.
    await page.waitForTimeout(550);
    const starts = await player.evaluateHandle(el => {
        const names = [];
        el.addEventListener('animationstart', event => {
            if (event.target.matches('.yt-ffrw-arrow-chevron:first-child')) names.push(event.animationName);
        });
        return names;
    });
    const arrows = indicator.locator('polyline');
    const samples = [];
    for (const delay of [120, 90, 150, 100, 100, 85, 80, 120, 75, 135, 95]) {
        await page.keyboard.press('ArrowLeft');
        await page.waitForTimeout(delay);
        samples.push(await arrows.evaluateAll(items => items.map(item => ({
            x: item.getBoundingClientRect().x,
            light: Number(globalThis.getComputedStyle(item).strokeOpacity),
        }))));
    }
    assert.deepEqual(await starts.jsonValue(), ['press-backward', 'ffrw-sweep']);
    for (const index of [0, 1, 2]) {
        const settled = samples.slice(5).map(sample => sample[index]);
        const x = settled.map(item => item.x);
        const light = settled.map(item => item.light);
        assert.ok(Math.max(...x) - Math.min(...x) < 0.01, 'Chevron moved during rapid taps');
        assert.ok(Math.min(...light) > 0.35 && Math.max(...light) - Math.min(...light) > 0.25,
            'Chevron disappeared or stopped pulsing');
    }
    await page.keyboard.down('Digit1');
    await page.waitForTimeout(650);
    assert.ok(await indicator.evaluate(el => el.classList.contains('holding')));
    await page.keyboard.up('Digit1');
    await page.waitForTimeout(550);
    assert.ok(await indicator.evaluate(el => !el.classList.contains('visible')));
    assert.deepEqual(errors, []);
    console.log('Verified popup persistence, ad transitions, custom shortcuts, focus, navigation and player replacement.');
} finally {
    await browser.close();
}
