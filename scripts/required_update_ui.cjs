// 由 required_update_test.py 启动。文件和请求均限制在临时目录和回环地址内。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const [mode, base, server, manifest, exam, next, currentVersion, nextVersion] = process.argv.slice(2);
assert(/^[1-9]\d*$/.test(next));
assert([currentVersion, nextVersion].every(v => /^\d+\.\d+\.\d+$/.test(v)));
assert(['online', 'offline', 'restore'].includes(mode));
assert([base, server].every(u => /^http:\/\/127\.0\.0\.1:\d+$/.test(u)));
assert(/^\d+$/.test(exam));
assert.equal(path.basename(manifest), 'release.json');
assert(path.basename(path.dirname(manifest)).startsWith('tss-required-'));
assert.equal(fs.realpathSync(manifest).toLowerCase(), path.resolve(manifest).toLowerCase());
const draft = 'The morning ferry set off at dawn.';

function setMinimum(minimum) {
  const release = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.equal(release.code, Number(next));
  assert.equal(release.version, nextVersion);
  release.min_code = minimum;
  const pending = manifest + '.writing';
  fs.writeFileSync(pending, JSON.stringify(release), {flag: 'wx'});
  fs.renameSync(pending, manifest);
}

async function smoke(browser) {
  const errors = [];
  const android = mode !== 'offline';
  const p = await browser.newPage({
    viewport: {width: 390, height: 844}, locale: 'zh-CN', deviceScaleFactor: 2,
    isMobile: android, hasTouch: android, colorScheme: android ? 'light' : 'dark',
    ...(android ? {userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile'} : {}),
  });
  p.setDefaultTimeout(15000);
  p.on('pageerror', e => errors.push(e.message));
  await p.route('**/*', route => {
    if (route.request().url().startsWith(base + '/')) return route.continue();
    errors.push('页面请求了隔离客户端之外的资源');
    return route.abort();
  });
  await p.addInitScript(seen => {
    // 既关闭普通提醒又记为已读，验证强制升级优先级。同时避免写系统剪贴板。
    localStorage.setItem('ts_updateAlerts', 'off');
    localStorage.setItem('ts_releaseSeen', seen);
    Object.defineProperty(navigator, 'clipboard', {
      value: {writeText: async text => { window.testDigest = text; }},
    });
    window.beforeLocks = 0;
    window.addEventListener('tsbeforelock', () => { window.beforeLocks++; });
  }, next);
  const lock = p.locator('#mandatoryUpdate');
  const download = lock.locator('.required-download');
  const retry = lock.locator('.required-retry');
  const url = server + '/releases/' + next + '/' + 'android.apk';
  const route = base + '/#/exam/' + exam;
  const response = () => p.waitForResponse(r => r.url() === base + '/api/update');

  async function locked() {
    await download.waitFor({state: 'visible'});
    assert.equal(await lock.count(), 1);
    assert.equal(await lock.getAttribute('data-code'), next);
    assert.equal(await download.getAttribute('href'), url);
    assert.equal(await lock.getAttribute('aria-modal'), 'true');
    const message = await lock.innerText();
    assert(message.includes(currentVersion) && message.includes(nextVersion));
    assert.doesNotMatch(await lock.innerText(), /稍后|取消更新|跳过更新/);
    assert.equal(await lock.locator('[data-act=dismiss],[data-act=ignoreUpdate]').count(), 0);
    assert.equal(await p.locator('#releaseNotice:visible').count(), 0);
    assert.equal(await p.evaluate(() => window.beforeLocks), 1);
    assert(await p.evaluate(() => document.querySelector('#shell').inert));
  }

  async function checkLayout(width, height, scheme) {
    await p.setViewportSize({width, height});
    await p.emulateMedia({colorScheme: scheme, reducedMotion: 'reduce'});
    await p.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const dims = await lock.evaluate(el => [
      innerWidth, el.clientWidth, el.scrollWidth,
      ...Array.from(el.querySelectorAll('.required-body,.required-foot'))
        .map(n => [n.clientWidth, n.scrollWidth]),
    ]);
    assert(Math.abs(dims[1] - width) < 2 && dims[2] <= dims[0] + 1 &&
      dims.slice(3).every(([w, full]) => full <= w + 1), '更新界面溢出 ' + JSON.stringify(dims));
    await download.click({trial: true});
    await retry.click({trial: true});
    if (process.env.TSS_CAPTURE_DIR && mode !== 'restore') {
      fs.mkdirSync(process.env.TSS_CAPTURE_DIR, {recursive: true});
      await p.screenshot({
        path: path.join(process.env.TSS_CAPTURE_DIR, 'required-' + mode + '-' + width + '.png'),
        animations: 'disabled',
      });
    }
  }

  try {
    const initial = response();
    await p.goto(route, {waitUntil: 'domcontentloaded'});
    const first = await initial;
    if (mode === 'online') {
      assert.equal((await first.json()).mandatory, false);
      const field = p.locator('.draft-translation textarea');
      await field.waitFor({state: 'visible'});
      assert.equal(await field.inputValue(), 'The ferry left at dawn.');
      assert.equal(await lock.count(), 0);
      const saved = p.waitForResponse(r => r.url() === base + '/api/exam/' + exam + '/answer');
      await field.fill(draft);
      assert.equal((await saved).status(), 200);
      setMinimum(Number(next));
      const checked = response();
      await p.evaluate(() => window.dispatchEvent(new Event('online')));
      assert.equal((await (await checked).json()).mandatory, true);
    } else if (mode === 'offline') {
      assert(!first.ok(), '隔离服务停机时更新检查应提示网络不可用');
    } else {
      assert.equal((await first.json()).mandatory, true);
    }
    await locked();
    if (mode === 'restore') {
      setMinimum(0);
      const checked = response();
      await retry.click();
      // 解除限制后页面会马上刷新，浏览器可能已回收旧文档的响应体。独立查询持久化状态。
      assert.equal((await checked).status(), 200);
      const status=await p.request.get(base+'/api/update/status');
      assert.equal(status.status(),200);
      assert.equal((await status.json()).mandatory,false);
      await lock.waitFor({state: 'detached'});
      await p.locator('#shell:not([inert])').waitFor({state: 'visible'});
      if (p.url() !== route) await p.goto(route, {waitUntil: 'domcontentloaded'});
      const field = p.locator('.draft-translation textarea');
      await field.waitFor({state: 'visible'});
      assert.equal(await field.inputValue(), draft);
      console.log('重试确认服务器已撤回限制，未交卷译文仍可编辑。');
    } else {
      if (mode === 'offline') {
        const checked = response();
        await retry.click();
        assert(!(await checked).ok());
        await p.waitForFunction(() => {
          const button = document.querySelector('#mandatoryUpdate .required-retry');
          return button && !button.disabled && document.querySelector('.required-status').textContent;
        });
        await locked();
      }
      await checkLayout(390, 844, android ? 'light' : 'dark');
      await checkLayout(320, 568, 'dark');
      await checkLayout(844, 390, 'light');
      await lock.locator('.required-copy').click();
      assert.equal(await p.evaluate(() => window.testDigest), 'a'.repeat(64));
      await p.keyboard.press('Escape');
      await p.keyboard.press('Tab');
      assert(await lock.evaluate(el => el.contains(document.activeElement)));
      await p.evaluate(() => {
        window.tssBack();
        location.hash = '#/banks';
      });
      await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await locked();
      await p.reload({waitUntil: 'domcontentloaded'});
      await locked();
      console.log(mode === 'online'
        ? '已读同版本、关闭普通提醒、考试中仍能强制更新，返回、路由与刷新不能关闭。'
        : '断网重启显示缓存中的版本、下载入口和校验值，重试失败继续限制使用。');
    }
    assert.deepEqual(errors, []);
  } finally {
    await p.close();
  }
}

(async () => {
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const browser = await chromium.launch({
    executablePath: process.env.TSS_BROWSER || (fs.existsSync(edge) ? edge : undefined),
    headless: true, args: ['--no-first-run', '--disable-background-networking'],
  });
  try { await smoke(browser); }
  finally { await browser.close(); }
})().catch(e => {console.error(e);process.exitCode = 1;});
