// Recompute the exact published Monte Carlo outcomes, without running recipe search.
// Usage: node scripts/verify-simulation.cjs [--code 7047]
'use strict';

const assert = require('node:assert/strict');
const { parseArgs } = require('node:util');
const { byCode, gate, noise, score, trial, validRecipe } = require('./screen-reviewed-recipes.cjs');
const { format, palette, policy, colors } = require('../src/reviewed-recipes.js');
const { palette: stockPalette } = require('../src/stocked-recipes.js');
const { values } = parseArgs({ options: { code: { type: 'string' }, help: { type: 'boolean' } } });

if (values.help) {
  console.log('Usage: node scripts/verify-simulation.cjs [--code 7047]');
  process.exit(0);
}
assert.equal(format, 1);
assert.equal(palette, stockPalette);
assert.equal(policy.weightErrorAbsoluteG, .02);
assert.equal(policy.perColorantRelativeOpticalLoad, .05);
assert.equal(policy.baseMl, 100);
assert.equal(policy.validationN, 8192);
assert.equal(policy.minJoint3, gate(policy.validationN));
assert.deepEqual(Object.keys(colors).sort(), [...byCode.keys()].sort());

const codes = values.code ? [values.code] : Object.keys(colors);
let passed = 0;
for (const code of codes) {
  const record = colors[code];
  const target = byCode.get(code);
  assert.ok(record && target, `Unknown RAL ${code}`);
  assert.deepEqual(record.lab, target.targetLab, `RAL ${code} target Lab`);
  assert.ok(validRecipe(record.recipe), `RAL ${code} invalid stock or dose`);
  const nominal = score(record.recipe, target);
  for (const field of ['primary', 'secondary']) {
    assert.ok(Math.abs(record[field] - nominal[field]) < 1e-9, `RAL ${code} nominal ${field}`);
  }
  const seed = `model-release-1/validation/${policy.seedSuffix}/${code}`;
  const outcome = trial(record.recipe, target, noise(policy.validationN, seed));
  for (const key of ['joint3', 'joint6', 'stable']) {
    assert.equal(record[key], outcome[key], `RAL ${code} ${key}`);
  }
  assert.ok(Math.abs(outcome.p95Worst - record.p95Worst) < 1e-9, `RAL ${code} worse-model P95`);
  if (outcome.joint3 >= policy.minJoint3) passed++;
}
console.log(`${codes.length} frozen records reproduced, ${passed} meet the strict simulated gate.`);
