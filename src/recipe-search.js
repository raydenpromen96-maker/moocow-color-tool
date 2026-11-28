(function (root, factory) {
  const recipeSearch = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = recipeSearch;
  }

  if (root) {
    root.MooCowRecipeSearch = recipeSearch;
  }
}(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_POLICY = Object.freeze({
    totalGpl: 106,
    gridGpl: 0.5,
    minActiveGpl: 1.0,
    maxActive: 4,
    candidateCount: 3,
    minSupportDistance: 0.25
  });

  function compareText(left, right) {
    return left === right ? 0 : left < right ? -1 : 1;
  }

  function resolvePolicy(policy) {
    const resolved = { ...DEFAULT_POLICY, ...(policy || {}) };
    const totalCells = resolved.totalGpl / resolved.gridGpl;
    const minCells = resolved.minActiveGpl / resolved.gridGpl;
    const minSupportDistance = Number(resolved.minSupportDistance);

    if (!Number.isFinite(resolved.totalGpl) || !Number.isFinite(resolved.gridGpl)
      || !Number.isFinite(resolved.minActiveGpl) || !Number.isInteger(resolved.maxActive)
      || resolved.totalGpl <= 0 || resolved.gridGpl <= 0 || resolved.minActiveGpl <= 0
      || resolved.maxActive < 1 || !Number.isInteger(totalCells) || !Number.isInteger(minCells)
      || minCells > totalCells || !Number.isFinite(minSupportDistance)
      || minSupportDistance < 0 || minSupportDistance > 1) {
      throw new RangeError('recipe search policy must use positive whole grid cells');
    }

    return {
      ...resolved,
      maxActive: Math.min(resolved.maxActive, Math.floor(totalCells / minCells)),
      totalCells,
      minCells,
      minSupportDistance,
      candidateCount: Math.max(1, Math.floor(Number(resolved.candidateCount) || DEFAULT_POLICY.candidateCount))
    };
  }

  function recipeEntries(recipe) {
    if (recipe instanceof Map) return Array.from(recipe.entries());
    if (Array.isArray(recipe)) {
      return recipe.map(entry => Array.isArray(entry)
        ? entry
        : [entry && (entry.code || entry.id || entry.key), entry && (entry.gpl ?? entry.amount ?? entry.value)]);
    }
    if (!recipe || typeof recipe !== 'object') return [];
    return Object.entries(recipe);
  }

  function positiveEntries(recipe, allowedCodes) {
    const merged = new Map();

    recipeEntries(recipe).forEach(([rawCode, rawDose]) => {
      const code = String(rawCode || '');
      const dose = Number(rawDose);
      if (!code || !Number.isFinite(dose) || dose <= 0 || (allowedCodes && !allowedCodes.has(code))) return;
      merged.set(code, (merged.get(code) || 0) + dose);
    });

    return Array.from(merged, ([code, dose]) => ({ code, dose }))
      .sort((left, right) => compareText(left.code, right.code));
  }

  function recipeKey(recipe) {
    return positiveEntries(recipe)
      .map(({ code, dose }) => `${code}:${dose}`)
      .join('|');
  }

  function canonicalizeDoseRecipe(recipe, policy) {
    const resolved = resolvePolicy(policy);
    const entries = positiveEntries(recipe)
      .sort((left, right) => right.dose - left.dose || compareText(left.code, right.code))
      .slice(0, resolved.maxActive);

    if (!entries.length) return {};

    // Reserve a minimum only for pigments whose proportional share falls below
    // it. Already legal doses, including trace tints, retain their original cells.
    let availableCells = resolved.totalCells;
    let remainingDose = entries.reduce((sum, entry) => sum + entry.dose, 0);
    const allocations = entries.reverse().map(entry => {
      const share = availableCells * entry.dose / remainingDose;
      const exact = Math.max(resolved.minCells, share);
      if (share < resolved.minCells) {
        availableCells -= resolved.minCells;
        remainingDose -= entry.dose;
      }
      const whole = Math.floor(exact);
      return { ...entry, cells: whole, remainder: exact - whole };
    });
    let unallocated = resolved.totalCells - allocations.reduce((sum, entry) => sum + entry.cells, 0);

    allocations
      .slice()
      .sort((left, right) => right.remainder - left.remainder || compareText(left.code, right.code))
      .forEach(entry => {
        if (unallocated > 0) {
          allocations.find(allocation => allocation.code === entry.code).cells += 1;
          unallocated -= 1;
        }
      });

    return Object.fromEntries(allocations
      .sort((left, right) => compareText(left.code, right.code))
      .map(({ code, cells }) => [code, cells * resolved.gridGpl]));
  }

  function recipeSupportKey(recipe) {
    return positiveEntries(recipe).map(({ code }) => code).join('|');
  }

  function supportDistance(left, right) {
    const leftCodes = new Set(recipeSupportKey(left && left.recipe ? left.recipe : left).split('|').filter(Boolean));
    const rightCodes = new Set(recipeSupportKey(right && right.recipe ? right.recipe : right).split('|').filter(Boolean));
    const union = new Set([...leftCodes, ...rightCodes]);
    let overlap = 0;

    leftCodes.forEach(code => {
      if (rightCodes.has(code)) overlap += 1;
    });

    return union.size ? 1 - overlap / union.size : 0;
  }

  function metricScore(metrics) {
    if (Number.isFinite(metrics)) return metrics;
    if (!metrics || typeof metrics !== 'object') return 0;

    for (const key of ['score', 'objective', 'loss', 'dE', 'deltaE']) {
      if (Number.isFinite(metrics[key])) return metrics[key];
    }
    return 0;
  }

  function candidateScore(candidate) {
    return Number.isFinite(candidate && candidate.score) ? candidate.score : metricScore(candidate && candidate.metrics);
  }

  function compareCandidates(left, right) {
    return candidateScore(left) - candidateScore(right)
      || compareText(String(left.supportKey || recipeSupportKey(left.recipe)), String(right.supportKey || recipeSupportKey(right.recipe)))
      || compareText(recipeKey(left.recipe), recipeKey(right.recipe));
  }

  function copyCandidate(candidate) {
    return {
      ...candidate,
      recipe: { ...(candidate.recipe || {}) },
      metrics: candidate.metrics && typeof candidate.metrics === 'object' && !Array.isArray(candidate.metrics)
        ? { ...candidate.metrics }
        : candidate.metrics
    };
  }

  function selectDiverseCandidates(candidates, policy) {
    const resolved = resolvePolicy(typeof policy === 'number' ? { candidateCount: policy } : policy);
    const bestBySupport = new Map();

    (Array.isArray(candidates) ? candidates : []).forEach(candidate => {
      if (!candidate || !candidate.recipe) return;
      const supportKey = candidate.supportKey || recipeSupportKey(candidate.recipe);
      if (!supportKey) return;
      const normalized = { ...candidate, supportKey };
      const current = bestBySupport.get(supportKey);
      if (!current || compareCandidates(normalized, current) < 0) bestBySupport.set(supportKey, normalized);
    });

    const remaining = Array.from(bestBySupport.values()).sort(compareCandidates);
    const selected = [];

    while (remaining.length && selected.length < resolved.candidateCount) {
      const preferredIndex = remaining.findIndex(candidate => selected.every(selectedCandidate =>
        supportDistance(candidate, selectedCandidate) >= resolved.minSupportDistance
      ));
      const nextIndex = preferredIndex === -1 ? 0 : preferredIndex;

      selected.push(copyCandidate(remaining.splice(nextIndex, 1)[0]));
    }

    return selected;
  }

  function catalogCodes(catalog) {
    const codes = new Set();
    const add = value => {
      const code = String(value || '');
      if (code) codes.add(code);
    };

    if (catalog instanceof Map) {
      catalog.forEach((_, code) => add(code));
    } else if (Array.isArray(catalog)) {
      catalog.forEach(item => add(typeof item === 'string' ? item : item && (item.code || item.id || item.key)));
    } else if (catalog && typeof catalog === 'object') {
      Object.keys(catalog).forEach(add);
    }

    return Array.from(codes).sort(compareText);
  }

  function combinations(codes, size, visit, start, chosen) {
    if (chosen.length === size) {
      visit(chosen);
      return;
    }
    for (let index = start; index <= codes.length - (size - chosen.length); index += 1) {
      combinations(codes, size, visit, index + 1, chosen.concat(codes[index]));
    }
  }

  function supportList(codes, seeds, resolved, maxSupports) {
    const allowedCodes = new Set(codes);
    const supports = new Map();
    const seedSupportKeys = new Set();
    const addSupport = (support, isSeed) => {
      const unique = Array.from(new Set(support)).sort(compareText);
      if (!unique.length || unique.length > resolved.maxActive) return;
      const key = unique.join('|');
      supports.set(key, unique);
      if (isSeed) seedSupportKeys.add(key);
    };

    const seedList = Array.isArray(seeds) ? seeds : seeds ? [seeds] : [];
    seedList.forEach(seed => {
      const recipe = seed && seed.recipe ? seed.recipe : seed;
      const constrained = canonicalizeDoseRecipe(
        Object.fromEntries(positiveEntries(recipe, allowedCodes).map(({ code, dose }) => [code, dose])),
        resolved
      );
      addSupport(Object.keys(constrained), true);
    });

    const limit = Math.max(resolved.candidateCount, Math.floor(Number(maxSupports) || resolved.candidateCount * 8));
    for (let size = 1; size <= Math.min(resolved.maxActive, codes.length) && supports.size < limit; size += 1) {
      combinations(codes, size, support => {
        if (supports.size < limit) addSupport(support);
      }, 0, []);
    }

    return Array.from(supports.entries())
      .sort(([leftKey], [rightKey]) => {
        const leftIsSeed = seedSupportKeys.has(leftKey);
        const rightIsSeed = seedSupportKeys.has(rightKey);
        if (leftIsSeed !== rightIsSeed) return leftIsSeed ? -1 : 1;
        return compareText(leftKey, rightKey);
      })
      .slice(0, limit)
      .map(([, support]) => support);
  }

  function canonicalizeOnSupport(recipe, support, resolved) {
    const source = new Map(positiveEntries(recipe).map(({ code, dose }) => [code, dose]));
    return canonicalizeDoseRecipe(Object.fromEntries(support.map(code => [code, source.get(code) || 1])), resolved);
  }

  function evaluateCanonical(recipe, evaluate, catalog) {
    const metrics = evaluate({ ...recipe }, catalog);
    return { recipe, metrics, score: metricScore(metrics) };
  }

  function exactWithinSupport(support, evaluate, catalog, resolved) {
    const supportKey = support.join('|');
    let best = null;
    const consider = recipe => {
      const evaluated = evaluateCanonical(recipe, evaluate, catalog);
      if (!best || compareCandidates({ ...evaluated, supportKey }, { ...best, supportKey }) < 0) {
        best = evaluated;
      }
    };

    if (support.length === 1) {
      consider({ [support[0]]: resolved.totalGpl });
    } else {
      for (let leftCells = resolved.minCells; leftCells <= resolved.totalCells - resolved.minCells; leftCells += 1) {
        consider({
          [support[0]]: leftCells * resolved.gridGpl,
          [support[1]]: (resolved.totalCells - leftCells) * resolved.gridGpl
        });
      }
    }

    return evaluateCanonical(best.recipe, evaluate, catalog);
  }

  function refinementStarts(seed, support, resolved) {
    const balanced = canonicalizeOnSupport(Object.fromEntries(support.map(code => [code, 1])), support, resolved);
    const starts = [canonicalizeOnSupport(seed, support, resolved), balanced];
    const unique = new Map();

    starts.forEach(start => unique.set(recipeKey(start), start));
    return Array.from(unique.values());
  }

  function refinementStepLimit(maxRefinementSteps, resolved) {
    const requested = maxRefinementSteps === 0 ? 0 : Number(maxRefinementSteps) || resolved.totalCells;
    return Math.max(0, Math.floor(requested));
  }

  function refineFromStart(seed, support, evaluate, catalog, resolved, maxRefinementSteps) {
    let best = evaluateCanonical(seed, evaluate, catalog);
    const limit = refinementStepLimit(maxRefinementSteps, resolved);
    const transferCells = [1, 2];

    for (let iteration = 0; iteration < limit; iteration += 1) {
      let next = null;
      support.forEach(from => {
        support.forEach(to => {
          if (from === to) return;
          transferCells.forEach(cells => {
            const transfer = cells * resolved.gridGpl;
            if (best.recipe[from] - transfer < resolved.minActiveGpl) return;
            const trial = { ...best.recipe, [from]: best.recipe[from] - transfer, [to]: best.recipe[to] + transfer };
            const evaluated = evaluateCanonical(trial, evaluate, catalog);
            if (evaluated.score < best.score
              && (!next || compareCandidates({ ...evaluated, supportKey: support.join('|') }, { ...next, supportKey: support.join('|') }) < 0)) {
              next = evaluated;
            }
          });
        });
      });

      if (!next) break;
      best = next;
    }

    return best;
  }

  function refineWithinSupport(seed, support, evaluate, catalog, resolved, maxRefinementSteps) {
    if (support.length <= 2) return exactWithinSupport(support, evaluate, catalog, resolved);

    const supportKey = support.join('|');
    const starts = refinementStarts(seed, support, resolved);
    const totalSteps = refinementStepLimit(maxRefinementSteps, resolved);
    const stepsPerStart = Math.floor(totalSteps / starts.length);
    return starts
      .map(start => refineFromStart(start, support, evaluate, catalog, resolved, stepsPerStart))
      .sort((left, right) => compareCandidates({ ...left, supportKey }, { ...right, supportKey }))[0];
  }

  function normalizeSearchArguments(options, seeds, evaluate, policy) {
    if (options && typeof options === 'object' && !Array.isArray(options)
      && ('catalog' in options || 'seeds' in options || 'evaluate' in options)) {
      return options;
    }
    return { catalog: options, seeds, evaluate, policy };
  }

  // Coarse starts cover every pair, triple and quadruple in the production palette.
  // Sample the interior and the trace-tint regions separately so a near-neutral
  // match at one edge does not displace every interior start before polishing.
  function supportRatios(size) {
    const interior = [];
    const edges = [];
    if (size === 4) {
      interior.push([1, 1, 1, 1]);
      for (let main = 0; main < size; main++) {
        const dominant = [1, 1, 1, 1];
        dominant[main] = 64;
        edges.push(dominant);
        for (let second = 0; second < size; second++) {
          if (second === main) continue;
          const split = [1, 1, 1, 1];
          split[main] = 16;
          split[second] = 4;
          edges.push(split);
        }
      }
    } else {
      for (let a = 1; a < 8; a++) {
        if (size === 2) interior.push([a, 8 - a]);
        else for (let b = 1; b < 8 - a; b++) {
          const split = [a, b, 8 - a - b];
          interior.push(split);
          edges.push(split.map(value => value * value));
        }
      }
    }
    return { interior, edges };
  }

  function createSupportSampler(catalog, policy, measure) {
    const resolved = resolvePolicy(policy);
    const codes = catalogCodes(catalog);
    const groups = [];
    // The live palette has 14 stocked pigments and one optional pigment. Keep
    // the generic bounded seed search available for larger imported palettes.
    if (codes.length <= 15) {
      for (let size = 2; size <= Math.min(4, resolved.maxActive, codes.length); size++) {
        const { interior, edges } = supportRatios(size);
        // Canonical rounding depends only on the relative order of the codes.
        const doses = [...interior, ...edges].map(weights =>
          Object.values(canonicalizeDoseRecipe(Object.fromEntries(weights.map((weight, i) => [i, weight])), resolved)));
        combinations(codes, size, support => {
          const samples = doses.map(parts => {
            const recipe = Object.fromEntries(support.map((code, i) => [code, parts[i]]));
            return { recipe, measurement: measure(recipe) };
          });
          groups.push({ samples, interiorCount: interior.length });
        }, 0, []);
      }
    }

    return (rankSample, limit) => {
      const interior = [];
      const all = [];
      for (const { samples, interiorCount } of groups) {
        let best = null;
        for (let i = 0; i < samples.length; i++) {
          const sample = samples[i];
          const rank = rankSample(sample.measurement);
          if (!best || rank < best.rank) best = { recipe: sample.recipe, rank };
          if (i + 1 === interiorCount && Number.isFinite(best.rank)) interior.push(best);
        }
        if (Number.isFinite(best.rank)) all.push(best);
      }
      const shortlist = list => list.sort((a, b) => a.rank - b.rank).slice(0, limit).map(row => row.recipe);
      return [...new Set([...shortlist(interior), ...shortlist(all)])];
    };
  }

  // Another start can cross the leader's rounded score while having a slightly
  // higher exact colour difference. Apply the same acceptance check to that swap.
  function selectImprovements(current, alternatives, policy, mayReplace) {
    const leader = current[0];
    return selectDiverseCandidates([...current, ...alternatives.filter(candidate =>
      !leader || compareCandidates(candidate, leader) > 0 || mayReplace(leader.metrics, candidate.metrics)
    )], policy);
  }

  // Along a hiding or substrate boundary, adjusting just two colorants can make
  // every neighbouring blend infeasible. Search simultaneous transfers while
  // retaining this candidate's pigments and exact total. Limit work to blends
  // of three or four pigments, four grid cells per pigment, and four sweeps.
  function refineJointDoses(candidate, evaluate, catalog, resolved, mayReplace) {
    const active = Object.keys(candidate.recipe).sort(compareText);
    if (active.length < 3 || active.length > 4) return candidate;
    let best = candidate;
    for (let sweep = 0; sweep < 4; sweep += 1) {
      let next = best;
      const trial = {};
      const visit = (index, balance) => {
        const code = active[index];
        const last = index === active.length - 1;
        const minimum = last ? -balance : -4;
        const maximum = last ? -balance : 4;
        if (minimum < -4 || maximum > 4) return;
        const currentCells = Math.round(best.recipe[code] / resolved.gridGpl);
        for (let change = minimum; change <= maximum; change += 1) {
          const cells = currentCells + change;
          if (cells < resolved.minCells) continue;
          trial[code] = cells * resolved.gridGpl;
          if (!last) {
            visit(index + 1, balance + change);
            continue;
          }
          const metrics = evaluate({ ...trial }, catalog);
          const score = metricScore(metrics);
          if (score < candidateScore(next) && mayReplace(best.metrics, metrics)) {
            next = { ...best, recipe: { ...trial }, metrics, score };
          }
        }
      };
      visit(0, 0);
      if (next === best) break;
      best = next;
    }
    return best;
  }

  // Work directly in integer dose cells. Reprojecting a legal blend would add the
  // minimum dose a second time and move a small, high-strength tint off its optimum.
  function refineGridCandidates(candidates, catalog, evaluate, policy, mayReplace = () => true) {
    const resolved = resolvePolicy(policy);
    const codes = catalogCodes(catalog);
    const incumbents = selectDiverseCandidates(candidates, resolved);
    const polished = incumbents.map(incumbent => {
      let best = incumbent;
      for (let pass = 0; pass < 12; pass += 1) {
        const active = Object.keys(best.recipe).sort(compareText);
        let next = best;
        for (const from of active) {
          const fromCells = Math.round(best.recipe[from] / resolved.gridGpl);
          for (const to of codes) {
            if (from === to) continue;
            const toCells = Math.round((best.recipe[to] || 0) / resolved.gridGpl);
            // Whole-dose transfers can replace a pigment even at the support limit.
            const steps = new Set([fromCells]);
            if (toCells || active.length < resolved.maxActive) {
              steps.add(toCells ? 1 : resolved.minCells);
              steps.add(4);
              steps.add(16);
            }
            for (const cells of steps) {
              const left = fromCells - cells;
              if (left < 0 || (left > 0 && left < resolved.minCells) || toCells + cells < resolved.minCells) continue;
              const recipe = { ...best.recipe, [to]: (toCells + cells) * resolved.gridGpl };
              if (left) recipe[from] = left * resolved.gridGpl;
              else delete recipe[from];
              const ordered = Object.fromEntries(Object.keys(recipe).sort(compareText).map(code => [code, recipe[code]]));
              const metrics = evaluate(ordered, catalog);
              const score = metricScore(metrics);
              if (score < candidateScore(next) && mayReplace(best.metrics, metrics)) {
                next = { recipe: ordered, supportKey: recipeSupportKey(ordered), metrics, score, modelOnly: true };
              }
            }
          }
        }
        if (next === best) break;
        best = next;
      }
      return best;
    });
    const selected = selectImprovements(incumbents, polished, resolved, mayReplace);
    return selectImprovements(selected, selected.map(candidate =>
      refineJointDoses(candidate, evaluate, catalog, resolved, mayReplace)), resolved, mayReplace);
  }

  function searchCandidates(options, seeds, evaluate, policy) {
    const input = normalizeSearchArguments(options, seeds, evaluate, policy);
    if (typeof input.evaluate !== 'function') throw new TypeError('searchCandidates requires an evaluate callback');

    const resolved = resolvePolicy(input.policy);
    const codes = catalogCodes(input.catalog);
    if (!codes.length) return [];

    const allowedCodes = new Set(codes);
    const seedList = Array.isArray(input.seeds) ? input.seeds : input.seeds ? [input.seeds] : [];
    const canonicalSeeds = seedList.map(seed => canonicalizeDoseRecipe(
      Object.fromEntries(positiveEntries(seed && seed.recipe ? seed.recipe : seed, allowedCodes)
        .map(({ code, dose }) => [code, dose])),
      resolved
    ));

    const candidates = supportList(codes, canonicalSeeds, resolved, input.maxSupports).map(support => {
      const supportKey = support.join('|');
      const matchingSeed = support.length > 2
        ? canonicalSeeds
          .filter(seed => recipeSupportKey(seed) === supportKey)
          .map(seed => ({ ...evaluateCanonical(seed, input.evaluate, input.catalog), supportKey }))
          .sort(compareCandidates)[0]
        : null;
      const evaluated = refineWithinSupport(
        matchingSeed ? matchingSeed.recipe : Object.fromEntries(support.map(code => [code, 1])),
        support,
        input.evaluate,
        input.catalog,
        resolved,
        input.maxRefinementSteps
      );

      return {
        recipe: evaluated.recipe,
        supportKey,
        metrics: evaluated.metrics,
        score: evaluated.score,
        modelOnly: true
      };
    });

    return selectDiverseCandidates(candidates, resolved).map(candidate => ({ ...candidate, modelOnly: true }));
  }

  return {
    canonicalizeDoseRecipe,
    recipeSupportKey,
    supportDistance,
    selectDiverseCandidates,
    createSupportSampler,
    selectImprovements,
    refineGridCandidates,
    searchCandidates
  };
}));
