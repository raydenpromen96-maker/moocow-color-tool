const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ColorCore = require('../src/color-core.js');
const RecipeSearch = require('../src/recipe-search.js');
const FamilySpectra = require('../src/family-spectra.js');
const PaintCatalog = require('../src/paint-catalog.js');
const ProductionRuntime = require('../src/production-runtime.js');
const qtcCatalogue = require('../src/qtc-ral-classic.js');

// Default stocked-palette candidates, direct spectral Lab and constrained dose refinement.
const REPRESENTATIVE_HASHES = Object.freeze({
  "1021": "6b7b6f1b876965443115ee0f59d9da426176e5c7ebf39a3f0cded4b2193103d9",
  "1035": "994f166f6fd5bbd67cc245fdfc1e2cdf346bfc7a5a0146097c2aee5a7b1ca912",
  "2004": "93360e3a015c73afa6d08ada5b3d617af58643c261b7dfeac633f8b0e917f2ad",
  "3020": "1a0678671a6b9d39440369dabdc5840929ef63cd7aaad6d8ae641866ae299d8c",
  "4005": "a14caa2dd327184593555a68aac307dc05b1fc58b0ae8d5b11acfb3ae2006927",
  "5005": "6cc622cbc8b60b67eeb6e9e1b59c664f2918ac4f4a71c9e33d7be0a352d29846",
  "5015": "fc2f51df4d55b44febf580a0b68ef80629d819c52665e5326d546f5d3cb3bde1",
  "6005": "51a64a8d25aebff0136481e4517a0100fb0ecd7b7dc78a50c568a0223f4949cd",
  "6037": "761601461a7e7e7f9f58bd1b1f34de7f5ef800387824f21e692a1a02fd415f10",
  "7035": "4ec197c90a788fc1694006f13b9cfbed5a0bc9d911e696dd384bbc5582afef36",
  "8004": "d14f0633fdddf6821a8e38fba970d7a5cd14f5d3716ba1916cfb94d9985d1744",
  "9005": "3c53680bf9b2751872d2b815ae03851ccb955a173d9ead469bc053241b466bf9",
  "9010": "1543ccf11279d9a4ee0f127267c3b9f0c69e161c5ecd0a34796e4efaa0692d05"
});
// v5: 引擎改用实测/锚定代理光谱 + 有效颜料质量加权的单常数 K-M，
// 但仍是未校准代理模型（等待 45 卡实测），provenance 文案相应更新。
const LEGACY_SCREENING_PROVENANCE = Object.freeze({
  evidence_class: 'proxy_measured_spectra_km_model',
  calibration_status: 'uncalibrated_proxy_spectra_pending_drawdown_measurement',
  physical_accuracy_verified: false,
  measured_current_batch: false,
  runtime_activation_permitted: false
});

function createRuntime() {
  return ProductionRuntime.create({
    ColorCore,
    RecipeSearch,
    FamilySpectra,
    paintCatalog: PaintCatalog.PAINT_DATA
  });
}

function target(code) {
  return PaintCatalog.buildTargets(qtcCatalogue).find(color => color.code === code);
}

function representativeHash(runtime, code) {
  const color = target(code);
  const candidates = runtime.generateCandidates(color);
  const payload = {
    code,
    targetLabSource: runtime.resolveTargetColor(color).targetLabSource,
    candidates: candidates.map(candidate => {
      const { provenance, ...metrics } = candidate.metrics;
      return {
        recipe: candidate.recipe,
        metrics,
        score: candidate.score,
        supportKey: candidate.supportKey
      };
    })
  };
  return {
    candidates,
    hash: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  };
}

test('runtime is a DOM-free UMD factory with injected dependencies', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'production-runtime.js'), 'utf8');
  assert.doesNotMatch(source, /\bdocument\b|\bwindow\b/);
  const browserContext = {};
  vm.runInNewContext(source, browserContext);
  assert.deepEqual(Object.keys(browserContext.MooCowProductionRuntime), ['create']);
  assert.throws(() => ProductionRuntime.create({}), /requires ColorCore, RecipeSearch, and paintCatalog/);
  const runtime = createRuntime();
  assert.equal(Object.keys(runtime.catalog).length, 15);
  assert.equal(Object.isFrozen(runtime.catalog), true);
  Object.values(runtime.catalog).forEach(pigment => assert.equal(Object.isFrozen(pigment), true));
  assert.equal(runtime.preparePigments(), runtime.catalog);
});

test('QTC Lab takes precedence over display HEX with a finite fallback', () => {
  const runtime = createRuntime();
  const explicit = runtime.resolveTargetColor({ hex: '#FFFFFF', targetLab: [12.34, -5.67, 8.9] });
  const fallback = runtime.resolveTargetColor({ hex: '#FFFFFF' });
  assert.deepEqual(explicit, { targetRgb: [255, 255, 255], targetLab: [12.34, -5.67, 8.9], targetLabSource: 'qtcLab' });
  assert.equal(fallback.targetLabSource, 'hexFallback');
  assert.ok(fallback.targetLab.every(Number.isFinite));
});

test('legacy screening provenance is exact, frozen, and present on evaluations and candidate metrics', () => {
  const runtime = createRuntime();
  const color = target('1021');
  const evaluation = runtime.evaluateRecipe({ Y83S: 100 }, color);
  const candidates = runtime.generateCandidates(color);

  assert.deepEqual(runtime.provenance, LEGACY_SCREENING_PROVENANCE);
  assert.equal(Object.isFrozen(runtime.provenance), true);
  assert.throws(() => Object.defineProperty(runtime.provenance, 'evidence_class', { value: 'measured' }), TypeError);
  assert.deepEqual(evaluation.provenance, LEGACY_SCREENING_PROVENANCE);
  assert.equal(evaluation.provenance, runtime.provenance);
  candidates.forEach(candidate => {
    assert.deepEqual(candidate.metrics.provenance, LEGACY_SCREENING_PROVENANCE);
    assert.equal(Object.isFrozen(candidate.metrics.provenance), true);
    assert.equal(candidate.metrics.provenance, runtime.provenance);
  });
});

test('candidate recipes use the canonical 106 g/L grid and recompute their metrics', { timeout: 120000 }, () => {
  const runtime = createRuntime();
  const color = target('1021');
  const { candidates, hash } = representativeHash(runtime, '1021');
  assert.equal(hash, REPRESENTATIVE_HASHES['1021']);
  assert.ok(candidates.length > 0);
  candidates.forEach(candidate => {
    const amounts = Object.values(candidate.recipeGpl);
    assert.ok(amounts.length <= 4);
    assert.equal(amounts.reduce((sum, value) => sum + value, 0), 106);
    amounts.forEach(value => {
      assert.ok(value >= 1);
      assert.ok(Number.isInteger(value / 0.5));
    });
    const evaluation = runtime.evaluateRecipe(candidate.recipePercent, color, { totalGramsPerLiter: 106 });
    assert.equal(candidate.metrics.dE, evaluation.dE);
    assert.equal(candidate.metrics.hidingAlpha, evaluation.double.alpha);
    assert.equal(candidate.metrics.modelSpread, evaluation.modelSpread);
    assert.equal(candidate.metrics.substrateShift, evaluation.substrateShift);
    assert.equal(candidate.metrics.referenceTrust, evaluation.referenceTrust);
    assert.equal(candidate.metrics.grade, evaluation.grade);
  });
  assert.deepEqual(runtime.generateCandidates(color), candidates);
});

test('recommended candidate satisfies strict feasibility and recommendation ordering', { timeout: 120000 }, () => {
  const runtime = createRuntime();
  const candidates = runtime.generateCandidates(target('5005'));
  assert.ok(candidates[0].metrics.hidingAlpha >= 0.96);
  assert.ok(candidates[0].metrics.substrateShift <= 3);
  candidates.slice(1).forEach(candidate => {
    assert.ok(runtime.compareRecommendedCandidates(candidates[0], candidate) <= 0);
  });
});

test('shared runtime preserves all required representative browser candidate outputs', { timeout: 300000 }, () => {
  const runtime = createRuntime();
  Object.entries(REPRESENTATIVE_HASHES).forEach(([code, expected]) => {
    assert.equal(representativeHash(runtime, code).hash, expected, `RAL ${code}`);
  });
});
