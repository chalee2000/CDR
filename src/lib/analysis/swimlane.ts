import { activeInteractions, isComm } from '../dataset';
import { imei15, imeiCore } from '../imei';
import { dayKey } from '../time';
import type { Dataset, Interaction, Settings } from '../types';
import { isServicePeer } from './cross';
import { siteLabelOf } from './locations';

/*
 * A swimlane timeline: one row (lane) per number, handset or kind of event,
 * time running left to right. Calls and SMS between two lanes become arrows
 * from the caller's lane to the other's; activity with anyone off the chart
 * becomes a mark on the lane. Lanes of numbers whose own records are loaded
 * (targets) and of handsets also show where they were (cell sites) and the
 * stretches with no records at all.
 */

/** A lane: a phone number (a target or one of their contacts), a handset (IMEI) or a row of events typed in by hand. */
export type LaneKind = 'number' | 'imei' | 'custom';
export interface LaneRef {
  kind: LaneKind;
  id: string;
}
export const laneKey = (l: LaneRef): string => `${l.kind}:${l.id}`;

/** One record of a target's file, with the file it came from. */
export interface LaneRecord {
  ds: string;
  it: Interaction;
}

/** A call or SMS between two lanes, drawn from the caller's (sender's) lane to the other's. */
export interface LaneLink {
  ts: number;
  from: string;
  to: string;
  service: 'call' | 'sms';
  /** False for a call that did not connect. */
  answered?: boolean;
  durationSec?: number;
  /** Forwarded calls and records with no direction are drawn without an arrowhead. */
  directed: boolean;
  /** The same communication as recorded in each target's file (two when both ends are loaded). */
  records: LaneRecord[];
}

/** A call or SMS on one lane with someone off the chart. */
export interface LaneMark extends LaneRecord {
  ts: number;
  lane: string;
}

/** A stretch with no records at all on a lane (clipped to the window). */
export interface LaneGap {
  lane: string;
  /** The part inside the window. */
  from: number;
  to: number;
  /** The whole stretch: the last record before it and the first after it. */
  start: number;
  end: number;
  hours: number;
}

/** A stretch spent at one cell site. */
export interface LaneSite {
  lane: string;
  from: number;
  to: number;
  label: string;
}

export interface Swimlane {
  links: LaneLink[];
  marks: LaneMark[];
  gaps: LaneGap[];
  sites: LaneSite[];
}

/** A record's handset as a lane id: the canonical 15-digit IMEI (an IMEISV and an IMEI of one handset meet). */
export function handsetOf(it: Interaction): string | undefined {
  const core = imeiCore(it.targetObs?.imei);
  return core ? imei15(core) : undefined;
}

/** The same call seen in both targets' files lies within this of itself. */
const SAME_CALL_MS = 60_000;

/** Which lane a record's own side (the target's handset) sits on: its handset's lane first, else its number's. */
function ownLane(ds: Dataset, it: Interaction, lanes: Set<string>): string | undefined {
  const imei = handsetOf(it);
  if (imei && lanes.has(laneKey({ kind: 'imei', id: imei }))) return laneKey({ kind: 'imei', id: imei });
  const own = laneKey({ kind: 'number', id: ds.target });
  return lanes.has(own) ? own : undefined;
}

/** Records of every target, each once, with the lane its own side sits on. */
function ownRecords(datasets: Dataset[], settings: Settings, lanes: Set<string>): (LaneRecord & { lane: string; target: string })[] {
  const out: (LaneRecord & { lane: string; target: string })[] = [];
  for (const ds of datasets)
    for (const it of activeInteractions(ds, settings)) {
      const lane = ownLane(ds, it, lanes);
      if (lane) out.push({ ds: ds.id, it, lane, target: ds.target });
    }
  return out;
}

/**
 * Everything recorded for a lane, by time: all records of a target's number
 * (whatever handset it was in), or all records made with a handset (whatever
 * number was in it). Contacts' and event lanes have none: we do not hold
 * their records.
 */
function seenOn(datasets: Dataset[], settings: Settings, lanes: LaneRef[]): Map<string, LaneRecord[]> {
  const numbers = new Set(lanes.filter((l) => l.kind === 'number').map((l) => l.id));
  const imeis = new Set(lanes.filter((l) => l.kind === 'imei').map((l) => l.id));
  const out = new Map<string, LaneRecord[]>();
  const add = (lane: string, r: LaneRecord) => {
    if (!out.has(lane)) out.set(lane, []);
    out.get(lane)!.push(r);
  };
  for (const ds of datasets)
    for (const it of activeInteractions(ds, settings)) {
      if (numbers.has(ds.target)) add(laneKey({ kind: 'number', id: ds.target }), { ds: ds.id, it });
      const imei = handsetOf(it);
      if (imei && imeis.has(imei)) add(laneKey({ kind: 'imei', id: imei }), { ds: ds.id, it });
    }
  for (const list of out.values()) list.sort((a, b) => a.it.ts - b.it.ts || a.it.id - b.it.id);
  return out;
}

/**
 * The swimlane chart of `lanes` from `from` up to (not including) `to`: links between
 * lanes (one per communication, however many files recorded it), marks for
 * activity with numbers off the chart, cell sites and stretches of at least
 * `gapHours` with no records on lanes whose own records are loaded.
 */
export function swimlane(datasets: Dataset[], settings: Settings, lanes: LaneRef[], from: number, to: number, gapHours: number): Swimlane {
  const keys = new Set(lanes.map(laneKey));
  const found: { link: LaneLink; pair: string }[] = [];
  const marks: LaneMark[] = [];
  const gaps: LaneGap[] = [];
  const sites: LaneSite[] = [];

  for (const { ds, it, lane, target } of ownRecords(datasets, settings, keys)) {
    if (it.ts < from || it.ts >= to || !isComm(it)) continue;
    const other = it.peer ? laneKey({ kind: 'number', id: it.peer }) : undefined;
    if (!other || !keys.has(other) || other === lane) {
      marks.push({ ds, it, ts: it.ts, lane });
      continue;
    }
    const outgoing = it.direction !== 'in';
    found.push({
      pair: outgoing ? `${target}>${it.peer}` : `${it.peer}>${target}`,
      link: {
        ts: it.ts,
        from: outgoing ? lane : other,
        to: outgoing ? other : lane,
        service: it.service as 'call' | 'sms',
        answered: it.answered,
        durationSec: it.durationSec,
        directed: it.direction === 'in' || it.direction === 'out',
        records: [{ ds, it }],
      },
    });
  }

  for (const [lane, records] of seenOn(datasets, settings, lanes)) {
    // Stretches with no records, those reaching into the window too (clipped to it).
    for (let i = 1; i < records.length; i++) {
      const [a, b] = [records[i - 1].it.ts, records[i].it.ts];
      if (b - a < gapHours * 3_600_000 || b <= from || a >= to) continue;
      gaps.push({ lane, from: Math.max(a, from), to: Math.min(b, to), start: a, end: b, hours: (b - a) / 3_600_000 });
    }
    // Where it was: runs of records at one site, from the first record there to the last.
    let run: (LaneSite & { key: string }) | undefined;
    const close = () => {
      if (run && run.to >= from) sites.push({ lane, label: run.label, from: Math.max(run.from, from), to: run.to });
    };
    for (const { it } of records) {
      const cell = it.targetObs?.cell;
      if (!cell || it.source === 'WIFI') continue;
      if (it.ts >= to) break;
      const site = siteLabelOf(cell);
      if (run?.key === site.key) {
        run.to = it.ts;
        continue;
      }
      close();
      run = { lane, from: it.ts, to: it.ts, label: site.label, key: site.key };
    }
    close();
  }

  // One link per communication: the same call in both targets' files is joined
  // (on the numbers at each end, so a handset's lane and its number's lane meet).
  found.sort((a, b) => a.pair.localeCompare(b.pair) || a.link.service.localeCompare(b.link.service) || a.link.ts - b.link.ts);
  const links: LaneLink[] = [];
  let last: { link: LaneLink; pair: string } | undefined;
  for (const f of found) {
    const prev = last?.link;
    const l = f.link;
    if (
      prev &&
      last!.pair === f.pair &&
      prev.service === l.service &&
      l.ts - prev.ts <= SAME_CALL_MS &&
      !prev.records.some((r) => r.ds === l.records[0].ds)
    ) {
      prev.records.push(...l.records);
      if ((l.durationSec ?? 0) > (prev.durationSec ?? 0)) prev.durationSec = l.durationSec;
      prev.answered ??= l.answered;
      prev.directed ||= l.directed;
      // A handset's lane is the more exact of the two.
      if (l.from.startsWith('imei:')) prev.from = l.from;
      if (l.to.startsWith('imei:')) prev.to = l.to;
      continue;
    }
    links.push(l);
    last = f;
  }
  links.sort((a, b) => a.ts - b.ts || a.from.localeCompare(b.from));
  marks.sort((a, b) => a.ts - b.ts || a.lane.localeCompare(b.lane));
  gaps.sort((a, b) => a.from - b.from || a.lane.localeCompare(b.lane));
  sites.sort((a, b) => a.lane.localeCompare(b.lane) || a.from - b.from);
  return { links, marks, gaps, sites };
}

/** The targets' numbers, one lane each, in their colour order. */
export function targetLanes(datasets: Dataset[]): LaneRef[] {
  const seen = new Set<string>();
  return [...datasets]
    .sort((a, b) => a.slot - b.slot)
    .filter((d) => !seen.has(d.target) && seen.add(d.target))
    .map((d) => ({ kind: 'number' as const, id: d.target }));
}

/** Contacts (people, not service numbers) by how much they talk to the targets between from and to, with how many targets. */
export function contactsBetween(datasets: Dataset[], settings: Settings, from: number, to: number): { peer: string; count: number; targets: number }[] {
  const targets = new Set(datasets.map((d) => d.target));
  const count = new Map<string, number>();
  const who = new Map<string, Set<string>>();
  for (const ds of datasets) {
    for (const it of activeInteractions(ds, settings)) {
      if (!isComm(it) || !it.peer || it.ts < from || it.ts >= to || targets.has(it.peer) || isServicePeer(it.peerKind)) continue;
      count.set(it.peer, (count.get(it.peer) ?? 0) + 1);
      if (!who.has(it.peer)) who.set(it.peer, new Set());
      who.get(it.peer)!.add(ds.target);
    }
  }
  return [...count]
    .map(([peer, n]) => ({ peer, count: n, targets: who.get(peer)!.size }))
    .sort((a, b) => b.targets - a.targets || b.count - a.count || a.peer.localeCompare(b.peer));
}

/** Handsets (IMEI) the targets used between from and to, most used first. */
export function handsetsBetween(datasets: Dataset[], settings: Settings, from: number, to: number): { imei: string; count: number; numbers: string[] }[] {
  const count = new Map<string, number>();
  const numbers = new Map<string, Set<string>>();
  for (const ds of datasets) {
    for (const it of activeInteractions(ds, settings)) {
      const imei = handsetOf(it);
      if (!imei || it.ts < from || it.ts >= to) continue;
      count.set(imei, (count.get(imei) ?? 0) + 1);
      if (!numbers.has(imei)) numbers.set(imei, new Set());
      numbers.get(imei)!.add(ds.target);
    }
  }
  return [...count].map(([imei, n]) => ({ imei, count: n, numbers: [...numbers.get(imei)!] })).sort((a, b) => b.count - a.count || a.imei.localeCompare(b.imei));
}

/** The lanes a chart starts with: every target, then (up to four) contacts that talk to two targets or more between from and to. */
export function defaultLanes(datasets: Dataset[], settings: Settings, from: number, to: number): LaneRef[] {
  const shared = contactsBetween(datasets, settings, from, to)
    .filter((c) => c.targets >= 2)
    .slice(0, 4)
    .map((c) => ({ kind: 'number' as const, id: c.peer }));
  return [...targetLanes(datasets), ...shared];
}

/** First and last record of all targets (any service), or undefined with none. */
export function dataSpan(datasets: Dataset[], settings: Settings): { lo: number; hi: number } | undefined {
  let lo = Infinity;
  let hi = -Infinity;
  for (const d of datasets)
    for (const it of activeInteractions(d, settings)) {
      if (it.ts < lo) lo = it.ts;
      if (it.ts > hi) hi = it.ts;
    }
  return lo <= hi ? { lo, hi } : undefined;
}

/**
 * The day (YYYY-MM-DD) with the most communication between the lanes (by
 * default the targets and their shared contacts) — a good first day to look
 * at; failing that, the day with the most calls and SMS.
 */
export function busiestDay(datasets: Dataset[], settings: Settings, lanes?: LaneRef[]): string | undefined {
  const all = datasets.flatMap((d) => activeInteractions(d, settings)).filter(isComm);
  if (!all.length) return undefined;
  let [lo, hi] = [Infinity, -Infinity];
  for (const i of all) [lo, hi] = [Math.min(lo, i.ts), Math.max(hi, i.ts + 1)];
  lanes ??= defaultLanes(datasets, settings, lo, hi);
  const tally = (list: { ts: number }[]) => {
    const per = new Map<string, number>();
    for (const x of list) per.set(dayKey(x.ts), (per.get(dayKey(x.ts)) ?? 0) + 1);
    return [...per].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  };
  return tally(swimlane(datasets, settings, lanes, lo, hi, Infinity).links) ?? tally(all);
}
