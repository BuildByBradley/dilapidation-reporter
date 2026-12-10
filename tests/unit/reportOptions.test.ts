import { describe, expect, it } from 'vitest';
import { inReport, parseReportOptions, reportCoverage, reportQuery } from '../../src/lib/report';

describe('report options (defect types + status)', () => {
  it('round-trip through the report address and ignore anything unknown', () => {
    const o = { scope: 'outstanding' as const, types: ['incomplete' as const, 'latentDefect' as const] };
    expect(reportQuery(o)).toBe('types=incomplete,latentDefect&items=outstanding');
    expect(parseReportOptions(reportQuery(o))).toEqual(o);
    expect(parseReportOptions('')).toEqual({ scope: 'all', types: [] });
    expect(parseReportOptions('types=bogus,incomplete&items=nope')).toEqual({ scope: 'all', types: ['incomplete'] });
    expect(reportQuery({ scope: 'all', types: [] })).toBe('');
  });
  it('either or both defect types: a finding with any ticked type is in; status filters on top', () => {
    const inc = { incomplete: true }, lat = { latentDefect: true }, both = { incomplete: true, latentDefect: true, completed: true }, none = {};
    const pick = (o: Parameters<typeof inReport>[1]) => [inc, lat, both, none].map((x) => inReport(x, o));
    expect(pick({ scope: 'all', types: [] })).toEqual([true, true, true, true]);
    expect(pick({ scope: 'all', types: ['incomplete'] })).toEqual([true, false, true, false]);
    expect(pick({ scope: 'all', types: ['latentDefect'] })).toEqual([false, true, true, false]);
    expect(pick({ scope: 'all', types: ['incomplete', 'latentDefect'] })).toEqual([true, true, true, false]);
    expect(pick({ scope: 'outstanding', types: ['incomplete', 'latentDefect'] })).toEqual([true, true, false, false]);
  });
  it('describes the report for the cover and file names', () => {
    expect(reportCoverage({ scope: 'all', types: [] })).toEqual({ heading: null, scope: null, slug: '' });
    expect(reportCoverage({ scope: 'all', types: ['latentDefect'] }).heading).toBe('Latent defects');
    expect(reportCoverage({ scope: 'completed', types: ['incomplete', 'latentDefect'] }))
      .toEqual({ heading: 'Incomplete items and latent defects', scope: 'Completed items only', slug: 'incomplete-latent-defects-completed' });
  });
});
