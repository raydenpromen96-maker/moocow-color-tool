const assert = require('node:assert/strict');
const test = require('node:test');
const PaintCatalog = require('../src/paint-catalog.js');
const ProductionRuntime = require('../src/production-runtime.js');
const index = require('../src/stocked-recipes.js');
const targets = PaintCatalog.buildMixableTargets(require('../src/qtc-ral-classic.js'));
const dependencies = {
  paintCatalog: PaintCatalog.PAINT_DATA,
  ColorCore: require('../src/color-core.js'),
  FamilySpectra: require('../src/family-spectra.js'),
  RecipeSearch: require('../src/recipe-search.js')
};
const runtime = ProductionRuntime.create(dependencies);

test('every solid shade has a feasible dual-model recipe with a matching primary result', () => {
  const reviewed = require('../src/reviewed-recipes.js');
  assert.deepEqual(Object.keys(reviewed.colors).sort(), targets.map(target => target.code).sort());
  for (const target of targets) {
    const candidate = runtime.lookupReviewedCandidate(reviewed, target);
    assert.equal(candidate?.id, 'reviewed', target.ral);
    assert.deepEqual(candidate.recipeGpl, reviewed.colors[target.code].recipe);
    assert.ok(Math.abs(candidate.metrics.dE - candidate.simulationReview.primary) < 1e-7);
  }
  const target = targets[0];
  assert.equal(runtime.lookupReviewedCandidate({ ...reviewed, palette: 'changed' }, target), null);
  assert.equal(runtime.lookupReviewedCandidate(reviewed, { ...target, targetLab: [50, 0, 0] }), null);
  for (const changes of [{ primary: 999 }, { joint3: 9000 }, { recipe: { G36: 106 } }]) {
    const colors = { [target.code]: { ...reviewed.colors[target.code], ...changes } };
    assert.equal(runtime.lookupReviewedCandidate({ ...reviewed, colors }, target), null);
  }
});

test('offline stock index covers exactly the selectable targets and reproduces fresh candidates', () => {
  assert.deepEqual(Object.keys(index.colors).sort(), targets.map(t => t.code).sort());
  for (const code of ['1021', '9001']) {
    const target = targets.find(t => t.code === code);
    const found = runtime.lookupStockedCandidates(index, target);
    assert.deepEqual(found, runtime.generateCandidates(target));
    found[0].recipeGpl.W064 = -1;
    assert.notDeepEqual(found, runtime.lookupStockedCandidates(index, target));
  }
});

test('changes to the palette, target, preset or saved dose trigger live-search fallback', () => {
  const target = targets.find(t => t.code === '9001');
  for (const candidate of [undefined, { ...index, palette: 'obsolete' }, { ...index, searchRevision: 'older' }]) {
    assert.equal(runtime.lookupStockedCandidates(candidate, target), null);
  }
  for (const change of [{ code: 'unknown' }, { targetLab: [50, 0, 0] }, { baseRecipe: { BK7H: 100 } }]) {
    assert.equal(runtime.lookupStockedCandidates(index, { ...target, ...change }), null);
  }
  const altered = structuredClone(index.colors[target.code]);
  const lookup = () => runtime.lookupStockedCandidates({ ...index, colors: { [target.code]: altered } }, target);
  const original = altered.candidates[0];
  altered.candidates[0] = [original[0], original[1] + 100];
  assert.equal(lookup(), null);
  for (const recipe of [{ W064: 105.9, BK7H: 0.1 }, { W064: 105 }, { W064: 105, G36: 1 }]) {
    altered.candidates[0] = [recipe, original[1]];
    assert.equal(lookup(), null);
  }
  altered.candidates[0] = altered.candidates[1];
  assert.equal(lookup(), null);
  altered.candidates[0] = original;
  altered.candidates.reverse();
  assert.equal(lookup(), null);
  altered.candidates.reverse();
  delete altered.lab;
  assert.equal(lookup(), null);
  const catalog = { ...dependencies.paintCatalog };
  delete catalog.BK7H;
  const other = ProductionRuntime.create({ ...dependencies, paintCatalog: catalog });
  assert.equal(other.lookupStockedCandidates(index, target), null);
});
