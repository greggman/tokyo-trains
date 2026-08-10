/**
 * Which lines a set of legend checkboxes means.
 *
 * The rule, in one sentence: an unticked box is *no opinion*, not "hide this".
 *
 *   nothing ticked anywhere              every line
 *   a company, none of its lines         all of that company's lines
 *   a company and some of its lines      only those lines
 *   lines without their company          exactly those lines
 *
 * Two properties fall out of that and are the point of it. Showing one company
 * is a single click. Narrowing from a company to one of its lines never requires
 * first unticking the company — which is what a plain "AND" of the two levels
 * would force, and is the thing that makes most two-level filters annoying.
 *
 * A pure function over plain data so the rule can be tested without a DOM; the
 * checkbox wiring in app.ts does nothing but collect the two sets.
 */

export interface FilterGroup {
  operator: string;
  /** Line-style indices belonging to this operator. */
  styles: number[];
}

/**
 * @returns the styles to show, or null meaning "no filter — show everything".
 *   Null rather than a set of all styles so callers can skip the work entirely,
 *   and so the basemap is never accidentally treated as a filtered-in line.
 */
export function resolveLineFilter(
  groups: FilterGroup[],
  checkedCompanies: ReadonlySet<string>,
  checkedLines: ReadonlySet<number>,
): Set<number> | null {
  if (checkedCompanies.size === 0 && checkedLines.size === 0) return null;

  const visible = new Set<number>();
  for (const {operator, styles} of groups) {
    const own = styles.filter(style => checkedLines.has(style));
    // A ticked company with no ticked lines of its own means all of them.
    const chosen =
      own.length === 0 && checkedCompanies.has(operator) ? styles : own;
    for (const style of chosen) visible.add(style);
  }
  return visible;
}
