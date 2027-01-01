// 配合隔离的合成题库运行。所有作答均从页面按钮提交，不修改应用内部状态。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const [base, bank, blankBank, exam, earlyBank, shots] = process.argv.slice(2);
assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).origin === base, '只允许本机临时端口');
assert.ok([bank, blankBank, exam, earlyBank].every(x => /^[1-9]\d*$/.test(x)), '请指定三个临时题库和白卷考试 ID');
assert.equal(new Set([bank, blankBank, earlyBank]).size, 3);
const total = 1834, wrong = 184;

async function main() {
  const browser = await chromium.launch({
    executablePath:process.env.TSS_BROWSER, headless:true,
    args:['--no-first-run','--disable-background-networking'],
  });
  try {
    const ctx = await browser.newContext({
      viewport:{width:405,height:876}, isMobile:true, hasTouch:true, locale:'zh-CN',
      colorScheme:'light', reducedMotion:'reduce', serviceWorkers:'block',
    });
    let blocked = 0, submissions = 0, hold = false, signalReady, release;
    const ready = new Promise(resolve => { signalReady = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const errors = [];
    // 默认中止。包括升级检查、公告和云同步在内的请求均不能发给真实后端。
    await ctx.route('**/*', async r => {
      const req = r.request(), url = new URL(req.url()), p = url.pathname;
      const read = req.method() === 'GET' && (
        p === '/' || p === '/favicon.svg' || /^\/static\/[\w.-]+$/.test(p) ||
        /^\/api\/(?:health|update\/status|settings\/cloud|stats|banks|exams|wrong)$/.test(p) ||
        [bank, blankBank, earlyBank].some(id => p === '/api/banks/'+id || p === '/api/banks/'+id+'/questions') ||
        /^\/api\/exam\/(?:options|\d+)$/.test(p)
      );
      const practice = req.method() === 'POST' && /^\/api\/practice\/(?:start|answer)$/.test(p);
      const writing = req.method() === 'POST' && /^\/api\/exam\/(?:start|\d+\/(?:answer|submit))$/.test(p);
      if (url.origin !== base || !(read || practice || writing)) {
        blocked++;
        return r.abort();
      }
      if (p === '/api/practice/answer') {
        submissions++;
        if (hold) {
          // 只延迟本地已完成写入的回包，不修改内容。
          const response = await r.fetch({maxRedirects:0});
          signalReady(await response.json());
          await gate;
          return r.fulfill({response});
        }
      }
      return r.continue();
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', e => errors.push(e.message));
    const view = page.locator('#view:not([inert])');
    const act = name => view.locator('[data-act="'+name+'"]').click();
    const visit = async (route, selector) => {
      await page.goto(base+'/#/'+route);
      await page.locator('body[data-page="'+route.split('/')[0]+'"] #view:not([inert]) '+selector).first().waitFor();
    };
    const capture = async name => {
      if (!shots) return;
      fs.mkdirSync(shots, {recursive:true});
      fs.writeFileSync(path.join(shots, name+'.png'), await page.screenshot({animations:'disabled'}), {flag:'wx'});
    };
    const practice = async (count, label, id) => {
      await view.locator('.study-progress button').waitFor();
      assert.equal(await view.locator('.study-header h1').innerText(), label);
      assert.equal((await view.locator('.study-progress button').innerText()).replace(/\s/g,''), '1/'+count);
      assert.equal(await view.locator('#answeredCount').innerText(), '已答 0');
      assert.equal(lastStart.bank_id, Number(id));
      assert.equal(lastStart.mode, label === '错题回顾' ? 'order' : 'wrong');
      if (label === '错题回顾') assert.equal(new Set(lastStart.question_ids).size, count);
    };
    let lastStart;
    page.on('request', req => {
      if (req.url() === base+'/api/practice/start') lastStart = req.postDataJSON();
    });
    // “错题本”每次只渲染 30 张卡片。核对入口总数和当前可见批次的每一张卡片。
    const checkCards = async streak => {
      await visit('wrong/active/'+bank, '.wrong-card');
      const button = view.locator('[data-act=start][data-mode=wrong]');
      assert.equal(await button.innerText(), '重练错题 · '+wrong+' 题');
      const cards = await view.locator('.wrong-card').allTextContents();
      assert.equal(cards.length, 30);
      for (const text of cards) {
        assert.match(text, /合成练习第\d+题/);
        assert.ok(text.includes('错 1 次') && text.includes('连对 '+streak+' / 3'));
      }
      console.log('错题本', {active:wrong, rendered:cards.length, historicalErrors:1, streak});
    };
    // 通过 DOM 事件逐题选择、提交并等到本题的判分反馈，再点击“下一题”。
    const answer = plans => page.evaluate(async plans => {
      const get = sel => document.querySelector('#study '+sel);
      const click = sel => {
        const el = get(sel);
        if (!el || el.disabled) throw Error('按钮不可用 '+sel);
        el.click();
      };
      const counts = [0,0,0,0], seen = new Set();
      for (const [i, plan] of plans.entries()) {
        const match = get('.stem')?.textContent.match(/^合成练习第(\d+)题/);
        if (!match) throw Error('非隔离合成题，停止提交');
        const n = Number(match[1]), kind = (n-1)%4;
        if (n<1 || n>1834 || (n-1)%40>=4 || seen.has(n)) throw Error('重练范围或题目去重异常');
        seen.add(n);
        counts[kind]++;
        const value = (plan === 'wrong' ? ['B','B','错','9'] : ['A','A,C','对','7'])[kind];
        if (kind === 3) {
          const input = get('input.blank');
          input.value = value;
          input.dispatchEvent(new Event('input', {bubbles:true}));
        } else {
          for (const key of value.split(',')) click('[data-act=pick][data-key="'+key+'"]');
        }
        if (plan === 'draft') continue;
        click('[data-act=grade]');
        const limit = performance.now()+15000;
        while (!get('.feedback')) {
          if (performance.now() > limit) throw Error('等待第 '+n+' 题判分超时');
          await new Promise(resolve => setTimeout(resolve, 8));
        }
        const correct = plan === 'right';
        if (!get(correct ? '.feedback.correct' : '.feedback.incorrect') ||
            get('.verdict h3')?.textContent !== (correct ? '回答正确' : '回答错误')) {
          throw Error('第 '+n+' 题判分不符');
        }
        if (i+1 < plans.length) click('[data-act=move][data-by="1"]');
      }
      return {counts, first:[...seen][0]};
    }, plans);
    const endWithDraft = async (n, kinds, size=wrong) => {
      await view.locator('.study-progress [data-act=sheet]').click();
      const sheet = page.locator('.study-sheet');
      const summary = await sheet.locator('.study-sheet-summary b').innerText();
      assert.equal(summary, '已答 '+n+' / '+size);
      for (const [i, kind] of kinds.entries()) {
        const cell = sheet.locator('.cell[data-index="'+i+'"]');
        assert.ok((await cell.getAttribute('aria-label')).includes(kind));
      }
      await sheet.locator('[data-act=finish]').click();
      const dialog = page.locator('.sheet[aria-label="结束本轮练习？"]');
      assert.ok((await dialog.innerText()).includes('本轮已答 '+n+' 题，还有 '+(size-n)+' 题未作答'));
      await dialog.locator('[data-act=confirm]').click();
    };
    const summary = async (n, right, pct) => {
      await view.locator('.score-card').waitFor();
      assert.equal(await view.locator('h1').innerText(), '练习小结');
      const scores = await view.locator('.score-card .metric strong').allTextContents();
      assert.deepEqual(scores.slice(0,2), [String(n),String(right)]);
      assert.equal(await view.locator('.score-ring strong').innerText(), String(pct));
      const retry = view.locator('[data-act=retryWrong]');
      if (n !== right) assert.equal(await retry.innerText(), '重练本轮错题 · '+(n-right)+' 题');
      else assert.equal(await retry.count(), 0);
      console.log('练习小结', {submitted:n, correct:right, percent:pct, retry:n-right, submissions});
    };
    const finishLast = () => view.locator('[data-act=move][data-by="1"]').click();

    await visit('home', '[data-mode=wrong]');
    await view.locator('[data-act=quick][data-mode=wrong]').click();
    await practice(total+wrong, '错题重练', 0);
    console.log('首页跨库重练', total+wrong);
    await act('leaveStudy');
    await visit('bank/'+bank, '.bank-overview');
    await view.locator('[data-act=quick][data-mode=wrong]').click();
    await practice(wrong, '错题重练', bank);
    console.log('题库详情重练', wrong);
    await act('leaveStudy');
    await checkCards(0);
    await view.locator('[data-act=start][data-mode=wrong]').click();
    await practice(wrong, '错题重练', bank);
    await answer(['draft']);
    await endWithDraft(0, ['已有答案，未提交','未答']);
    await summary(0, 0, 0);
    assert.equal(submissions, 0);
    await capture('01-zero-submitted');

    await act('again');
    await practice(wrong, '错题重练', bank);
    const {counts} = await answer(Array(wrong).fill('right'));
    assert.deepEqual(counts, [46,46,46,46]);
    await finishLast();
    await summary(wrong, wrong, 100);
    assert.equal(submissions, wrong);
    console.log('四类全对题数', counts);
    await capture('02-all-correct');
    await checkCards(1);
    await capture('03-history-streak');

    await view.locator('[data-act=start][data-mode=wrong]').click();
    await practice(wrong, '错题重练', bank);
    const mixed = await answer(['wrong','right','draft']);
    await endWithDraft(2, ['答错','答对','已有答案，未提交','未答']);
    await summary(2, 1, 50);
    await act('retryWrong');
    await practice(1, '错题回顾', bank);
    assert.equal((await answer(['right'])).first, mixed.first);
    await finishLast();
    await summary(1, 1, 100);
    assert.equal(submissions, wrong+3);

    await visit('report/'+exam, '.score-card');
    assert.equal(await view.locator('.score-ring strong').innerText(), '0');
    assert.deepEqual((await view.locator('.score-card .metric strong').allTextContents()).slice(0,2), ['0/'+total,'0%']);
    assert.equal(await view.locator('.review-detail').count(), total);
    assert.equal(await view.getByText('错题回顾（'+total+'）',{exact:true}).count(), 1);
    await act('retryWrong');
    await practice(total, '错题回顾', blankBank);
    console.log('白卷报告与重练', {score:0, correct:0, total, retry:total});

    // 对比“继续练习”的旧判分和新开重练。人为延迟第二题回包，检查小结是否漏计。
    assert.match(await view.locator('.stem').innerText(), /^合成白卷第1题/);
    await view.locator('[data-key=B]').click();
    await act('grade');
    await view.locator('.feedback.incorrect').waitFor();
    await act('leaveStudy');
    await view.locator('.bank-overview').waitFor();
    await page.reload();
    await act('resumePractice');
    await view.locator('.feedback.incorrect').waitFor();
    assert.equal(await view.locator('#answeredCount').innerText(), '已答 1');
    assert.equal(submissions, wrong+4);
    console.log('重新载入后继续练习显示原来答错的第1题，没有新增判分');
    await finishLast();
    assert.match(await view.locator('.stem').innerText(), /^合成白卷第2题/);
    await view.locator('[data-key=A]').click();
    await view.locator('[data-key=C]').click();
    hold = true;
    await act('grade');
    const result = await ready;
    assert.equal(result.is_correct, true);
    await endWithDraft(1, ['答错','已有答案，未提交'], total);
    await summary(1, 0, 0);
    const final = page.waitForResponse(base+'/api/practice/answer');
    release();
    assert.equal((await (await final).json()).is_correct, true);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await summary(1, 0, 0);
    assert.equal(submissions, wrong+5);
    console.log('延迟回包时已提前结束，页面仍为 0/1，实际已提交 2 题，其中第 2 题判对');

    // 在新库从界面选择“全部”，只做前 100 题，然后提前交卷。
    await visit('bank/'+earlyBank, '.bank-overview');
    assert.match(await view.locator('.bank-overview').innerText(), /合成提前交卷/);
    await view.locator('[data-act=quick][data-mode=exam]').click();
    await page.locator('#runCounts [data-value="0"]').click();
    assert.match(await page.locator('#runNote').innerText(), /1834/);
    await page.locator('[data-act=beginQuick]').click();
    await view.locator('#countdown').waitFor();
    await page.evaluate(() => {
      const get = sel => document.querySelector('#study '+sel);
      for (let i=0; i<100; i++) {
        const match = get('.stem').textContent.match(/^合成提前交卷第(\d+)题/);
        if (!match) throw Error('只允许模拟题');
        const kind = (Number(match[1])-1)%4;
        const value = (i < 88 ? ['A','A,C','对','7'] : ['B','B','错','9'])[kind];
        if (kind===3) {
          const input=get('input.blank');
          input.value=value;
          input.dispatchEvent(new Event('input', {bubbles:true}));
        } else {
          for(const k of value.split(',')) get('[data-key="'+k+'"]').click();
        }
        get('[data-act=move][data-by="1"]').click();
      }
    });
    assert.equal(await view.locator('#answeredCount').innerText(), '已答 100');
    await view.locator('.study-header [data-act=turnIn]').click();
    const prompt = page.locator('.sheet[aria-label="确认交卷？"]');
    assert.match(await prompt.innerText(), /已答 100 题，.*1734 题未完成。未答的题会记为错题/);
    await capture('04-submit-warning');
    const response = page.waitForResponse(r => /\/api\/exam\/\d+\/submit$/.test(r.url()));
    await prompt.locator('[data-act=confirm]').click();
    const report = await (await response).json();
    assert.deepEqual([report.correct_count,report.total,report.score,report.wrong_ids.length],[88,1834,4.8,1746]);
    assert.equal(report.wrong_list.filter(q => q.user_answer==='').length,1734);
    await view.locator('.score-card').waitFor();
    assert.equal(await view.locator('.score-ring strong').innerText(), '4.8');
    assert.equal(await view.locator('.review-detail').count(), 1746);
    assert.equal(await view.locator('[data-act=retryWrong]').innerText(), '重练本场错题');
    await capture('05-early-report');
    await act('retryWrong');
    await practice(1746, '错题回顾', earlyBank);
    console.log('从页面选全库提前交卷，已答 100，对 88，错 12，漏答 1734，本场重练 1746');
    assert.deepEqual(errors, []);
    console.log('页面回归通过', {submissions, blocked});
  } finally {
    await browser.close();
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
