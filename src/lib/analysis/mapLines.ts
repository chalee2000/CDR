import { interactionLabel } from '../labels';
import { fmtDateTime, fmtSeconds, type YearStyle } from '../time';
import type { Interaction } from '../types';
import { SITE_ITEMS, type PeerSite, type SiteStat } from './locations';

/** At most this many records listed on a place's popup. */
const SHOWN = 6;

const n = (v: number) => v.toLocaleString('th-TH');

/** What has a colour of its own on a popup: a phone number, a person's name, the warning that a place is not the target's. */
export type MarkKind = 'tel' | 'name' | 'note';
export type Mark = (kind: MarkKind, text: string) => string;

/** Private-use characters around a marked part: one opening character per kind, one closing for all. */
const OPEN: Record<MarkKind, string> = { tel: '\uE000', name: '\uE001', note: '\uE002' };
const CLOSE = '\uE003';

/**
 * Marks part of a popup line, so that the map can colour it. Marked where the
 * line is built, not searched for afterwards: a short number such as 191 reads
 * the same as a count of seconds. An SMS sender name is not a phone number and
 * is left as it is.
 */
export const mark: Mark = (kind, text) => {
  const plain = text.replace(/[\uE000-\uE003]/g, '');
  return kind === 'tel' && !/^[+*#\d]+$/.test(plain) ? plain : `${OPEN[kind]}${plain}${CLOSE}`;
};

/** The marked parts of a line as HTML. The line must be escaped already. */
export function markHtml(escaped: string): string {
  return (Object.keys(OPEN) as MarkKind[]).reduce((s, kind) => s.replace(new RegExp(`${OPEN[kind]}([^\uE000-\uE003]*)${CLOSE}`, 'g'), `<span class="map-${kind}">$1</span>`), escaped);
}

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
 * `named` turns a number into "number name"; `nameOf` gives a number's name, if any;
 * `m` marks the warning and the other party's numbers (`mark` to have them coloured).
 */
export function peerSiteLines(s: PeerSite, target: string, named: (n: string) => string, nameOf: (n: string) => string | undefined, year: YearStyle, m: Mark = (_, text) => text): string[] {
  return [
    `${m('note', 'ตำแหน่งของคู่สาย — ไม่ใช่ตำแหน่งของเป้าหมาย')} ${named(target)}`,
    `คู่สาย: ${s.peers.slice(0, 5).map((p) => [`${m('tel', p.peer)} (${n(p.count)})`, nameOf(p.peer)].filter(Boolean).join(' ')).join(', ')}${s.peers.length > 5 ? ` และอีก ${s.peers.length - 5} เลข` : ''}`,
    [s.tumbol, s.amphur, s.province].filter(Boolean).join(' · '),
    `${n(s.count)} รายการ` + (s.inferred ? ` (${n(s.inferred)} รายการมาจากแถว IMS ของเป้าหมายที่ไม่มี IMEI — น่าจะเป็นตำแหน่งฝั่งคู่สาย)` : ' (จากแถวที่ IMSI เป็นของคู่สาย)'),
    ...(s.items.length === 1
      ? [`เวลา ${fmtDateTime(s.items[0].ts, year)} · ${recordWhat(s.items[0])}`]
      : [
          ...talk(s.calls, s.talkSec),
          ...s.items.slice(0, SHOWN).map((it) => `• ${fmtDateTime(it.ts, year)} · ${it.peer ? m('tel', it.peer) : '-'} · ${recordWhat(it)}`),
          ...(s.items.length > SHOWN ? [`และอีก ${n(s.items.length - SHOWN)} รายการ`] : []),
          `ครั้งแรก ${fmtDateTime(s.firstTs, year)}`,
          `ล่าสุด ${fmtDateTime(s.lastTs, year)}`,
        ]),
  ];
}

/** Who a record of the target's was with, and what it was: "0860000111 name · โทรออก · ใช้สาย 45 วินาที"; data use has no other party. */
function withWhom(it: Interaction, named: (n: string) => string): string {
  return it.service === 'data' || !it.peer ? recordWhat(it) : `${named(it.peer)} · ${recordWhat(it)}`;
}

/**
 * The popup of one of the target's own places: whose, the area, how many records,
 * the time talked there, the first and last times. With at most `SITE_ITEMS`
 * records, each one is listed with its time and the other party; one record
 * gives its time in place of the first and last.
 */
export function siteLines(s: SiteStat, target: string, named: (n: string) => string, year: YearStyle): string[] {
  const head = [`เป้าหมาย ${named(target)}`, [s.tumbol, s.amphur, s.province].filter(Boolean).join(' · '), `${n(s.count)} รายการ (${s.days} วัน) · กลางคืน ${n(s.nightCount)}`];
  if (s.count === 1 && s.items.length === 1) {
    const it = s.items[0];
    return [...head, `เวลา ${fmtDateTime(it.ts, year)} · ${it.service === 'data' || !it.peer ? recordWhat(it) : `คู่สาย ${withWhom(it, named)}`}`];
  }
  return [
    ...head,
    ...talk(s.calls, s.talkSec),
    ...(s.count <= SITE_ITEMS ? s.items.map((it) => `• ${fmtDateTime(it.ts, year)} · ${withWhom(it, named)}`) : []),
    `ครั้งแรก ${fmtDateTime(s.firstTs, year)}`,
    `ล่าสุด ${fmtDateTime(s.lastTs, year)}`,
  ];
}
