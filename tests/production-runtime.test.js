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
  "1021": "c9766528c7feb958009c1f617de9ef8160182b14ebf317350ff475e4be0bea24",
  "1035": "ca4f6e57517c4f9522f9d15001619370bc632ce91e691d48dddd1ef6d00474e9",
  "2004": "5764870deef21c5233b3285582c2b9911f4b08a8a2a0a34eee82b54678c99bb9",
  "3020": "5c6c85f678102430bd5f070af4f800d658f3dd3fcb2d3e5a45ef344a1c5b7ad8",
  "4005": "ed0bfb87ef002cf1ec364a1013d07733f1c29028f6b0b46c4d3323110da302e6",
  "5005": "67d76a3d4eddd11df562a703cfb2d571461fe43ac011c6b94ea04723c9f4f5f9",
  "5015": "fdf6ea0c55375192dba5b1140977f6b59151fcbb5315c1fd77a3b6cc8498ec37",
  "6005": "1b24e790b705e2ee1a44d7b43e92d0cec5158cf578fa6cf66b799dff84dfc449",
  "6037": "129e231a2d92a6d0fd83dae3d1b9c799a91dbabebe3143e7f14350223450edf1",
  "7035": "d9d805102dc7687fd926f465265e40af730365046f6067f5f8da605df5f06d3b",
  "8004": "9339c7cfc8f06bb972c4341ee14fe045fe2b35c585062af84aababebf5ee028e",
  "9005": "ac736140e1f78003f05b603a3f63815e11b01f70a922eeef058022a445594d30",
  "9010": "ce9cb42fd4ab3bb3fb551b34ff63d807bfcd7fab10204ba7da7a222237b5bcd6"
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
