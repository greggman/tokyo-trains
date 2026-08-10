/**
 * The legend's two-level filter rule.
 *
 * Worth testing away from the DOM because the rule is asymmetric on purpose —
 * an unticked box means "no opinion", not "hide" — and every plausible-looking
 * simplification of it (intersect the two levels, union them, treat a company as
 * shorthand for its lines) breaks one of these cases.
 */
import {test, suite} from 'node:test';
import assert from 'node:assert/strict';
import {resolveLineFilter, type FilterGroup} from '../src/ui/filter.ts';

const GROUPS: FilterGroup[] = [
  {operator: 'Toei', styles: [0, 1, 2]},
  {operator: 'Metro', styles: [3, 4]},
  {operator: 'Odakyu', styles: [5]},
];

const shown = (companies: string[], lines: number[]) =>
  resolveLineFilter(GROUPS, new Set(companies), new Set(lines));

suite('legend filter', () => {
  test('nothing ticked shows everything', () => {
    // Null, not the full set: the caller uses it to skip the work and to leave
    // basemap styles alone.
    assert.equal(shown([], []), null);
  });

  test('a company alone shows all of its lines', () => {
    assert.deepEqual(shown(['Toei'], []), new Set([0, 1, 2]));
  });

  test('a company plus one of its lines narrows to that line', () => {
    // The company stays ticked. Requiring it to be unticked first is the thing
    // this rule exists to avoid.
    assert.deepEqual(shown(['Toei'], [1]), new Set([1]));
  });

  test('a line without its company shows just that line', () => {
    assert.deepEqual(shown([], [4]), new Set([4]));
  });

  test('ticking a line of one company does not narrow another', () => {
    // Metro is ticked with no lines of its own, so it stays whole even though
    // some *other* company has a line ticked.
    assert.deepEqual(shown(['Toei', 'Metro'], [1]), new Set([1, 3, 4]));
  });

  test('companies and loose lines combine', () => {
    assert.deepEqual(shown(['Odakyu'], [3]), new Set([5, 3]));
  });

  test('a filter that resolves to nothing is not the same as no filter', () => {
    // An operator with no lines cannot contribute any, but the user did express
    // an opinion — so this hides everything rather than showing everything.
    const groups: FilterGroup[] = [{operator: 'Empty', styles: []}];
    assert.deepEqual(
      resolveLineFilter(groups, new Set(['Empty']), new Set()),
      new Set(),
    );
  });
});
