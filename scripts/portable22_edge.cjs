// 两个全新的浏览器上下文，实际下载再读取 .tssbackup，禁止访问回环以外的地址。
const assert=require('node:assert/strict'),{chromium}=require('playwright'),fs=require('node:fs');
const [src,dest,out]=process.argv.slice(2);
async function run(){
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER,headless:true});
  try{
    for(const base of [src,dest]){
      assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
      const page=await browser.newPage({acceptDownloads:true,viewport:{width:360,height:760},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
      page.setDefaultTimeout(5500);
      const failures=[];
      page.on('pageerror',err=>failures.push(err.message));
      await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
      const act=name=>page.locator('[data-act="'+name+'"]').last().click();
      await page.goto(base+'/#/me');
      try{
        await act('portable');
        if(base===src){
          await act('portableExport');
          const download=page.waitForEvent('download');
          await act('audioReady');
          const file=await download;
          assert.match(file.suggestedFilename(),/\.tssbackup$/);
          await file.saveAs(out);
          assert.equal(fs.readFileSync(out).subarray(0,4).toString(),'TSS2');
        }else{
          await page.locator('#portableFile').setInputFiles(out);
          await act('portableRestore');
          const restored=page.waitForResponse(r=>r.url().endsWith('/api/portable/restore'));
          await act('confirm');
          const result=await (await restored).json();
          assert.equal(result.stats.added_banks,1);
          assert.equal(result.stats.records,1);
          await page.getByText('已恢复可匹配的资料',{exact:false}).last().waitFor();
        }
        assert.deepEqual(failures,[]);
      }catch(e){console.error(failures,(await page.locator('body').innerText()).slice(-350));throw e;}
      await page.close();
    }
  }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
