// 仅用于临时实例。以浏览器操作合成试卷，不改页面内部状态或接口返回值。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const [base, bank, blankExam, shots] = process.argv.slice(2);
assert.ok(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(base) && new URL(base).origin === base, '只允许本机临时端口');
assert.ok([bank, blankExam].every(id => /^[1-9]\d*$/.test(id)), '需要临时题库和白卷考试 ID');
const total = 1834;

// 题目顺序由组卷决定。每道题先校验合成题干和序号，再从界面选择或输入答案。
function answerOnPage({ count, correct }) {
  const get = selector => document.querySelector('#study ' + selector);
  const used = new Set();
  for (let i = 0; i < count; i++) {
    const match = get('.stem')?.textContent.match(/^合成提前交卷第(\d+)题/);
    const n = Number(match?.[1]);
    if (!(n >= 1 && n <= 1834) || used.has(n)) throw Error('题库或练习范围不符合测试条件');
    used.add(n);
    const kind = (n - 1) % 4;
    const value = (i < correct ? ['A', 'A,C', '对', '7'] : ['B', 'B', '错', '9'])[kind];
    if (kind === 3) {
      const input = get('input.blank');
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      for (const key of value.split(',')) get('[data-act=pick][data-key="' + key + '"]').click();
    }
    if (i + 1 < count) get('[data-act=move][data-by="1"]').click();
  }
}

async function main() {
  if (shots) {
    fs.mkdirSync(path.dirname(path.resolve(shots)), { recursive: true });
    fs.mkdirSync(shots); // 只接受新目录，避免覆盖此前的截图。
  }
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.TSS_BROWSER,
    args: ['--no-first-run', '--disable-background-networking'],
  });
  let notify, release;
  const pending = new Promise(resolve => { notify = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  try {
    const ctx = await browser.newContext({
      viewport: { width: 405, height: 876 }, isMobile: true, hasTouch: true, locale: 'zh-CN',
      colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block',
    });
    let blocked = 0, submissions = 0, exam = 0, retryId = 0, expectedStart;
    const errors = [];
    await ctx.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), p = url.pathname;
      const deny = () => { blocked++; return route.abort(); };
      if (url.origin !== base) return deny();
      if (req.method() === 'GET' && (
        p === '/' || p === '/favicon.svg' || /^\/static\/[\w.-]+$/.test(p) ||
        /^\/api\/(?:health|update\/status|settings\/cloud|stats|banks|exams|wrong)$/.test(p) ||
        p === '/api/banks/' + bank || p === '/api/banks/' + bank + '/questions' ||
        /^\/api\/exam\/(?:options|\d+)$/.test(p)
      )) return route.continue();
      // 禁止访问在线更新、公告、账号和同步接口。只放行这套题的指定考试和指定重练。
      if (req.method() !== 'POST') return deny();
      if (p === '/api/exam/start' && !exam && req.postDataJSON().bank_id === Number(bank) &&
          req.postDataJSON().count === 0) return route.continue();
      if (exam && (p === '/api/exam/' + exam + '/answer' || p === '/api/exam/' + exam + '/submit')) {
        return route.continue();
      }
      if (p === '/api/practice/start' && expectedStart && req.postDataJSON().bank_id === expectedStart) {
        return route.continue();
      }
      if (p !== '/api/practice/answer' || !retryId || req.postDataJSON().question_id !== retryId) return deny();
      if (++submissions !== 1) return deny();
      const response = await route.fetch({ maxRedirects: 0, timeout: 15000 });
      notify(await response.json());
      await gate; // 本地已写入，暂不向页面传递判分结果。
      return route.fulfill({ response });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', err => errors.push(err.message));
    const view = page.locator('#view:not([inert])');
    const act = name => view.locator('[data-act="' + name + '"]').click();
    const visit = async (route, selector) => {
      await page.goto(base + '/#/' + route);
      await page.locator('body[data-page="' + route.split('/')[0] + '"] #view:not([inert]) ' + selector).waitFor();
    };
    const capture = async name => {
      if (shots) fs.writeFileSync(path.join(shots, name + '.png'),
        await page.screenshot({ animations: 'disabled' }), { flag: 'wx' });
    };
    const verifyReport = async blank => {
      const card = view.locator('.exam-score');
      await card.waitFor();
      assert.equal(await card.locator('.score-ring strong').innerText(), blank ? '0' : '4.8');
      assert.deepEqual((await card.locator('.metric span').allTextContents()).slice(0, 4),
        ['答对', '答错', '未完成', '已作答正确率']);
      assert.deepEqual((await card.locator('.metric strong').allTextContents()).slice(0, 4),
        blank ? ['0', '0', '1834', '—'] : ['88', '12', '1734', '88%']);
      assert.match(await card.locator('.score-note').innerText(),
        blank ? /全卷 1834 题.*尚无已判分的题目.*不加入错题本/ : /全卷 1834 题.*已判分的 100 题.*不加入错题本/);
      assert.doesNotMatch(await view.innerText(), /全部答对/);
      assert.equal(await view.locator('.review-detail').count(), blank ? 0 : 12);
      assert.equal(await view.locator('[data-act=retryWrong]').count(), blank ? 0 : 1);
      assert.equal(await view.locator('[data-act=retryUnanswered]').innerText(), '补练未完成题目');
    };
    const practice = async (action, bankId, ids, makeup) => {
      expectedStart = bankId;
      const start = page.waitForResponse(base + '/api/practice/start');
      await act(action);
      const response = await start, body = response.request().postDataJSON(), data = await response.json();
      expectedStart = 0;
      assert.equal(body.mode, 'order');
      assert.equal(data.bank_id, bankId);
      assert.deepEqual(body.question_ids, ids);
      assert.deepEqual(data.questions.map(q => q.id).sort(), [...ids].sort());
      if (makeup) assert.equal(body.review, 'unfinished');
      await view.locator('.study-progress [data-act=sheet]').waitFor();
      assert.equal(await view.locator('.study-header h1').innerText(), makeup ? '补练未完成题目' : '错题回顾');
      assert.equal((await view.locator('.study-progress [data-act=sheet]').innerText()).replace(/\s/g, ''), '1/' + ids.length);
      assert.equal(await view.locator('#answeredCount').innerText(), '已答 0');
      return data.questions[0].id;
    };
    const finish = async n => {
      await view.locator('.study-progress [data-act=sheet]').click();
      const sheet = page.locator('.study-sheet');
      assert.equal(await sheet.locator('.study-sheet-summary b').innerText(), '已答 ' + n + ' / 12');
      await sheet.locator('[data-act=finish]').click();
      const confirm = page.locator('.sheet[aria-label="结束本轮练习？"]');
      const text = await confirm.innerText();
      assert.ok(text.includes('本轮已答 ' + n + ' 题，还有 ' + (12 - n) + ' 题未提交'));
      if (!n) assert.match(text, /1 题已填写答案/);
      await confirm.locator('[data-act=confirm]').click();
      await view.locator('.score-card').waitFor();
      assert.equal(await view.locator('h1').innerText(), '练习小结');
      assert.deepEqual((await view.locator('.metric strong').allTextContents()).slice(0, 2), [String(n), String(n)]);
      assert.equal(await view.locator('.score-ring strong').innerText(), n ? '100' : '暂无成绩');
      assert.equal(await view.locator('[data-act=retryWrong]').count(), 0);
    };

    const blankResponse = page.waitForResponse(base + '/api/exam/' + blankExam);
    await visit('report/' + blankExam, '.exam-score');
    const blank = await (await blankResponse).json();
    assert.ok(blank.bank_id !== Number(bank) && blank.bank_name.startsWith('合成'));
    assert.equal(blank.report.unanswered_ids.length, total);
    assert.equal(blank.report.wrong_ids.length, 0);
    await verifyReport(true);
    await capture('01-blank-report');
    await practice('retryUnanswered', blank.bank_id, blank.report.unanswered_ids, true);
    console.log('白卷无错题，只有 1834 题补练入口。');

    await visit('bank/' + bank, '.bank-overview');
    assert.match(await view.locator('.bank-overview').innerText(), /合成提前交卷/);
    await view.locator('[data-act=quick][data-mode=exam]').click();
    await page.locator('#runCounts [data-value="0"]').click();
    assert.match(await page.locator('#runNote').innerText(), /1834/);
    const opened = page.waitForResponse(base + '/api/exam/start');
    await page.locator('[data-act=beginQuick]').click();
    const plan = await (await opened).json();
    assert.equal(plan.total, total);
    exam = plan.exam_id;
    await view.locator('#countdown').waitFor();
    await page.evaluate(answerOnPage, { count: 100, correct: 88 });
    assert.equal(await view.locator('#answeredCount').innerText(), '已答 100');
    await view.locator('.study-header [data-act=turnIn]').click();
    const confirm = page.locator('.sheet[aria-label="确认交卷？"]');
    assert.match(await confirm.innerText(), /已答 100 题，还有 1734 题未完成。未完成的题目得 0 分，不加入错题本，交卷后可补练/);
    await capture('02-confirm');
    const submitted = page.waitForResponse(base + '/api/exam/' + exam + '/submit');
    await confirm.locator('[data-act=confirm]').click();
    const report = await (await submitted).json();
    assert.deepEqual([report.total, report.graded_count, report.correct_count, report.score, report.accuracy],
      [total, 100, 88, 4.8, 88]);
    assert.deepEqual([report.wrong_ids.length, report.unanswered_ids.length, report.incomplete_ids.length], [12, 1734, 0]);
    assert.equal(new Set([...report.wrong_ids, ...report.unanswered_ids]).size, total - 88);
    await verifyReport(false);
    await capture('03-early-report');
    await practice('retryUnanswered', Number(bank), report.unanswered_ids, true);
    await capture('04-makeup');
    await visit('report/' + exam, '.exam-score');
    const first = await practice('retryWrong', Number(bank), report.wrong_ids, false);
    await page.evaluate(answerOnPage, { count: 1, correct: 1 });
    await finish(0);
    assert.equal(submissions, 0);
    await capture('05-no-submission');
    console.log('提前交卷得 4.8 分，已作答正确率 88%，真错 12 题，补练 1734 题。只填草稿显示暂无成绩。');

    retryId = await practice('again', Number(bank), report.wrong_ids, false);
    assert.equal(retryId, first);
    await page.evaluate(answerOnPage, { count: 1, correct: 1 });
    await act('grade');
    let timer;
    try {
      const result = await Promise.race([pending, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('未收到本机判分结果')), 20000);
      })]);
      assert.equal(result.is_correct, true);
      assert.equal(result.correct_streak, 1);
      await view.locator('.study-progress [data-act=sheet]').click();
      await page.locator('#toast.show').filter({ hasText: '正在判分，请稍候' }).waitFor();
      assert.equal(await page.locator('.study-sheet, [data-act=finish], .score-card').count(), 0);
      assert.ok(await view.locator('[data-act=grade]').isDisabled());
      await capture('06-grading');
    } finally {
      clearTimeout(timer);
      release();
    }
    await view.locator('.feedback.correct').waitFor();
    await finish(1);
    await capture('07-counted');
    assert.equal(submissions, 1);
    assert.deepEqual(errors, []);
    console.log('判分期间无法提前结束，回包后练习小结为 1/1。', { exam, submissions, blocked });
  } finally {
    release();
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
