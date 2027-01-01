// 由 admin_studio_test.py --ui 拉起，只在临时回环服务上使用内存样例和随机测试凭据。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {chromium} = require('playwright');
const {base, owner, workbook} = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/admin\/$/);

async function checkStudio(browser) {
  const page = await browser.newPage({
    locale: 'zh-CN', colorScheme: 'light', reducedMotion: 'reduce',
    viewport: {width: 1366, height: 900}, serviceWorkers: 'block',
  });
  const issues = [];
  const capture = async name => {
    const out = process.env.TSS_CAPTURE_DIR;
    if (!out || await page.locator('input[type=password]').evaluateAll(nodes => nodes.some(node => node.value))) return;
    fs.mkdirSync(out, {recursive:true});
    await page.screenshot({path:require('node:path').join(out, 'studio-'+name+'.png'), animations:'disabled'});
  };
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => issues.push(e.message.slice(0, 150)));
  page.on('response', r => {
    if (r.status() >= 400 && !r.url().endsWith('/api/session')) {
      issues.push(new URL(r.url()).pathname + ' ' + r.status());
    }
  });
  await page.route('**/*', route => {
    if (route.request().url().startsWith(base)) return route.continue();
    issues.push('页面请求了回环后台之外的地址');
    return route.abort();
  });
  const find = selector => page.locator(selector);
  const field = key => find('[data-st-field="' + key + '"]');
  const action = key => find('[data-st="' + key + '"]').click();
  const tab = key => find('.st-tab[data-to="' + key + '"]').click();
  const visible = selector => find(selector).waitFor({state: 'visible'});
  const hidden = selector => find(selector).waitFor({state: 'hidden'});
  const confirm = async (password = false) => {
    await visible('#confirm[open]');
    assert.equal(await find('#confirm input[name=password]').count(), Number(password));
    if (password) await find('#confirm input[name=password]').fill(owner.password);
    await find('#confirm [type=submit]').click();
    await hidden('#confirm');
  };
  const upload = async (name, mimeType, buffer) => {
    const chooser = page.waitForEvent('filechooser');
    await action('file');
    await (await chooser).setFiles({name, mimeType, buffer});
    await visible('.st-edit[open]');
    assert.equal(await field('name').inputValue(), name.split('.')[0]);
  };
  const viewport = async (width, height, colorScheme) => {
    await page.setViewportSize({width, height});
    await page.emulateMedia({colorScheme});
    const overflow = await page.evaluate(() => {
      const selectors = ['html', '.st-start', '.st-catalog', '.st-modal', '.st-editor-head',
        '.st-editor-meta', '.st-summary', '.st-rail', '.st-content', '.st-quick', '.st-current',
        '.st-editor-foot', '.st-preview', '.st-questions', '.st-paste', '.st-history'];
      return Array.from(document.querySelectorAll(selectors.join(',')))
        .filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 3)
        .map(el => el.className + ' ' + el.clientWidth + '/' + el.scrollWidth);
    });
    assert.deepEqual(overflow, [], width + 'px 布局溢出 ' + overflow.join(', '));
    assert.deepEqual(issues, []);
  };

  try {
    await page.goto(base);
    await find('#sign-in [name=username]').fill(owner.username);
    await find('#sign-in [name=password]').fill(owner.password);
    await find('#sign-in [type=submit]').click();
    await find('.kpi').first().waitFor({state: 'visible'});
    await find('#rail [data-route=studio]').click();
    await visible('.st-drop');
    await capture('start');
    await viewport(320, 650, 'light');
    await upload('基础题.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      Buffer.from(workbook, 'base64'));
    assert.equal(await field('stem').inputValue(), '栈是后进先出。');
    assert.equal(await field('answer').inputValue(), '对');
    await viewport(390, 844, 'dark');
    await action('show-index');
    await visible('.st-rail');
    await capture('mobile');
    await action('choose');
    await action('close');
    await visible('#confirm[open]');
    await page.keyboard.press('Escape');
    assert.equal(await field('answer').inputValue(), '对');
    await action('close');
    await confirm();
    await hidden('.st-edit');
    await action('paste');
    await find('#st-paste').fill('1. 栈的特点是后进先出。\n答案：对');
    await action('parse');
    await visible('.st-edit');
    assert.equal(await field('qtype').inputValue(), 'judge');
    await action('close');
    await confirm();
    await hidden('.st-edit');
    console.log('浏览器已验证 XLSX 导入、粘贴识别、手机目录与放弃编辑确认。');

    await viewport(1366, 900, 'light');
    const csv = ['题型,题干,答案,章节', ...Array.from({length: 52}, (_, i) =>
      '判断,' + i + ' 加一等于 ' + (i + 1) + '。,' + (i === 51 ? '' : '对') + ',原章节')];
    await upload('计算练习.csv', 'text/csv', Buffer.from(csv.join('\n')));
    await visible('.st-error:text("待修正 1")');
    assert.equal(await find('.st-q-line').count(), 50);
    await capture('edit');
    await find('[data-st-mark="0"]').click();
    await action('page-next');
    await find('[data-st-mark="51"]').click();
    await action('batch');
    await visible('.st-small h2:text("批量修改 2 题")');
    await field('bulkValue').fill('跨页修改');
    await capture('batch');
    await action('bulk-apply');
    await field('chapterFilter').selectOption('#跨页修改');
    await visible('[data-st-mark="0"]');
    await visible('[data-st-mark="51"]');
    assert.equal(await find('.st-q-line').count(), 2);
    await find('[data-st-mark=all]').click();
    await action('batch');
    await field('bulkKey').selectOption('difficulty');
    await field('bulkValue').selectOption('4');
    await action('bulk-apply');
    await action('publish');
    await visible('.st-feedback.bad:text("仍有 1 题需要修正")');
    assert.equal(await find('#confirm[open]').count(), 0);
    assert.match(await find('[data-st-at]').innerText(), /第 52 题/);
    assert.equal(await field('answer').inputValue(), '');
    await field('answer').fill('对');
    await action('check');
    await visible('.st-error:text("待修正 0")');
    await find('.st-chip[data-key=all]').click();
    await action('save');
    await visible('[data-st-status]:text("草稿已保存")');
    await action('close');
    await visible('[data-st=open]');
    await action('open');
    await visible('.st-edit');
    assert.equal(await field('chapter').inputValue(), '跨页修改');
    assert.equal(await field('difficulty').inputValue(), '4');
    await action('next');
    assert.equal(await field('chapter').inputValue(), '原章节');
    assert.equal(await field('difficulty').inputValue(), '3');
    await action('page-next');
    await find('[data-st=choose][data-row="51"]').click();
    assert.equal(await field('chapter').inputValue(), '跨页修改');
    assert.equal(await field('difficulty').inputValue(), '4');
    assert.equal(await field('answer').inputValue(), '对');
    await viewport(768, 1024, 'light');
    await viewport(320, 650, 'dark');
    await action('preview');
    await visible('.st-preview h3:text("51 加一等于 52。")');
    await viewport(390, 844, 'light');
    console.log('已验证跨页勾选、按章节全选、批量改难度、缺答拦截、保存重开与未选题保留。');

    await action('publish');
    await confirm(true);
    await visible('.st-info p:text("第 1 版")');
    await tab('drafts');
    await action('trash');
    await confirm();
    await visible('.st-blank strong:text("还没有保存的草稿")');
    await tab('banks');
    await visible('.st-info .badge:text("已发布")');
    await tab('removed');
    await action('restore');
    await confirm();
    await visible('.st-blank strong:text("回收站为空")');
    await tab('drafts');
    await action('open');
    await visible('.st-edit');
    assert.equal(await field('chapter').inputValue(), '跨页修改');
    await field('stem').fill('第一题修订内容');
    await action('publish');
    await confirm(true);
    await visible('.st-info p:text("第 2 版")');
    await action('history');
    await visible('[data-st=revision]');
    await capture('history');
    await action('revision');
    await visible('.st-preview h3:text("0 加一等于 1。")');
    assert.equal(await find('[data-st=save]').count(), 0);
    await action('revert');
    await confirm(true);
    await visible('.st-info p:text("第 3 版")');
    await action('edit-bank');
    await visible('.st-edit');
    assert.equal(await field('stem').inputValue(), '0 加一等于 1。');
    await action('close');
    await hidden('.st-edit');
    await action('withdraw');
    await confirm(true);
    await visible('.st-info .badge:text("私有")');
    await viewport(1366, 900, 'dark');
    assert.deepEqual(issues, []);
    console.log('已验证发布、回收和恢复草稿、修订重发、历史预览、恢复为新版、撤下转私有。');
  } catch (error) {
    console.error('工作台验收未通过', issues, await find('.st-feedback,.input-error,.toast').allTextContents());
    throw error;
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch({executablePath: process.env.TSS_BROWSER || undefined,
    headless: true, args: ['--disable-background-networking']});
  try { await checkStudio(browser); } finally { await browser.close(); }
})().catch(error => {
  console.error(String(error.stack || error).replaceAll(owner.password, '***').slice(0, 1200));
  process.exitCode = 1;
});
