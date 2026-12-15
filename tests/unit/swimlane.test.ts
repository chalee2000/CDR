import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { activeInteractions, buildDataset, isComm } from '../../src/lib/dataset';
import { parseWorkbook } from '../../src/lib/parsers';
import { generateSamples, SAMPLE_TARGETS } from '../../src/lib/samples/generate';
import { DEFAULT_SETTINGS, type Dataset } from '../../src/lib/types';
import { busiestDay, contactsBetween, defaultLanes, handsetOf, handsetsBetween, laneKey, swimlane, targetLanes, type LaneRef } from '../../src/lib/analysis/swimlane';
import { dayKey } from '../../src/lib/time';
import { describeLanes, swimlaneOption } from '../../src/components/swimlaneOption';
import { CATEGORICAL, CHROME } from '../../src/lib/palette';
import type { PersonProfile, ProfileMap } from '../../src/lib/profiles';

const settings = DEFAULT_SETTINGS;
const datasets: Dataset[] = generateSamples().map((wb, i) => {
  const out = parseWorkbook(wb, 'local');
  if (out.kind !== 'ok') throw new Error('sample did not parse');
  return buildDataset(out.drafts[0], i);
});
const [A, B, C] = datasets;
const X1 = '0860000111';
const X2 = '0950000222';
const FROM = Date.UTC(2026, 6, 1);
const TO = Date.UTC(2026, 8, 1);
const num = (id: string) => laneKey({ kind: 'number', id });
const lanes = defaultLanes(datasets, settings, FROM, TO);

describe('swimlane lanes', () => {
  it('starts with the targets, then contacts shared by two targets or more', () => {
    expect(targetLanes(datasets).map((l) => l.id)).toEqual([SAMPLE_TARGETS.A, SAMPLE_TARGETS.B, SAMPLE_TARGETS.C]);
    expect(lanes.slice(0, 3)).toEqual(targetLanes(datasets));
    expect(lanes.slice(3).map((l) => l.id).sort()).toEqual([X1, X2].sort());
  });

  it('suggests contacts by how many targets they reach, people only', () => {
    const list = contactsBetween(datasets, settings, FROM, TO);
    expect(list.slice(0, 2).map((c) => c.peer).sort()).toEqual([X1, X2].sort());
    expect(list.every((c) => !Object.values(SAMPLE_TARGETS).includes(c.peer))).toBe(true);
    expect(list.every((c, i) => i === 0 || list[i - 1].targets >= c.targets)).toBe(true);
  });

  it('lists handsets once, an IMEISV and its IMEI as one', () => {
    const list = handsetsBetween(datasets, settings, FROM, TO);
    expect(new Set(list.map((h) => h.imei)).size).toBe(list.length);
    const cHandsets = list.filter((h) => h.numbers.includes(SAMPLE_TARGETS.C));
    expect(cHandsets).toHaveLength(1);
    expect(cHandsets[0].imei).toHaveLength(15);
  });
});

describe('swimlane chart', () => {
  const chart = swimlane(datasets, settings, lanes, FROM, TO, 24);
  const keys = new Set(lanes.map(laneKey));

  it('draws each call between two targets once, from the caller', () => {
    const inB = activeInteractions(B, settings).filter((i) => i.service === 'call' && i.peer === SAMPLE_TARGETS.C);
    const bc = chart.links.filter((l) => [l.from, l.to].sort().join() === [num(SAMPLE_TARGETS.B), num(SAMPLE_TARGETS.C)].sort().join());
    expect(inB.length).toBeGreaterThan(0);
    expect(bc).toHaveLength(inB.length);
    for (const l of bc) {
      expect(l.records.map((r) => r.ds).sort()).toEqual([B.id, C.id].sort());
      const own = l.records.find((r) => r.ds === B.id)!.it;
      expect(l.from).toBe(own.direction === 'out' ? num(SAMPLE_TARGETS.B) : num(SAMPLE_TARGETS.C));
    }
  });

  it('draws calls with a shared contact on its own lane', () => {
    const toX1 = chart.links.filter((l) => l.from === num(X1) || l.to === num(X1));
    const others = new Set(toX1.map((l) => (l.from === num(X1) ? l.to : l.from)));
    expect(others).toEqual(new Set([num(SAMPLE_TARGETS.A), num(SAMPLE_TARGETS.B)]));
    expect(chart.links.every((l) => keys.has(l.from) && keys.has(l.to) && l.from !== l.to)).toBe(true);
    expect(chart.links.every((l, i) => i === 0 || chart.links[i - 1].ts <= l.ts)).toBe(true);
  });

  it('marks calls and SMS with numbers off the chart on the target lane', () => {
    expect(chart.marks.length).toBeGreaterThan(0);
    for (const m of chart.marks) {
      expect(isComm(m.it)).toBe(true);
      expect(m.it.peer && keys.has(num(m.it.peer)) && num(m.it.peer) !== m.lane).toBeFalsy();
    }
    const commA = activeInteractions(A, settings).filter(isComm).length;
    const onA = chart.marks.filter((m) => m.lane === num(SAMPLE_TARGETS.A)).length;
    const linksA = chart.links.filter((l) => l.records.some((r) => r.ds === A.id)).length;
    expect(onA + linksA).toBe(commA);
  });

  it("shows A's three days without records, and only on lanes whose records we hold", () => {
    const silent = chart.gaps.filter((g) => g.lane === num(SAMPLE_TARGETS.A) && g.hours >= 72);
    expect(silent).toHaveLength(1);
    expect(silent[0].from).toBeLessThanOrEqual(Date.UTC(2026, 7, 10, 8));
    expect(silent[0].to).toBeGreaterThanOrEqual(Date.UTC(2026, 7, 13, 10));
    expect(chart.gaps.every((g) => g.lane !== num(X1) && g.lane !== num(X2))).toBe(true);
  });

  it('clips stretches without records to the window', () => {
    const from = Date.UTC(2026, 7, 11, 12);
    const to = Date.UTC(2026, 7, 12, 12);
    const day = swimlane(datasets, settings, lanes, from, to, 3);
    const a = day.gaps.filter((g) => g.lane === num(SAMPLE_TARGETS.A));
    expect(a).toEqual([expect.objectContaining({ from, to })]);
    expect(a[0].hours).toBeGreaterThan(72);
    expect(day.links.every((l) => l.ts >= from && l.ts < to)).toBe(true);
  });

  it('gives each lane one site at a time', () => {
    for (const lane of new Set(chart.sites.map((s) => s.lane))) {
      const runs = chart.sites.filter((s) => s.lane === lane);
      runs.forEach((r, i) => {
        expect(r.to).toBeGreaterThanOrEqual(r.from);
        // Two records of the same moment may name different cells.
        if (i) expect(r.from).toBeGreaterThanOrEqual(runs[i - 1].to);
      });
    }
    expect(chart.sites.some((s) => s.lane === num(SAMPLE_TARGETS.C))).toBe(true);
  });

  it("puts a handset's records on its own lane, and joins it with the number's lane on the other side", () => {
    const cPhone = handsetsBetween(datasets, settings, FROM, TO).find((h) => h.numbers.includes(SAMPLE_TARGETS.C))!.imei;
    const withPhone: LaneRef[] = [...lanes, { kind: 'imei', id: cPhone }];
    const chart2 = swimlane(datasets, settings, withPhone, FROM, TO, 24);
    const phone = laneKey({ kind: 'imei', id: cPhone });
    const bc = chart2.links.filter((l) => l.records.some((r) => r.ds === B.id) && l.records.some((r) => r.ds === C.id));
    const before = chart.links.filter((l) => l.records.length === 2 && l.records.some((r) => r.ds === C.id) && l.records.some((r) => r.ds === B.id));
    expect(bc).toHaveLength(before.length);
    expect(bc.every((l) => l.from === phone || l.to === phone)).toBe(true);
    // The handset's lane gets the handset's records, and its sites.
    const cWithPhone = activeInteractions(C, settings).filter((i) => isComm(i) && handsetOf(i) === cPhone).length;
    const onPhone = chart2.marks.filter((m) => m.lane === phone).length + chart2.links.filter((l) => l.records.some((r) => r.ds === C.id && handsetOf(r.it) === cPhone)).length;
    expect(onPhone).toBe(cWithPhone);
    expect(chart2.sites.some((s) => s.lane === phone)).toBe(true);
  });

  it('picks the day with the most links between lanes', () => {
    const day = busiestDay(datasets, settings)!;
    const count = (d: string) => chart.links.filter((l) => dayKey(l.ts) === d).length;
    const best = Math.max(...chart.links.map((l) => count(dayKey(l.ts))));
    expect(count(day)).toBe(best);
    expect(busiestDay([], settings)).toBeUndefined();
  });
});

describe('swimlane chart drawing', () => {
  // The chart's colours and text measuring look at the page; a bare stand-in is enough here.
  beforeAll(() => {
    vi.stubGlobal('document', { documentElement: {}, createElement: () => ({ getContext: () => null }) });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
  });
  afterAll(() => vi.unstubAllGlobals());

  type Item = (params: { dataIndex: number; coordSys: typeof cs }, api: unknown) => { children: unknown[] } | null;
  const cs = { x: 200, y: 36, width: 1000, height: 5 * 62 };
  // Zoomed into the last week: everything earlier lies left of the plot, where the lane names are.
  const z0 = TO - 7 * 86_400_000;
  const api = {
    coord: ([ts, lane]: number[]) => [cs.x + ((ts - z0) / (TO - z0)) * cs.width, cs.y + (lane + 0.5) * 62],
    size: () => [0, 62],
  };

  it('draws every series whole, so the plot always clips it, and removes what is zoomed out of view', () => {
    const chart = swimlane(datasets, settings, lanes, FROM, TO, 24);
    const views = describeLanes(lanes, datasets, {}, new Map(), 'light');
    const drawn = swimlaneOption({ lanes: views, chart, events: [], highlights: [], from: FROM, to: TO, mode: 'light', year: 'ce', nameOf: () => undefined, fileOf: () => '' });
    const series = (drawn.option as { series: { id: string; progressive?: number; renderItem: Item }[] }).series;
    // ECharts does not clip a series it draws a few hundred items at a time (3,000 or more).
    for (const s of series) expect(s.progressive, s.id).toBe(0);
    const render = (id: string, dataIndex: number) => series.find((s) => s.id === id)!.renderItem({ dataIndex, coordSys: cs }, api);
    render('lanes', 0);

    // Out of view: null, not an empty group, which ECharts takes as "keep the old drawing".
    for (const [id, list] of [['marks', drawn.marks], ['links', drawn.links]] as const) {
      const early = list.findIndex((m) => m.ts < z0 - 86_400_000);
      const late = list.findIndex((m) => m.ts > z0 + 86_400_000);
      expect(early, id).toBeGreaterThanOrEqual(0);
      expect(late, id).toBeGreaterThanOrEqual(0);
      expect(render(id, early), id).toBeNull();
      expect(render(id, late)?.children.length, id).toBeGreaterThan(0);
    }
    const earlySite = chart.sites.filter((s) => lanes.some((l) => laneKey(l) === s.lane)).findIndex((s) => s.to < z0 - 86_400_000);
    expect(earlySite).toBeGreaterThanOrEqual(0);
    expect(render('sites', earlySite)).toBeNull();
  });

  it('gives each person a colour of their own, one person one colour, grey once the colours run out', () => {
    const P = CATEGORICAL.light;
    const colors = (refs: LaneRef[], profiles: ProfileMap = {}) => describeLanes(refs, datasets, profiles, new Map(), 'light').map((v) => v.color);
    const contacts = lanes.slice(3).map((l) => l.id);
    expect(contacts.sort()).toEqual([X1, X2].sort());
    // Targets keep their files' colours; the contacts take the slots no file uses, in lane order.
    expect(colors(lanes)).toEqual([P[0], P[1], P[2], P[3], P[4]]);
    // Invented profiles: one ID card on both contacts, or a contact named as target A.
    const person = (number: string, more: Partial<PersonProfile>): PersonProfile => ({ number, updatedAt: 0, ...more });
    const sameId = { [X1]: person(X1, { nationalId: '1111111111119' }), [X2]: person(X2, { nationalId: '1111111111119' }) };
    expect(colors(lanes, sameId).slice(3)).toEqual([P[3], P[3]]);
    const asA = { [SAMPLE_TARGETS.A]: person(SAMPLE_TARGETS.A, { firstName: 'นายสมมติ', lastName: 'หนึ่ง' }), [lanes[3].id]: person(lanes[3].id, { firstName: 'นายสมมติ', lastName: ' หนึ่ง' }) };
    expect(colors(lanes, asA).slice(3)).toEqual([P[0], P[3]]);
    // Seven contacts, five colours left: the last two are grey (never a colour twice).
    const many: LaneRef[] = [...lanes.slice(0, 3), ...Array.from({ length: 7 }, (_, i) => ({ kind: 'number' as const, id: `089000070${i}` }))];
    const seven = colors(many).slice(3);
    expect(seven.slice(0, 5)).toEqual(P.slice(3));
    expect(seven.slice(5)).toEqual([CHROME.light.ink2, CHROME.light.ink2]);
  });
});
