// Run: node test.js <fixtures-dir>   (CHROME=/path/to/browser to use Chrome or Brave)
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path'), assert = require('assert');
const [fx] = process.argv.slice(2);

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  const page = await browser.newPage({ acceptDownloads: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const requests = [];   // the page must never go online
  await page.route(/^https?:/, r => { requests.push(r.request().url()); r.abort(); });

  const open = () => page.goto('file://' + path.join(__dirname, 'index.html'));
  const pick = name => page.setInputFiles('#file', path.join(fx, name));
  const says = re => page.waitForFunction(s => new RegExp(s, 'i').test(document.querySelector('#status').textContent), re, { timeout: 30000 });

  async function convert(name, act) {
    await open();
    await pick(name);
    if (act) { await page.waitForSelector('#download:visible'); await act(); }
    await page.waitForSelector('#download:visible', { timeout: 30000 });
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    const buf = fs.readFileSync(await dl.path());
    const img = await page.evaluate(async b64 => {
      const blob = await (await fetch('data:image/jpeg;base64,' + b64)).blob();
      const bmp = await createImageBitmap(blob);
      const c = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
      c.drawImage(bmp, 0, 0);
      const px = (y, x = bmp.width / 2) => [...c.getImageData(x, y, 1, 1).data].slice(0, 3);
      return { w: bmp.width, h: bmp.height, top: px(10), bottom: px(bmp.height - 10), left: px(bmp.height / 2, 10), mid: px(bmp.height / 2) };
    }, buf.toString('base64'));
    return { ...img, bytes: buf.length, jpeg: buf[0] === 0xff && buf[1] === 0xd8, name: dl.suggestedFilename() };
  }
  const red = p => p[0] > 180 && p[2] < 60, blue = p => p[2] > 180 && p[0] < 60;

  const green = p => p[1] > 90 && p[0] < 60 && p[2] < 60;
  const tests = {
    async 'over 10 MB becomes a 2:3 JPEG under 2 MB'() {
      const r = await convert('big.jpg');
      assert(r.jpeg); assert.strictEqual(r.w * 3, r.h * 2);
      assert(r.bytes < 2_000_000, r.bytes); assert.strictEqual(r.name, 'big-4x6.jpg');
    },
    async 'sideways JPEG comes out upright'() {
      const r = await convert('side.jpg');
      assert.deepStrictEqual([r.w, r.h], [400, 600]);
      assert(red(r.top) && blue(r.bottom), JSON.stringify(r));
    },
    async 'sideways HEIC comes out upright'() {
      const r = await convert('side.heic');
      assert.deepStrictEqual([r.w, r.h], [400, 600]);
      assert(red(r.top) && blue(r.bottom), JSON.stringify(r));
    },
    async 'small image is cropped, not upscaled'() {
      const r = await convert('small.png');
      assert.deepStrictEqual([r.w, r.h], [300, 450]);
    },
    async 'non-photo shows an error'() {
      await page.goto('file://' + path.join(__dirname, 'index.html'));
      await page.setInputFiles('#file', path.join(fx, 'bad.txt'));
      await page.waitForFunction(() => /couldn't open/i.test(document.querySelector('#status').textContent), null, { timeout: 15000 });
      assert(!(await page.isVisible('#download')));
    },
    async 'landscape expands, cutting only 30%'() {
      const r = await convert('wide.jpg');
      assert.deepStrictEqual([r.w, r.h], [1120, 1680]);
      assert(green(r.left), 'blue edges should be cut ' + r.left);
      assert(r.top[1] > 40 && r.top[1] < r.mid[1], 'dim blurred fill ' + r.top);
      assert(await page.textContent('#status').then(t => t.includes('30% cut, blurred fill')));
    },
    async 'fill mode crops, slider moves the crop'() {
      const r = await convert('wide.jpg', async () => {
        await page.selectOption('#mode', 'crop');
        await page.waitForSelector('#download:visible');
        await page.fill('#pos', '0');
        await says('cut');
      });
      assert.deepStrictEqual([r.w, r.h], [600, 900]);
      assert(blue(r.left), r.left);
    },
    async 'keep-whole-photo mode cuts nothing'() {
      const r = await convert('wide.jpg', async () => { await page.selectOption('#mode', 'fit'); await says('0% cut'); });
      assert.deepStrictEqual([r.w, r.h], [1600, 2400]);
      assert(blue(r.left), r.left);
    },
    async 'rotate twice turns upside down'() {
      const r = await convert('side.jpg', async () => {
        for (let i = 0; i < 2; i++) { await page.click('#rotate'); await page.waitForSelector('#download:visible'); }
      });
      assert(blue(r.top) && red(r.bottom), JSON.stringify(r));
    },
    async 'mirrored HEIC is un-mirrored'() {
      const r = await convert('mirror.heic');
      assert(red(r.left), r.left);
    },
    async '48 MP photo is handled'() {
      const r = await convert('huge.jpg');
      assert(r.w <= 2400 && r.h <= 3600 && r.bytes < 2_000_000);
    },
    async 'dotfile keeps a name'() {
      assert.strictEqual((await convert('.photo')).name, 'photo-4x6.jpg');
    },
    async 'tiny and SVG files explain why'() {
      await open();
      await pick('tiny.png'); await says('too small');
      await pick('logo.svg'); await says('SVG');
    },
    async '15 uploads in one session'() {
      await open();
      for (let i = 0; i < 15; i++) {
        await pick(i % 2 ? 'side.heic' : 'big.jpg');
        await page.waitForSelector('#download:visible', { timeout: 30000 });
      }
    },
    async 'upload another replaces the photo'() {
      await convert('wide.jpg');
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#again')]);
      await chooser.setFiles(path.join(fx, 'side.jpg'));
      await says('400 × 600');
    },
    async 'AI fill: one upload, original kept, blur if it fails'() {
      const site = await browser.newPage();
      let calls = 0, fail = false, sent;
      const magenta = await site.evaluate(() => {
        const c = document.createElement('canvas'); c.width = 832; c.height = 1248;
        const x = c.getContext('2d'); x.fillStyle = '#f0f'; x.fillRect(0, 0, 832, 1248);
        return c.toDataURL('image/png').split(',')[1];
      });
      await site.route('https://app.test/**', route => {
        const file = new URL(route.request().url()).pathname.slice(1);
        if (file !== 'api/fill') return route.fulfill({ path: path.join(__dirname, file) });
        calls++; sent = route.request().postDataBuffer();
        return fail ? route.fulfill({ status: 502, body: '{}' }) : route.fulfill({ json: { image: magenta } });
      });
      const status = t => site.waitForFunction(t => document.querySelector('#status').textContent.includes(t), t);
      const top = () => site.evaluate(async () => {
        const i = document.querySelector('#preview'); await i.decode();
        const c = new OffscreenCanvas(i.naturalWidth, i.naturalHeight).getContext('2d'); c.drawImage(i, 0, 0);
        return [10, i.naturalHeight / 2].map(y => [...c.getImageData(i.naturalWidth / 2, y, 1, 1).data]);
      });
      await site.goto('https://app.test/index.html');
      await site.setInputFiles('#file', path.join(fx, 'wide.jpg'));
      await status('blurred fill');
      assert.strictEqual(calls, 0, 'nothing is uploaded unless AI is chosen');
      await site.selectOption('#mode', 'ai');
      await status('AI fill added');
      const [edge, middle] = await top();
      assert(edge[0] > 200 && edge[2] > 200, 'AI background ' + edge);
      assert(green(middle), 'original on top ' + middle);
      assert(sent.length < 500_000 && sent[0] === 0xff);
      await site.selectOption('#mode', 'auto'); await status('blurred fill');
      await site.selectOption('#mode', 'ai'); await status('AI fill added');
      assert.strictEqual(calls, 1, 'result is reused');
      const label = () => site.textContent('#aiOption');
      assert((await label()).includes('2 left'), await label());
      fail = true;
      await site.click('#rotate'); await site.click('#rotate');
      await status('used blur');
      await site.fill('#pos', '0');   // second failed model run, also counted
      await status('daily limit of 3');
      assert((await label()).includes('0 left'), await label());
      const before = calls;
      fail = false;
      await site.reload();
      await site.setInputFiles('#file', path.join(fx, 'wide.jpg'));
      await status('blurred fill');
      await site.selectOption('#mode', 'ai');
      await status('daily limit of 3');
      assert.strictEqual(calls, before, 'no request past the limit');
      await site.evaluate(() => localStorage.setItem('aiFills', '{"day":"2000-01-01","n":3}'));
      await site.reload();
      assert((await label()).includes('3 left'), 'new day resets');
      await site.close();
    },
    async 'no network requests'() { assert.deepStrictEqual(requests, []); },
  };
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(); console.log('PASS', name); }
    catch (e) { failed++; console.log('FAIL', name, '-', e.message.split('\n')[0]); }
  }
  if (errors.length) { failed++; console.log('page errors:', errors); }
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
