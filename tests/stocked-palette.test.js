const assert = require('node:assert/strict');
const test = require('node:test');

const ColorCore = require('../src/color-core.js');
const RecipeSearch = require('../src/recipe-search.js');
const FamilySpectra = require('../src/family-spectra.js');
const { PAINT_DATA, buildMixableTargets } = require('../src/paint-catalog.js');
const ral = require('../src/qtc-ral-classic.js');
const ProductionRuntime = require('../src/production-runtime.js');

function runtime(paintCatalog) {
  return ProductionRuntime.create({ ColorCore, RecipeSearch, FamilySpectra, paintCatalog });
}

test('pending purchases require opt-in throughout search, including a preset that contains one', () => {
  const stocked = { G7: PAINT_DATA.G7, W064: PAINT_DATA.W064, BK7H: PAINT_DATA.BK7H };
  const all = runtime({ ...stocked, G36: PAINT_DATA.G36 });
  const existing = { G36: 100, W064: 6 };
  const evaluation = all.evaluateRecipe(existing, '#345650');
  const target = { hex: '#345650', targetLab: evaluation.topLab, baseRecipe: existing };

  const stockOnly = all.generateCandidates(target);
  assert.deepEqual(stockOnly, runtime(stocked).generateCandidates(target));
  assert.ok(stockOnly.length > 0 && stockOnly.every(candidate => !candidate.recipeGpl.G36));
  const withPending = all.generateCandidates(target, { includePendingPurchase: true });
  assert.ok(withPending.some(candidate => candidate.recipeGpl.G36 > 0));
  assert.deepEqual(all.generateCandidates(target), stockOnly);
  assert.deepEqual(all.evaluateRecipe(existing, '#345650'), evaluation);
});

test('an entirely pending palette produces no default recommendations', () => {
  const pending = runtime({ G36: PAINT_DATA.G36 });
  assert.deepEqual(pending.generateCandidates('#345650'), []);
});

test('a custom Lab target recovers a two-trace blend without a RAL code or preset', () => {
  const engine = runtime(PAINT_DATA);
  const blend = { W064: 104, Y74S: 1, R122S: 1 };
  const simulated = engine.evaluateRecipe(blend, '#ffffff');
  const results = engine.generateCandidates({ targetLab: simulated.double.lab });
  assert.equal(results.length, 3);
  assert.deepEqual(results[0].recipeGpl, blend);
  assert.ok(results[0].metrics.dE < 1e-9);
  assert.equal(results[0].metrics.provenance.physical_accuracy_verified, false);
});

test('new starts preserve recommendation grade and model agreement while accepting a pale-colour gain', () => {
  const engine = runtime(PAINT_DATA);
  const incumbentEngine = ProductionRuntime.create({ ColorCore, FamilySpectra, paintCatalog: PAINT_DATA,
    RecipeSearch: { ...RecipeSearch, createSupportSampler: () => () => [] } });
  const targets = buildMixableTargets(ral);
  for (const code of ['1000', '3004', '9001']) {
    const target = targets.find(color => color.code === code);
    const old = incumbentEngine.generateCandidates(target)[0].metrics;
    const [first, second, third] = engine.generateCandidates(target);
    assert.equal(first.metrics.grade, old.grade, code);
    assert.ok(first.metrics.modelSpread <= old.modelSpread, code);
    assert.ok(first.metrics.dE <= old.dE, code);
    assert.ok(first.score <= second.score && second.score <= third.score, code);
    if (code === '9001') assert.ok(old.dE - first.metrics.dE > 1, code);
  }
});
