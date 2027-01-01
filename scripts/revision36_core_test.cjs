// 使用确定性样本检查极端排程、整篇阅读和本机文本分析，不连接任何外部服务。
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const moduleFor=name=>import('data:text/javascript;base64,'+fs.readFileSync(path.join(__dirname,'../static',name+'.js')).toString('base64'));
(async()=>{
  const {workload,project,outline,lastSheet,alternatives,topicKey}=await moduleFor('revision-core');
  const {checkWords,evidence,sentences}=await moduleFor('english-core');
  const {allocate,dayKey}=await moduleFor('season-core');
  assert.equal(topicKey('知识点：ＷＯＲＤ'),topicKey('word'));
  assert.notEqual(topicKey('C++'),topicKey('C#'));
  assert.notEqual(topicKey('考点一'),topicKey('一'));
  assert.equal(topicKey('知识点合并'), '知识点合并');
  const q={units:[[1,2,3],[4],[5],[6],[7]],done:[3,5,6,7],today:[],due:[6],wrong:{6:3},doubt:[5],seconds:10,
    kinds:{1:'reading',2:'reading',3:'reading'},by_type:{reading:30}};
  const work=workload(q);
  assert.deepEqual([work.count,work.total,work.fresh],[6,120,3]);
  assert.equal(project(work,{days:2,minutes:1}).shortfall,3);
  const exact=project(work,{days:1,minutes:2});
  assert.deepEqual([exact.shortfall,exact.need,exact.seconds,exact.added,exact.review],[0,2,120,3,3]);
  assert.equal(project(work,{days:2,minutes:2,offToday:true}).ids.length,0);
  assert.equal(project(work,{days:1,minutes:5,offToday:true}).covered,0);
  assert.equal(project(work,{days:2,minutes:2,skip:1,used:110}).covered,1);
  const part=workload({...q,today:[3,5,6]});
  assert.equal(part.count,4);
  assert.deepEqual(project(part,{days:2,minutes:3}).ids,[4]);
  assert.equal(project(part,{days:2,minutes:3}).shortfall,0);
  const courses=[{id:2,target:15,risk:0,days:2,pace:{off:dayKey()}},{id:3,target:8,risk:0,days:5}];
  assert.deepEqual(allocate(courses,30).map(c=>c.minutes),[0,30]);
  const row=(id,stem,tag='')=>({id,kind:'single',stem,knowledge:tag?[tag]:[],chapter:'水',attempts:0,correct:0,wrong:0,flagged:false});
  const sample=[{...row(1,'水的沸点如何测量？','水的沸点'),wrong:2,attempts:2,flagged:true},
    row(2,'2. 水的沸点如何测量？','水的沸点'),row(3,'关于水的沸点的特点，正确的是？'),row(4,'其他题'),row(5,'未标注题')];
  const model=outline(sample),group=model.groups[0];
  assert.equal(model.groups.length,2);
  assert.equal(group.name,'水的沸点');
  assert.deepEqual(alternatives(group,model.byId.get(1)).map(q=>q.id),[3]);
  assert.deepEqual(alternatives(group,model.byId.get(1),{},[model.byId.get(3)]),[]);
  assert.deepEqual(alternatives(model.groups[1],model.byId.get(4)),[]);
  assert.equal(lastSheet(model).length,1);
  const lines=sentences('Dr. Mills arrived at 7.30 a.m. with a small dog.\nA large brown cat sat in the garden.');
  assert.equal(lines[0].startsWith('Dr. Mills'),true);
  const found=evidence({stem:'Which brown animal sat in the garden?',answer:'B',options:[{key:'B',text:'A large brown cat'}]},lines);
  assert.equal(found.i,lines.length-1);assert.ok(!found.quoted);
  assert.equal(evidence({stem:'What is the answer?'},lines),null);
  assert.equal(evidence({stem:'why roses grow?'},['Roses grow.','Roses grow well.']),null);
  assert.equal(checkWords("I'm here.","I’m HERE!").ok,true);
  assert.deepEqual(checkWords('A red fox','A fox').edits,[['漏写','red']]);
  assert.deepEqual(checkWords('three dogs','the dogs').edits,[['应为','three','the']]);
  assert.deepEqual(checkWords('red trees','two red trees').edits,[['多写','two']]);
  let seed=640327;
  function rand(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n}
  for(let t=0;t<500;t++){
    const n=1+rand(128),w={count:0,units:[]};
    for(let i=0;i<n;i++){
      const len=1+rand(7);
      const ids=Array.from({length:len},()=>++w.count);
      w.units.push({ids,cost:(3+rand(250))*len,wait:i>=n-3&&rand(3)===0,n:len});
    }
    const options={days:1+rand(14),minutes:1+rand(150),used:rand(900),skip:rand(2),available:180+rand(2400)};
    const r=project(w,options),ids=new Set(r.ids);
    assert.equal(ids.size,r.ids.length);
    assert.ok(r.seconds<=r.limit&&r.covered<=w.count);
    for(const u of w.units){
      if(!u.ids.some(id=>ids.has(id)))continue;
      assert.ok(!u.wait&&u.ids.every(id=>ids.has(id)));
    }
    if(r.need<=720)assert.equal(project(w,{...options,minutes:r.need}).shortfall,0);
  }
  const start=performance.now(),large=Array.from({length:30000},(_,i)=>row(i+1,'第'+(i+1)+'题 关于基本知识的叙述，正确的是？','考点'+(i%500)));
  const parsed=outline(large);
  assert.equal(parsed.groups.length,500);
  const l=workload({...q,units:large.map(q=>[q.id])});
  const r=project(l,{days:30,minutes:180});assert.equal(r.shortfall,0);
  console.log('500 组排程、整篇阅读、重复题干、证据定位与听写核对通过。3 万题索引和排程耗时',Math.round(performance.now()-start),'ms');
})().catch(e=>{console.error(e);process.exitCode=1});
