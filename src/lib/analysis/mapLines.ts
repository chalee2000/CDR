import { interactionLabel } from '../labels';
import { fmtDateTime, fmtSeconds, type YearStyle } from '../time';
import type { Interaction } from '../types';
import type { PeerSite, SiteStat } from './locations';

/** At most this many records listed on a place's popup. */
const SHOWN = 6;

const n = (v: number) => v.toLocaleString('th-TH');

/** What one record was, and how long the call lasted: "โทรออก · ใช้สาย 45 วินาที". */
export function recordWhat(it: Interaction): string {
  const kind = interactionLabel(it);
  if (it.service !== 'call') return kind;
  if (it.answered === false) return `${kind} · ไม่ได้คุย (0 วินาที)`;
  return `${kind} · ใช้สาย ${fmtSeconds(it.durationSec ?? 0)}`;
}

/** Time talked over a place's calls, when there were any. */
function talk(calls: number, sec: number): string[] {
  return calls ? [`เวลาสนทนารวม ${fmtSeconds(sec)} จาก ${n(calls)} สาย`] : [];
}

/**
 * The popup of a place where the OTHER party was: whose target, the parties,
 * the area, how many records; then, for one record, when it was and how long
 * the call lasted, or, for several, the time talked in all, the first few
 * records each with its time and seconds, and the first and last times.
 * `named` turns a number into "number name"; `nameOf` gives a number's name, if any.
 */
export function peerSiteLines(s: PeerSite, target: string, named: (n: string) => string, nameOf: (n: string) => string | undefined, year: YearStyle): string[] {
  return [
    `ตำแหน่งของคู่สาย — ไม่ใช่ตำแหน่งของเป้าหมาย ${named(target)}`,
    `คู่สาย: ${s.peers.slice(0, 5).map((p) => [`${p.peer} (${n(p.count)})`, nameOf(p.peer)].filter(Boolean).join(' ')).join(', ')}${s.peers.length > 5 ? ` และอีก ${s.peers.length - 5} เลข` : ''}`,
    [s.tumbol, s.amphur, s.province].filter(Boolean).join(' · '),
    `${n(s.count)} รายการ` + (s.inferred ? ` (${n(s.inferred)} รายการมาจากแถว IMS ของเป้าหมายที่ไม่มี IMEI — น่าจะเป็นตำแหน่งฝั่งคู่สาย)` : ' (จากแถวที่ IMSI เป็นของคู่สาย)'),
    ...(s.items.length === 1
      ? [`เวลา ${fmtDateTime(s.items[0].ts, year)} · ${recordWhat(s.items[0])}`]
      : [
          ...talk(s.calls, s.talkSec),
          ...s.items.slice(0, SHOWN).map((it) => `• ${fmtDateTime(it.ts, year)} · ${it.peer ?? '-'} · ${recordWhat(it)}`),
          ...(s.items.length > SHOWN ? [`และอีก ${n(s.items.length - SHOWN)} รายการ`] : []),
          `ครั้งแรก ${fmtDateTime(s.firstTs, year)}`,
          `ล่าสุด ${fmtDateTime(s.lastTs, year)}`,
        ]),
  ];
}

/** The popup of one of the target's own places: whose, the area, how many records, the time talked there, the first and last times. */
export function siteLines(s: SiteStat, target: string, named: (n: string) => string, year: YearStyle): string[] {
  return [
    `เป้าหมาย ${named(target)}`,
    [s.tumbol, s.amphur, s.province].filter(Boolean).join(' · '),
    `${n(s.count)} รายการ (${s.days} วัน) · กลางคืน ${n(s.nightCount)}`,
    ...talk(s.calls, s.talkSec),
    `ครั้งแรก ${fmtDateTime(s.firstTs, year)}`,
    `ล่าสุด ${fmtDateTime(s.lastTs, year)}`,
  ];
}
