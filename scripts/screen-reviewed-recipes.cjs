// Run discover-model-recipes.cjs first. All generated data stays in the specified directory.
// node scripts/screen-reviewed-recipes.cjs --output-dir ./results
// node scripts/screen-reviewed-recipes.cjs --output-dir ./results --baseline
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseArgs } = require('node:util');
const assert = require('node:assert/strict');
const {Worker,isMainThread,parentPort,workerData} = require('node:worker_threads');
const project = path.resolve(__dirname,'..');
const src = name => require(path.join(project,'src',name));
const catalog = src('paint-catalog');
const qtc = src('qtc-ral-classic');
const targets = catalog.buildMixableTargets(qtc);
const byCode = new Map(targets.map(t=>[t.code,t]));
const japanese = src('ral-names-ja');
const options = {ColorCore:src('color-core'),FamilySpectra:src('family-spectra'),RecipeSearch:src('recipe-search')};
const engine = paintCatalog => src('production-runtime').create({...options,paintCatalog});
const primary = engine(catalog.PAINT_DATA);
const secondary = engine(Object.fromEntries(Object.entries(catalog.PAINT_DATA).map(([k,v])=>[k,{...v,referenceSpectrum:null}])));
const pigments = Object.keys(catalog.PAINT_DATA).filter(code => catalog.PAINT_DATA[code].purchaseStatus !== 'pending_purchase');
const pigmentIndex = new Map(pigments.map((k,i)=>[k,i]));
const index = src('stocked-recipes');
const screenN = 4096, validationN = 8192;
const gate=n=>Math.ceil(n*.95);
const key=recipe=>Object.keys(recipe).sort().map(k=>k+'='+recipe[k]).join('|');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
function noise(n,seed){
  // SHA-256 as a little-endian 32-bit seed, then Mulberry32. Every pigment draws
  // one strength multiplier and one weighing offset, including unused pigments.
  let state=crypto.createHash('sha256').update(seed).digest().readUInt32LE(0);
  function uniform(){
    state=(state+0x6d2b79f5)>>>0;let t=Math.imul(state^(state>>>15),1|state);
    t^=t+Math.imul(t^(t>>>7),61|t);return ((t^(t>>>14))>>>0)/4294967296;
  }
  const factors=new Float64Array(n*pigments.length), offsets=new Float64Array(factors.length);
  for(let j=0;j<factors.length;j++){factors[j]=.95+.1*uniform();offsets[j]=-.2+.4*uniform();}
  return {factors,offsets,n,seed}; // additive offsets are already in g/L
}
function score(recipe,target){
  const p=primary.evaluateRecipe(recipe,target),a=secondary.evaluateRecipe(recipe,target);
  assert.equal(p.double.alpha,a.double.alpha);
  return {primary:p.dE,secondary:a.dE,worst:Math.max(p.dE,a.dE),alpha:p.double.alpha,primaryShift:p.substrateShift,secondaryShift:a.substrateShift};
}
function validRecipe(recipe){
  const rows=Object.entries(recipe);
  return rows.length>0 && rows.length<=4 && rows.every(([k,v])=>pigmentIndex.has(k)&&Number.isFinite(v)&&v>=1&&Number.isInteger(v*2)) && rows.reduce((s,[,v])=>s+v,0)===106;
}
function trial(recipe,t,env){
  assert.ok(validRecipe(recipe),t.code+' recipe '+JSON.stringify(recipe));
  const parts=Object.entries(recipe).map(([k,v])=>[k,pigmentIndex.get(k),v]);
  const actual={...recipe}, p=new Float64Array(env.n), a=new Float64Array(env.n), w=new Float64Array(env.n);
  let joint3=0,joint6=0,stable=0;
  for(let i=0,base=0;i<env.n;i++,base+=pigments.length){
    for (const [k,col,v] of parts) actual[k]=(v+env.offsets[base+col])*env.factors[base+col];
    const e=score(actual,t);
    p[i]=e.primary;a[i]=e.secondary;w[i]=e.worst;
    if(e.alpha>=.96 && e.primaryShift<=3 && e.secondaryShift<=3){
      stable++;
      if(e.worst<=3)joint3++;
      if(e.worst<=6)joint6++;
    }
  }
  p.sort();a.sort();w.sort();
  const ix=q=>Math.ceil(q*env.n)-1;
  return {n:env.n,seed:env.seed,joint3,joint6,stable,
    p50Primary:p[ix(.5)],p95Primary:p[ix(.95)],p50Secondary:a[ix(.5)],p95Secondary:a[ix(.95)],
    p50Worst:w[ix(.5)],p95Worst:w[ix(.95)]};
}
function rank(a,b){
  const x=a.screen,y=b.screen,cut=gate(x.n);
  return Number(y.joint3>=cut)-Number(x.joint3>=cut)
    ||Number(y.joint6>=cut)-Number(x.joint6>=cut)
    ||Number(y.stable>=cut)-Number(x.stable>=cut)
    ||y.joint3-x.joint3||y.joint6-x.joint6||x.p95Worst-y.p95Worst||y.stable-x.stable
    ||key(a.recipe).localeCompare(key(b.recipe));
}
function runCase(code,discoveries,seedSuffix){
  const t=byCode.get(code);
  const candidates = primary.lookupStockedCandidates(index,t).map((v,i)=>({source:'ABC'[i],recipe:v.recipeGpl}));
  for(const c of discoveries||[])candidates.push({source:'S'+(candidates.length-2),recipe:c.recipe});
  const unique=new Map();
  for(const c of candidates){assert.ok(validRecipe(c.recipe));if(!unique.has(key(c.recipe)))unique.set(key(c.recipe),c);}
  const screen=noise(screenN,'model-release-1/screen/'+code);
  const scored=[...unique.values()].map(c=>{
    return {...c,nominal:score(c.recipe,t),screen:trial(c.recipe,t,screen)};
  }).sort(rank);
  const chosen=scored[0];
  const holdout=noise(validationN,'model-release-1/validation/'+seedSuffix+'/'+code);
  const validation=trial(chosen.recipe,t,holdout);
  assert.ok(validation.joint3<=validation.joint6&&validation.joint6<=validation.stable);
  return {code,nameZh:t.name_zh,nameEn:t.name_en,nameJa:japanese[code],
    source:chosen.source,recipe:chosen.recipe,grams100:Object.fromEntries(Object.entries(chosen.recipe).map(([k,v])=>[k,v/10])),
    nominal:chosen.nominal,screen:chosen.screen,validation,
    qualified:validation.joint3>=gate(validationN),within6Qualified:validation.joint6>=gate(validationN),
    compared:scored};
}
async function run(){
  const {values:args}=parseArgs({options:{'output-dir':{type:'string'}, 'candidates':{type:'string'}, 'baseline':{type:'boolean'}, 'help':{type:'boolean'}}});
  if(args.help || !args['output-dir']) {
    console.log('Usage: node scripts/screen-reviewed-recipes.cjs --output-dir DIRECTORY [--candidates PATH | --baseline]');
    if(!args.help) process.exitCode=1;
    return;
  }
  const baseline=Boolean(args.baseline);
  const outputDir=path.resolve(args['output-dir']);
  const prefix=path.join(outputDir,baseline?'baseline-selection':'selection');
  const novelText=baseline?'':fs.readFileSync(args.candidates||path.join(outputDir,'discovered-combined.json'),'utf8');
  const proposals=baseline?[]:JSON.parse(novelText).rows;
  const discoveries=Object.fromEntries(proposals.map(r=>[r.code,r.recipes]));
  if(!baseline) assert.deepEqual(Object.keys(discoveries).sort(), [...byCode.keys()].sort(), 'Expected candidates for the full catalogue');
  const seedSuffix=baseline?'baseline-v1':'final-v1';
  const workers=Math.min(6,os.availableParallelism());
  const batches=Array.from({length:workers},()=>[]);
  targets.forEach((t,i)=>batches[i%workers].push(t.code));
  const work=batch=>new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{batch,seedSuffix,discoveries:Object.fromEntries(batch.map(c=>[c,discoveries[c]||[]]))}});
    worker.once('message',resolve);worker.once('error',reject);worker.once('exit',c=>{if(c)reject(Error('worker exit '+c))});
  });
  const rows=(await Promise.all(batches.map(work))).flat().sort((x,y)=>x.code.localeCompare(y.code));
  const qualifying=rows.filter(r=>r.qualified),mid=rows.filter(r=>r.within6Qualified);
  const document={policy:{version:1,baseMl:100,weightErrorAbsoluteG:.02,perColorantRelativeOpticalLoad:.05,uniformIndependent:true,
    commonRandomNumbersForComparingCandidates:true,substrate:'black',coats:2,source:'QTC digital',screenN,validationN,
    thresholdSimultaneous:.95,minJoint3:gate(validationN),minAlpha:.96,maxShift:3,maxModelDE:3,seedSuffix,novelFileSha256:sha(novelText),
    ranking:'Screening sort: whether >=95% joint3, then joint6, then hiding; then maximize joint3 count, joint6 count, minimize worse-model p95, maximize hiding. Holdout is independent and never participates in selection.',
    interpretation:'Fractions describe assumptions about effective mass and weighting, not physical paint accuracy.'},
    summary:{codes:rows.length,candidateCount:rows.reduce((s,r)=>s+r.compared.length,0),passed3:qualifying.length,passed6:mid.length,
      passedCodes:qualifying.map(r=>r.code),unqualified:rows.length-qualifying.length},rows};
  assert.equal(rows.length,193);
  fs.mkdirSync(outputDir,{recursive:true});
  fs.writeFileSync(prefix+'.json',JSON.stringify(document,null,2));
  writeCsv(rows,prefix);
  console.log(JSON.stringify(document.summary));
}
function writeCsv(rows,prefix){
  const txt=[['RAL','中文','English','日本語','配方编号 / Formula ID / 配合番号','每100 mL基料各浆克数 / Wet paste g per 100 mL base / 基材100 mL当たりの色ペースト質量 g',
    '双模型ΔE00≤3且遮盖达标次数 / Joint success count ≤3 / 両モデル色差≤3・隠ぺい達成回数','独立场景数 / Validation draws / 検証試行数','同时达标比例 % / Joint success % / 同時達成率 %',
    '模拟判定 / Simulation status / シミュレーション判定','双模型ΔE00≤6且遮盖达标次数 / Joint success count ≤6 / 両モデル色差≤6・隠ぺい達成回数',
    '遮盖和底色差均达标次数 / Hiding and substrate shift success count / 隠ぺい・下地色差達成回数','主模型 / Primary / 主モデル ΔE00 P50','主模型 / Primary / 主モデル ΔE00 P95','三通道模型 / Three-channel / 3チャンネル ΔE00 P50','三通道模型 / Three-channel / 3チャンネル ΔE00 P95','两模型最大色差 / Worse model / 両モデルの大きい方 ΔE00 P95'],
    ...rows.map(r=>{const v=r.validation;return ['RAL '+r.code,r.nameZh,r.nameEn,r.nameJa,r.source,Object.entries(r.grams100).map(([k,x])=>k+' '+x.toFixed(2)).join(' / '),
      v.joint3,v.n,(100*v.joint3/v.n).toFixed(3),r.qualified?'达标 / Qualified / 達成':'待改进 / Experimental / 試行',v.joint6,v.stable,
      v.p50Primary.toFixed(3),v.p95Primary.toFixed(3),v.p50Secondary.toFixed(3),v.p95Secondary.toFixed(3),v.p95Worst.toFixed(3)];})];
  fs.writeFileSync(prefix+'.csv','\ufeff'+txt.map(r=>r.map(v=>'"'+String(v).replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n');
}
module.exports={byCode,gate,noise,score,trial,validRecipe};
if(!isMainThread) parentPort.postMessage(workerData.batch.map(c=>runCase(c,workerData.discoveries[c],workerData.seedSuffix)));
else if(require.main===module) run().catch(e=>{console.error(e);process.exitCode=1;});
