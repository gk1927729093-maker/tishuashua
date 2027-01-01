const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const {chromium}=require('playwright');
const [base,folder]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER});
 const p=await browser.newPage({viewport:{width:360,height:790},isMobile:true,hasTouch:true,locale:'zh-CN',reducedMotion:'reduce'});
 p.setDefaultTimeout(6000);
 const errors=[];p.on('pageerror',e=>errors.push(e.message));
 await p.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 const find=s=>p.locator(s).last(),click=s=>find(s).click(),act=a=>click('[data-act='+a+']'),op=a=>click('[data-photo='+a+']');
 const close=()=>click('.mask:last-child .sheet-head [data-act=dismiss]');
 const shot=async name=>{
   fs.mkdirSync(folder,{recursive:true});
   await p.setViewportSize({width:320,height:740});await p.waitForTimeout(80);
   assert(await find('.sheet-body').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
   await p.screenshot({path:path.join(folder,name+'.png')});
   await p.setViewportSize({width:390,height:840});
 };
 try{
   await p.setContent('<body style="padding:2rem"><h2>1. 看图选出圆形。</h2><h1>甲　○　乙　□</h1></body>');
   const file={name:'模拟试题.png',mimeType:'image/png',buffer:await p.screenshot()};
   await p.goto(base+'/#/import');await act('photos');await close();
   await act('photos');await find('input.album').setInputFiles([file,file]);
   await find('.photo-pages article:nth-child(2)').waitFor();
   await op('up');await op('role');await op('crop');await shot('crop');
   await find('input[type=range]').fill('12');await op('done');
   await p.locator('#keepPages').check();await shot('pages');
   await op('ai');await find('.mask:last-child [data-act=confirm]').waitFor();await close();
   await op('ai');await act('confirm');await find('[data-act=scanSource]').waitFor();
   await act('scanSource');await shot('match');await op('set');
   await act('chooseTarget');await p.fill('#newName','图文测试');await act('commit');
   await click('body[data-page=result] [data-to^="bank/"]');
   await click('.q-line');await act('media');
   await p.selectOption('#slot','A');await find('input.album').setInputFiles(file);
   await op('done');await find('.page-box img').waitFor();await close();
   await find('.inline-photo').waitFor();await close();
   await click('.quick-row [data-mode=order]');await find('.exercise .inline-photo img').waitFor();
   assert.equal(await p.locator('.exercise img.inline-photo,.exercise .inline-photo img').count(),1);
   await click('.inline-photo');await find('.large-page').waitFor();await close();
   assert.deepEqual(errors,[]);
   console.log('合成图片多选、页序与裁边、拒绝发送、确认识别、入库与选项图显示通过。');
 }catch(e){console.log((await p.locator('body').innerText()).slice(-510),errors);throw e;}
 finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
