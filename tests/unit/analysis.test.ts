import { describe, expect, it } from 'vitest';
import readXlsxFile from 'read-excel-file/universal';
import { buildDataset } from '../../src/lib/dataset';
import { parseWorkbook } from '../../src/lib/parsers';
import { generateSamples, SAMPLE_TARGETS } from '../../src/lib/samples/generate';
import { DEFAULT_SETTINGS, type Dataset, type Interaction } from '../../src/lib/types';
import { contactStats } from '../../src/lib/analysis/contacts';
import { coLocations, commonContacts, directLinks, relayChains, sharedDevices } from '../../src/lib/analysis/cross';
import { deviceStats } from '../../src/lib/analysis/devices';
import { activeInteractions } from '../../src/lib/dataset';
import { areaKey, areaPoint, CoordResolver, homeWorkCandidates, peerSites, siteStats, stays, type PeerSite } from '../../src/lib/analysis/locations';
import { escapeHtml } from '../../src/components/download';
import { mark, markHtml, peerSiteLines, recordWhat, siteLines } from '../../src/lib/analysis/mapLines';
import { buildNetwork, DEFAULT_NETWORK_OPTIONS, egoNetwork } from '../../src/lib/analysis/network';
import { summarize } from '../../src/lib/analysis/summary';
import { dailySeries, hourProfile, silences } from '../../src/lib/analysis/temporal';
import { allBursts, burstNetwork, burstPeers, findBursts, simultaneousBursts } from '../../src/lib/analysis/bursts';
import { analysisTables, exportAnalysisXlsx } from '../../src/lib/export/excel';
import { toCsv } from '../../src/lib/export/csv';
import { dayKey, fmtDateTime, fmtSeconds } from '../../src/lib/time';

const settings = DEFAULT_SETTINGS;
const datasets: Dataset[] = generateSamples().map((wb, i) => {
  const out = parseWorkbook(wb, 'local');
  if (out.kind !== 'ok') throw new Error('sample did not parse');
  return buildDataset(out.drafts[0], i);
});
const [A, B, C] = datasets;

describe('per-target analysis', () => {
  it('summarises calls, SMS and data consistently with the records', () => {
    const s = summarize(C, settings);
    const calls = C.interactions.filter((i) => i.service === 'call');
    expect(s.callsOut + s.callsIn + s.callsFwd).toBe(calls.length);
    expect(s.callsAnswered + s.callsUnanswered).toBe(calls.filter((i) => i.answered !== undefined).length);
    expect(s.dataSessions).toBe(C.interactions.filter((i) => i.service === 'data').length);
    expect(s.provinces).toContain('กรุงเทพมหานคร');
  });

  it('ranks contacts and keeps raw spellings of international numbers', () => {
    const contacts = contactStats(A, settings);
    expect(contacts[0].peer).toBe('0860000111');
    const mm = contacts.find((c) => c.kind === 'intl')!;
    expect(mm.peer).toBe('+959400000555');
    expect(mm.rawValues.length).toBeGreaterThan(0);
  });

  it('exposes the on-net peer handset and position', () => {
    const p = contactStats(C, settings).find((c) => c.peer === '0640000404')!;
    expect(p.peerImeis).toContain('35555500001001');
    expect(p.peerSites.length).toBeGreaterThan(0);
  });

  it('finds the silence, the burst and builds full daily series', () => {
    const gaps = silences(A, settings);
    // The phone is silent 2026-08-10 08:00 -> 2026-08-13 10:00 in the sample.
    expect(gaps[0].hours).toBeGreaterThan(74);
    expect(dayKey(gaps[0].from) <= '2026-08-10').toBe(true);
    expect(dayKey(gaps[0].to) >= '2026-08-13').toBe(true);
    const days = dailySeries(C, settings);
    expect(days).toHaveLength(62);
    const prof = hourProfile(A, settings);
    expect(prof.heat.flat().reduce((x, y) => x + y, 0)).toBe(prof.comm.reduce((x, y) => x + y, 0));
  });

  it('finds sites, the home candidate and the travel route', () => {
    const resolver = new CoordResolver();
    const sites = siteStats(A, settings, resolver);
    expect(sites).toHaveLength(4);
    expect(sites.every((s) => s.coord?.source === 'approx')).toBe(true);
    expect(homeWorkCandidates(A, settings, sites).home?.site.label).toBe('บ้านจำลองแม่สาย');
    const cSites = siteStats(C, settings, resolver);
    expect(cSites.every((s) => s.coord?.source === 'file')).toBe(true);
    const route = stays(C, settings, 'province').map((s) => s.area);
    expect(route).toContain('กรุงเทพมหานคร');
    expect(route).toContain('ชุมพร');
  });

  it('tells how long the calls at each place lasted, and lists the other party\'s records there', () => {
    const talked = (it: Interaction) => (it.service === 'call' && it.answered === true ? (it.durationSec ?? 0) : 0);
    const items = activeInteractions(C, settings);
    const peers = peerSites(C, settings, new CoordResolver());
    expect(peers.length).toBeGreaterThan(0);
    for (const s of peers) {
      expect(s.items).toHaveLength(s.count);
      for (let i = 1; i < s.items.length; i++) expect(s.items[i].ts).toBeGreaterThanOrEqual(s.items[i - 1].ts);
      expect(s.calls).toBe(s.items.filter((it) => it.service === 'call').length);
      expect(s.talkSec).toBe(s.items.reduce((n, it) => n + talked(it), 0));
      expect(s.items[0].ts).toBe(s.firstTs);
      expect(s.items[s.items.length - 1].ts).toBe(s.lastTs);
    }
    // Every record with the other party's position is on exactly one of them.
    expect(peers.reduce((n, s) => n + s.count, 0)).toBe(items.filter((it) => it.peerObs?.cell).length);
    // The target's own places add up to the target's located calls.
    const sites = siteStats(C, settings, new CoordResolver());
    const located = items.filter((it) => it.targetObs?.cell && it.source !== 'WIFI');
    expect(sites.reduce((n, s) => n + s.talkSec, 0)).toBe(located.reduce((n, it) => n + talked(it), 0));
    expect(sites.reduce((n, s) => n + s.calls, 0)).toBe(located.filter((it) => it.service === 'call').length);
    // Seconds spelt out.
    expect(fmtSeconds(45)).toBe('45 วินาที');
    expect(fmtSeconds(0)).toBe('0 วินาที');
    expect(fmtSeconds(200)).toBe('0:03:20 (200 วินาที)');
    expect(fmtSeconds(3723)).toBe('1:02:03 (3,723 วินาที)');
    expect(fmtSeconds(undefined)).toBe('-');
  });

  it('says on a map popup how many seconds each call lasted', () => {
    const at = Date.UTC(2026, 9, 5, 8, 10, 57);
    const rec = (over: Partial<Interaction>): Interaction => ({ id: 1, ts: at, service: 'call', direction: 'out', answered: true, durationSec: 45, peer: '0870000001', peerKind: 'mobile', rawType: 'MOC', source: 'IMS', rowRefs: [], ...over });
    const place = (items: Interaction[]): PeerSite => ({
      key: 'k',
      label: 'ร้านสมมติ',
      tumbol: 'ตำบลสมมติ',
      province: 'จังหวัดสมมติ',
      count: items.length,
      inferred: items.length,
      peers: [{ peer: '0870000001', count: items.length }],
      firstTs: items[0].ts,
      lastTs: items[items.length - 1].ts,
      items,
      calls: items.filter((it) => it.service === 'call').length,
      talkSec: items.reduce((n, it) => n + (it.service === 'call' && it.answered ? (it.durationSec ?? 0) : 0), 0),
    });
    const named = (n: string) => n;
    const none = () => undefined;
    // One call: when it was and how long it lasted, in place of first and last.
    const one = peerSiteLines(place([rec({})]), '0890000001', named, none, 'ce');
    expect(one).toContain('เวลา 05/10/2026 08:10:57 · โทรออก · ใช้สาย 45 วินาที');
    expect(one.some((l) => l.startsWith('ครั้งแรก'))).toBe(false);
    expect(peerSiteLines(place([rec({ durationSec: 200, direction: 'in' })]), '0890000001', named, none, 'ce')).toContain('เวลา 05/10/2026 08:10:57 · โทรเข้า · ใช้สาย 0:03:20 (200 วินาที)');
    expect(peerSiteLines(place([rec({ answered: false, durationSec: 0 })]), '0890000001', named, none, 'ce')).toContain('เวลา 05/10/2026 08:10:57 · โทรออก (ไม่สำเร็จ) · ไม่ได้คุย (0 วินาที)');
    expect(peerSiteLines(place([rec({ service: 'sms', durationSec: undefined, answered: undefined })]), '0890000001', named, none, 'ce')).toContain('เวลา 05/10/2026 08:10:57 · ส่ง SMS');
    // Several: the time talked in all, each record with its seconds (the first six), then first and last.
    const many = Array.from({ length: 8 }, (_, i) => rec({ id: i, ts: at + i * 60_000, durationSec: 10 * (i + 1) }));
    const lines = peerSiteLines(place(many), '0890000001', named, none, 'ce');
    expect(lines).toContain('เวลาสนทนารวม 0:06:00 (360 วินาที) จาก 8 สาย');
    expect(lines).toContain('• 05/10/2026 08:10:57 · 0870000001 · โทรออก · ใช้สาย 10 วินาที');
    expect(lines.filter((l) => l.startsWith('•'))).toHaveLength(6);
    expect(lines).toContain('และอีก 2 รายการ');
    expect(lines).toContain('ครั้งแรก 05/10/2026 08:10:57');
    expect(lines).toContain('ล่าสุด 05/10/2026 08:17:57');
    // The target's own place: the time talked there.
    const site = siteStats(C, settings, new CoordResolver()).find((x) => x.calls > 0)!;
    expect(siteLines(site, C.target, named, 'ce').some((l) => l.startsWith('เวลาสนทนารวม') && l.endsWith(`จาก ${site.calls.toLocaleString('th-TH')} สาย`))).toBe(true);
  });

  it('marks the phone numbers, names and warning of a map popup, and nothing else, for their colours', () => {
    const span = (n: string, kind = 'tel') => `<span class="map-${kind}">${n}</span>`;
    for (const n of ['0870000001', '191', '+959400000555', '*123#']) expect(markHtml(mark('tel', n))).toBe(span(n));
    expect(markHtml(mark('tel', 'SHOP24'))).toBe('SHOP24');
    // A name is free text: neither HTML in it nor the marks' own characters get through.
    expect(markHtml(escapeHtml(mark('name', 'สมมติ <b>ก</b>\uE003\uE000 ข')))).toBe(span('สมมติ &lt;b&gt;ก&lt;/b&gt; ข', 'name'));
    // 191 as a number is marked; 191 seconds, the counts and the times are not.
    const at = Date.UTC(2026, 9, 5, 8, 10, 57);
    const rec = (id: number): Interaction => ({ id, ts: at + id * 60_000, service: 'call', direction: 'out', answered: true, durationSec: 191, peer: '191', peerKind: 'shortcode', rawType: 'MOC', source: 'IMS', rowRefs: [] });
    const place: PeerSite = { key: 'k', label: 'ร้านสมมติ', count: 2, inferred: 0, peers: [{ peer: '191', count: 2 }], firstTs: at, lastTs: at + 60_000, items: [rec(0), rec(1)], calls: 2, talkSec: 382 };
    const lines = peerSiteLines(place, '0890000001', (n) => `${mark('tel', n)} ${mark('name', 'นายสมมติ ทดสอบ')}`, () => mark('name', 'ชื่อสมมติ'), 'ce', mark).map(markHtml);
    expect(lines[0]).toBe(`${span('ตำแหน่งของคู่สาย — ไม่ใช่ตำแหน่งของเป้าหมาย', 'note')} ${span('0890000001')} ${span('นายสมมติ ทดสอบ', 'name')}`);
    expect(lines).toContain(`คู่สาย: ${span('191')} (2) ${span('ชื่อสมมติ', 'name')}`);
    expect(lines).toContain(`• 05/10/2026 08:10:57 · ${span('191')} · โทรออก · ใช้สาย 0:03:11 (191 วินาที)`);
    expect(lines.join('').match(/<span/g)).toHaveLength(7);
    // Not marked unless asked to be.
    expect(peerSiteLines(place, '0890000001', (n) => n, () => undefined, 'ce')[0]).toBe('ตำแหน่งของคู่สาย — ไม่ใช่ตำแหน่งของเป้าหมาย 0890000001');
  });

  it('lists each record with the other party on a place of the target with at most five records', () => {
    const at = (ts: number) => fmtDateTime(ts, 'ce');
    const sitesB = siteStats(B, settings, new CoordResolver());
    // A few records: each one with its time, the other party (and the name typed in for it) and its seconds.
    const few = sitesB.find((s) => s.label === 'ตลาดจำลองจตุจักร')!;
    expect(few.count).toBe(4);
    const peer = few.items.find((it) => it.peer)!.peer!;
    const named = (n: string) => (n === peer ? `${n} นายสมมติ ทดสอบ` : n);
    const lines = siteLines(few, B.target, named, 'ce');
    const listed = lines.filter((l) => l.startsWith('•'));
    expect(listed).toEqual(few.items.map((it) => `• ${at(it.ts)} · ${named(it.peer!)} · ${recordWhat(it)}`));
    expect(listed.some((l) => l.includes(`${peer} นายสมมติ ทดสอบ · `))).toBe(true);
    expect(lines).toContain(`ครั้งแรก ${at(few.firstTs)}`);
    // One record: its time and the other party, in place of the first and last.
    const one = sitesB.find((s) => s.label === 'ปั๊มจำลองชัยนาท')!;
    const it = one.items[0];
    const oneLines = siteLines(one, B.target, named, 'ce');
    expect(oneLines).toContain(`เวลา ${at(it.ts)} · คู่สาย ${it.peer} · ${recordWhat(it)}`);
    expect(oneLines.some((l) => l.startsWith('ครั้งแรก') || l.startsWith('เวลาสนทนารวม'))).toBe(false);
    // Internet use has no other party.
    const net = siteStats(C, settings, new CoordResolver()).find((s) => s.count <= 5 && s.dataCount > 0)!;
    const netLines = siteLines(net, C.target, named, 'ce').filter((l) => l.startsWith('•'));
    expect(netLines).toHaveLength(net.count);
    expect(netLines.filter((l) => l.endsWith(' · อินเทอร์เน็ต') && !/\d{9,}/.test(l))).toHaveLength(net.dataCount);
    // More than five: no list, as before.
    const busy = sitesB.find((s) => s.count > 5)!;
    expect(busy.items).toHaveLength(5);
    expect(siteLines(busy, B.target, named, 'ce').some((l) => l.startsWith('•'))).toBe(false);
  });

  it('places sites without coordinates at their subdistrict, else district, else province', () => {
    expect(areaKey('อำเภอเมืองพัทลุง')).toBe('เมืองพัทลุง');
    expect(areaKey(' ตำบล บางรัก ')).toBe('บางรัก');
    expect(areaKey('จ.เชียงราย')).toBe('เชียงราย');
    expect(areaPoint({ province: 'เชียงราย', amphur: 'แม่สาย', tumbol: 'เวียงพางคำ' })?.level).toBe('tumbol');
    expect(areaPoint({ province: 'จังหวัดเชียงราย', amphur: 'อำเภอแม่สาย', tumbol: 'ตำบลเวียงพางคำ' })?.key).toBe('เชียงราย|แม่สาย|เวียงพางคำ');
    expect(areaPoint({ province: 'เชียงราย', amphur: 'แม่สาย', tumbol: 'ตำบลที่ไม่มีอยู่' })?.level).toBe('amphur');
    expect(areaPoint({ province: 'เชียงราย', amphur: 'อำเภอที่ไม่มีอยู่' })?.level).toBe('province');
    expect(areaPoint({ province: 'นครสวรรค์', amphur: 'เมือง' })?.key).toBe('นครสวรรค์|เมืองนครสวรรค์');
    expect(areaPoint({ amphur: 'แม่สาย' })).toBeUndefined();
    // Names from the file never reach Object.prototype.
    expect(areaPoint({ province: 'constructor', amphur: 'name', tumbol: 'length' })).toBeUndefined();
    expect(areaPoint({ province: 'เชียงราย', amphur: 'constructor', tumbol: 'length' })?.level).toBe('province');
    // Bangkok khwaeng have no points: the khet (district) point stands in.
    expect(areaPoint({ province: 'กรุงเทพฯ', amphur: 'เขตจตุจักร', tumbol: 'แขวงลาดยาว' })?.key).toBe('กรุงเทพมหานคร|จตุจักร');

    // Sample A (AIS) has no coordinates: each site sits within about 2 km of
    // its own subdistrict point, and sites of different subdistricts stay apart.
    const sites = siteStats(A, settings, new CoordResolver());
    expect(sites.every((s) => s.coord?.source === 'approx' && s.coord.level === 'tumbol')).toBe(true);
    const km = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * Math.cos((a[0] * Math.PI) / 180)) * 111.2;
    for (const s of sites) expect(km([s.coord!.lat, s.coord!.lon], areaPoint(s)!.at)).toBeLessThan(2);
    const spots = new Set(sites.map((s) => `${s.coord!.lat.toFixed(4)},${s.coord!.lon.toFixed(4)}`));
    expect(spots.size).toBe(sites.length);
    // Two sites in one subdistrict do not stack either.
    const r = new CoordResolver();
    const one = r.resolve({ key: 'X1', siteName: 'จำลอง1', tumbol: 'เวียงพางคำ', amphur: 'แม่สาย', province: 'เชียงราย' })!;
    const two = r.resolve({ key: 'X2', siteName: 'จำลอง2', tumbol: 'เวียงพางคำ', amphur: 'แม่สาย', province: 'เชียงราย' })!;
    expect([one.lat, one.lon]).not.toEqual([two.lat, two.lon]);
    expect(km([one.lat, one.lon], [two.lat, two.lon])).toBeLessThan(1);
  });

  it('tracks handsets: phone change and dual-SIM candidate', () => {
    const d = deviceStats(A, settings);
    expect(d.imeis.map((x) => x.core)).toEqual(['35555500001001', '86600000012345', '86600000012346']);
    expect(d.dualSim).toEqual([['86600000012345', '86600000012346']]);
    expect(d.switches).toBe(2);
  });

  it('collapses exact duplicates only when asked', () => {
    const all = summarize(A, settings).records;
    const deduped = summarize(A, { ...settings, dedupeExact: true }).records;
    expect(all - deduped).toBe(A.meta.sheets[0].duplicates);
  });
});

describe('cross-target analysis', () => {
  it('finds exactly the shared contacts', () => {
    const common = commonContacts(datasets, settings).map((c) => c.peer).sort();
    expect(common).toEqual(['0860000111', '0950000222']);
  });

  it('finds direct calls between B and C from both files', () => {
    const links = directLinks(datasets, settings);
    const bc = links.find((l) => l.fromTarget === SAMPLE_TARGETS.B && l.toTarget === SAMPLE_TARGETS.C)!;
    const cb = links.find((l) => l.fromTarget === SAMPLE_TARGETS.C && l.toTarget === SAMPLE_TARGETS.B)!;
    expect(bc.calls).toBe(8);
    expect(cb.calls).toBe(8);
  });

  it('finds relay candidates A -> X1 -> B', () => {
    const chains = relayChains(datasets, settings).filter((r) => r.via === '0860000111' && r.first.target === SAMPLE_TARGETS.A && r.second.target === SAMPLE_TARGETS.B && r.flow);
    expect(chains.length).toBeGreaterThanOrEqual(7);
    expect(chains.every((r) => r.gapMin >= 0 && r.gapMin <= settings.relayMinutes)).toBe(true);
  });

  it('finds the handset shared by A and a contact of C', () => {
    const shared = sharedDevices(datasets, settings).find((d) => d.kind === 'IMEI' && d.value === '35555500001001')!;
    expect(shared.uses.map((u) => u.number).sort()).toEqual(['0640000404', SAMPLE_TARGETS.A].sort());
  });

  it('finds B and C at the same site on 2026-08-20', () => {
    const co = coLocations(datasets, settings);
    expect(co.some((c) => c.day === '2026-08-20' && c.siteA === 'ตลาดจำลองจตุจักร')).toBe(true);
    expect(co.every((c) => c.minGapMin <= settings.coLocationMinutes)).toBe(true);
  });

  it('builds the network with shared contacts as bridges', () => {
    const net = buildNetwork(datasets, settings, DEFAULT_NETWORK_OPTIONS);
    const x1 = net.nodes.find((n) => n.id === '0860000111')!;
    expect(x1.shared).toBe(true);
    expect(x1.betweenness).toBeGreaterThan(0);
    // B-C appear in both files: the edge counts each call once.
    const bc = net.edges.find((e) => [e.source, e.target].sort().join() === [SAMPLE_TARGETS.B, SAMPLE_TARGETS.C].sort().join())!;
    expect(bc.calls).toBe(8);
    expect(net.nodes.filter((n) => n.isTarget)).toHaveLength(3);
    const onlyShared = buildNetwork(datasets, settings, { ...DEFAULT_NETWORK_OPTIONS, onlyShared: true });
    expect(onlyShared.nodes.filter((n) => !n.isTarget).map((n) => n.id).sort()).toEqual(['0860000111', '0950000222']);
  });

  it('keeps call direction on every link, once per call between two targets', () => {
    const net = buildNetwork(datasets, settings, { ...DEFAULT_NETWORK_OPTIONS, topN: 0 });
    for (const e of net.edges) {
      expect(e.ab + e.ba).toBeLessThanOrEqual(e.events);
      expect(e.firstTs).toBeLessThanOrEqual(e.lastTs);
    }
    // B's file and C's file both hold the 8 B-C calls; each direction counts once.
    const bc = net.edges.find((e) => [e.source, e.target].sort().join() === [SAMPLE_TARGETS.B, SAMPLE_TARGETS.C].sort().join())!;
    const bCalls = B.interactions.filter((i) => i.peer === SAMPLE_TARGETS.C && i.service === 'call');
    const fromB = bc.source === SAMPLE_TARGETS.B ? bc.ab : bc.ba;
    const toB = bc.source === SAMPLE_TARGETS.B ? bc.ba : bc.ab;
    expect(fromB).toBe(bCalls.filter((i) => i.direction === 'out').length);
    expect(toB).toBe(bCalls.filter((i) => i.direction === 'in').length);
    expect(fromB + toB).toBe(8);
    // A's outgoing and incoming contacts with X1 match its contact stats.
    const x1 = contactStats(A, settings).find((c) => c.peer === '0860000111')!;
    const ax = net.edges.find((e) => [e.source, e.target].sort().join() === [SAMPLE_TARGETS.A, '0860000111'].sort().join())!;
    const fromA = ax.source === SAMPLE_TARGETS.A ? ax.ab : ax.ba;
    expect(fromA).toBe(x1.callsOut + x1.smsOut);
  });

  it('cuts out the neighbourhood of one number', () => {
    const net = buildNetwork(datasets, settings, DEFAULT_NETWORK_OPTIONS);
    const ego = egoNetwork(net, '0860000111');
    expect(ego.nodes.map((n) => n.id).sort()).toEqual(['0860000111', SAMPLE_TARGETS.A, SAMPLE_TARGETS.B].sort());
    expect(ego.edges.every((e) => ego.nodes.some((n) => n.id === e.source) && ego.nodes.some((n) => n.id === e.target))).toBe(true);
  });
});

describe('call bursts', () => {
  it("finds B's late-night burst with its parties, night flag and place", () => {
    const b = findBursts(B, settings).find((x) => dayKey(x.from) === '2026-08-05')!;
    expect(b.count).toBeGreaterThanOrEqual(6);
    expect(b.night).toBe(true);
    expect(b.peers.length).toBeGreaterThanOrEqual(6);
    expect(b.peers.reduce((s, p) => s + p.count, 0)).toBe(b.count);
    expect(b.callsOut + b.callsIn + b.sms).toBe(b.count);
    expect(b.topSite).toBeTruthy();
    expect(b.minutes).toBeLessThanOrEqual(settings.burstMinutes * 2);
  });

  it('respects the threshold and the calls-only switch', () => {
    const all = allBursts(datasets, settings);
    expect(all.every((b) => b.count >= settings.burstCount)).toBe(true);
    const callsOnly = allBursts(datasets, { ...settings, burstSms: false });
    expect(callsOnly.every((b) => b.sms === 0)).toBe(true);
    expect(callsOnly.reduce((s, b) => s + b.count, 0)).toBeLessThanOrEqual(all.reduce((s, b) => s + b.count, 0));
    const stricter = allBursts(datasets, { ...settings, burstCount: settings.burstCount + 3 });
    expect(stricter.length).toBeLessThanOrEqual(all.length);
  });

  it('counts a multi-part SMS once', () => {
    const t0 = Date.UTC(2026, 6, 10, 9, 0);
    const sms = (k: number, peer: string, sec: number) =>
      ({ id: `s${k}`, ts: t0 + sec * 1000, service: 'sms', direction: 'in', peer, peerKind: 'mobile', rawType: 'SMS-MT', source: 'SMS', rowRefs: [] }) as unknown as Interaction;
    // A long message in 8 parts seconds apart, then 4 short messages from others.
    const parts = Array.from({ length: 8 }, (_, k) => sms(k, '0900000001', k * 2));
    const others = [1, 2, 3, 4].map((k) => sms(10 + k, `090000001${k}`, 60 + k * 30));
    const ds = { id: 'x', target: '0800000000', slot: 0, label: 'x', interactions: [...parts, ...others] } as unknown as Dataset;
    const found = findBursts(ds, settings);
    expect(found).toHaveLength(1);
    expect(found[0].count).toBe(5);
    expect(found[0].peers.find((p) => p.peer === '0900000001')!.count).toBe(1);
  });

  it('pairs bursts of different targets in the same window', () => {
    const pairs = simultaneousBursts(allBursts(datasets, settings), settings.burstMinutes);
    const ab = pairs.find((p) => [p.a.target, p.b.target].sort().join() === [SAMPLE_TARGETS.A, SAMPLE_TARGETS.B].sort().join() && dayKey(p.a.from) === '2026-08-05');
    expect(ab).toBeDefined();
    expect(ab!.overlapMin).toBeGreaterThan(0);
    expect(pairs.every((p) => p.a.datasetId !== p.b.datasetId)).toBe(true);
  });

  it('summarises recurring parties and draws one burst as a small network', () => {
    const bs = allBursts(datasets, settings);
    const peers = burstPeers(bs);
    expect(peers.reduce((s, p) => s + p.events, 0)).toBe(bs.reduce((s, b) => s + b.count, 0));
    const b = findBursts(A, settings).find((x) => dayKey(x.from) === '2026-08-05')!;
    expect(b.peers.find((p) => p.peer === '0860000111')!.count).toBe(3);
    const net = burstNetwork(b, datasets);
    expect(net.nodes).toHaveLength(b.peers.length + 1);
    expect(net.edges.reduce((s, e) => s + e.ab + e.ba, 0)).toBe(b.callsOut + b.callsIn + b.sms);
    expect(net.edges.reduce((s, e) => s + e.events, 0)).toBe(b.count);
  });
});

describe('exports', () => {
  it('produces every table and a readable workbook', async () => {
    const tables = analysisTables(datasets, settings);
    expect(tables.map((t) => t.sheet)).toContain('ผู้ติดต่อร่วม');
    for (const t of tables) for (const r of t.rows) expect(r).toHaveLength(t.header.length);
    const blob = await exportAnalysisXlsx(datasets, settings);
    const sheets = await readXlsxFile(await blob.arrayBuffer());
    expect(sheets.map((s) => s.sheet)).toContain('สรุป');
    expect(sheets.map((s) => s.sheet)).toEqual(expect.arrayContaining(['การติดต่อถี่', 'ติดต่อถี่พร้อมกัน']));
    expect(sheets.find((s) => s.sheet === 'สรุป')!.data).toHaveLength(4);
  });

  it('adds the person details typed in by the user (and no sheet when there are none)', () => {
    const profiles = { '0860000111': { number: '0860000111', firstName: 'นายทดสอบ', lastName: 'ตัวอย่าง', nationalId: '1111111111119', criminalRecord: 'คดีสมมติ 1\nคดีสมมติ 2', parcelLocation: '13.7563, 100.5018\nจุดสมมติ 2', updatedAt: Date.UTC(2026, 9, 1) } };
    const tables = analysisTables(datasets, settings, undefined, profiles);
    for (const t of tables) for (const r of t.rows) expect(r).toHaveLength(t.header.length);
    const people = tables.find((t) => t.sheet === 'ข้อมูลบุคคล')!;
    expect(people.rows).toHaveLength(1);
    expect(people.rows[0][people.header.indexOf('จำนวนคดี')]).toBe(2);
    expect(people.rows[0][people.header.indexOf('เลขบัตรประชาชน')]).toBe('1-1111-11111-11-9');
    expect(people.rows[0][people.header.indexOf('พิกัดรับพัสดุ')]).toBe('13.7563, 100.5018 | จุดสมมติ 2');
    const contacts = tables.find((t) => t.sheet === 'คู่ติดต่อ')!;
    expect(contacts.rows.some((r) => r[1] === '0860000111' && r[2] === 'นายทดสอบ ตัวอย่าง')).toBe(true);
    expect(analysisTables(datasets, settings).some((t) => t.sheet === 'ข้อมูลบุคคล')).toBe(false);
  });

  it('writes CSV with BOM, quoting and formula neutralising', () => {
    const csv = toCsv(['a', 'b'], [['=cmd()', 'x,y'], [-5, null]]);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv).toContain("'=cmd()");
    expect(csv).toContain('"x,y"');
    expect(csv).toContain('-5,');
  });
});
