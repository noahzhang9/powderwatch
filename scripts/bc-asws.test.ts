import { describe, expect, it } from 'vitest';
import { bcColumn, pstDailyMedians, pstStartReadings, splitCsvLine } from './bc-asws';

// The shape of BC's PC.csv: hourly UTC rows, one column per station (values from 3A20P and 3A25P, 2026-11-30).
const PC = [
  'DATE(UTC),3A20P Callaghan Creek,"3A25P Squamish River Upper"',
  '2026-11-30 05:00,735,891',
  '2026-11-30 06:00,735,892',
  '2026-11-30 07:00,736,',
  '2026-11-30 08:00,736,891',
  '2026-11-30 09:00,737,x',
  '2026-11-30 10:00,737,893',
  '2026-11-30 11:00,738,895',
  '2026-11-30 19:00,739,897',
  '',
].join('\n');

describe('BC ASWS files', () => {
  it('splits quoted cells', () => {
    expect(splitCsvLine('a,"b, c",d')).toEqual(['a', 'b, c', 'd']);
  });

  it("reads one station's finite readings; null when the file has no column for it", () => {
    const rows = bcColumn(PC, '3A25P')!;
    expect(rows.map((r) => r.v)).toEqual([891, 892, 891, 893, 895, 897]); // blank and non-numeric cells dropped
    expect(rows[0]).toEqual({ utcMs: Date.parse('2026-11-30T05:00:00Z'), date: '2026-11-30', v: 891 });
    expect(bcColumn(PC, '3A99P')).toBeNull();
    expect(bcColumn('DATE(UTC),3A20P Callaghan Creek\n2026-11-30,12\n', '3A20P')).toEqual([{ utcMs: null, date: '2026-11-30', v: 12 }]);
  });

  it('takes the median of each PST day (UTC rows shifted 8 h)', () => {
    // 05:00–07:00 UTC fall on Nov 29 PST, 08:00 onwards on Nov 30.
    expect(pstDailyMedians(bcColumn(PC, '3A20P')!)).toEqual(new Map([['2026-11-29', 735], ['2026-11-30', 737]]));
    expect(pstDailyMedians([{ utcMs: null, date: '2026-11-30', v: 4 }])).toEqual(new Map([['2026-11-30', 4]]));
  });

  it('reads an accumulation at the start of each PST day, from the hours within 2 h of 00:00 PST', () => {
    // 06:00–10:00 UTC around 08:00 UTC (00:00 PST Nov 30): 735, 736, 736, 737, 737.
    expect(pstStartReadings(bcColumn(PC, '3A20P')!)).toEqual(new Map([['2026-11-30', 736]]));
    // A missing and a bad hour don't move it: 892, 891, 893.
    expect(pstStartReadings(bcColumn(PC, '3A25P')!)).toEqual(new Map([['2026-11-30', 892]]));
    // Just before midnight PST (07:00 UTC) belongs to the day it is about to open; date-only rows are left out.
    expect(pstStartReadings([{ utcMs: Date.parse('2026-12-01T07:00:00Z'), date: '2026-12-01', v: 1 }])).toEqual(new Map([['2026-12-01', 1]]));
    expect(pstStartReadings([{ utcMs: null, date: '2026-12-01', v: 1 }]).size).toBe(0);
    expect(pstStartReadings([{ utcMs: Date.parse('2026-12-01T12:00:00Z'), date: '2026-12-01', v: 1 }]).size).toBe(0);
  });
});
