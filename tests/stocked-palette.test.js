const assert = require('node:assert/strict');
const test = require('node:test');

const ColorCore = require('../src/color-core.js');
const RecipeSearch = require('../src/recipe-search.js');
const FamilySpectra = require('../src/family-spectra.js');
const { PAINT_DATA } = require('../src/paint-catalog.js');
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
