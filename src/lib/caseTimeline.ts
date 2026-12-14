import { laneKey, type LaneKind, type LaneRef } from './analysis/swimlane';
import { cleanText } from './profiles';

/*
 * What the investigator adds to the swimlane timeline by hand: the lanes
 * picked for it, events from other evidence (a parcel pickup, CCTV, an
 * arrest) and highlighted periods. Like person details it is case data: it
 * lives in page memory only and leaves the browser only in a backup file the
 * user saves on purpose.
 */

/** An event typed in by the user, on one lane: a moment, or a period when it has an end. */
export interface CaseEvent {
  id: string;
  /** laneKey() of the lane it sits on. */
  lane: string;
  ts: number;
  endTs?: number;
  title: string;
  note?: string;
}

/** A period worth pointing out, across every lane. */
export interface Highlight {
  id: string;
  from: number;
  to: number;
  title?: string;
}

export interface TimelineSetup {
  /** The lanes in order; undefined = the default (targets, shared contacts, lanes with events). */
  lanes?: LaneRef[];
  events: CaseEvent[];
  highlights: Highlight[];
  /** The period shown, as [from, to). */
  range?: [number, number];
  /** Stretches without records at least this long are shaded. */
  gapHours?: number;
}

export const EMPTY_TIMELINE: TimelineSetup = { events: [], highlights: [] };
export const MAX_LANES = 40;
export const MAX_EVENTS = 5000;
export const MAX_HIGHLIGHTS = 500;
export const DEFAULT_GAP_HOURS = 3;
export const GAP_HOUR_CHOICES = [1, 2, 3, 6, 12, 24] as const;

const TITLE_MAX = 200;
const NOTE_MAX = 4000;
const LANE_ID_MAX = 64;
const MIN_TS = Date.UTC(1990, 0, 1);
const MAX_TS = Date.UTC(2100, 0, 1);
const KINDS: LaneKind[] = ['number', 'imei', 'custom'];
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

let seq = 0;
/** A fresh id for an event or a highlight. */
export function newId(): string {
  return `${Date.now().toString(36)}${(++seq).toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= MIN_TS && v <= MAX_TS;
const oneLine = (v: unknown, max: number) => cleanText(typeof v === 'string' ? v.replace(/\s+/g, ' ') : v, max);

/** A lane as typed or read: numbers and names on one line, a handset as its 15 digits. */
export function cleanLane(v: unknown): LaneRef | undefined {
  if (!isObject(v) || !KINDS.includes(v.kind as LaneKind)) return undefined;
  const kind = v.kind as LaneKind;
  const id = oneLine(v.id, LANE_ID_MAX);
  if (!id) return undefined;
  if (kind === 'imei' && !/^\d{15}$/.test(id)) return undefined;
  return { kind, id };
}

/** The lane a laneKey() names, or undefined when it is not one. */
export function laneOfKey(key: string): LaneRef | undefined {
  const at = key.indexOf(':');
  return at < 0 ? undefined : cleanLane({ kind: key.slice(0, at), id: key.slice(at + 1) });
}

export function cleanEvent(v: unknown): CaseEvent | undefined {
  if (!isObject(v) || !isTime(v.ts)) return undefined;
  const lane = typeof v.lane === 'string' ? laneOfKey(v.lane) : undefined;
  const title = oneLine(v.title, TITLE_MAX);
  if (!lane || !title) return undefined;
  const e: CaseEvent = { id: typeof v.id === 'string' && ID_RE.test(v.id) ? v.id : newId(), lane: laneKey(lane), ts: v.ts, title };
  if (isTime(v.endTs) && v.endTs > v.ts) e.endTs = v.endTs;
  const note = cleanText(v.note, NOTE_MAX);
  if (note) e.note = note;
  return e;
}

export function cleanHighlight(v: unknown): Highlight | undefined {
  if (!isObject(v) || !isTime(v.from) || !isTime(v.to) || v.to <= v.from) return undefined;
  const h: Highlight = { id: typeof v.id === 'string' && ID_RE.test(v.id) ? v.id : newId(), from: v.from, to: v.to };
  const title = oneLine(v.title, TITLE_MAX);
  if (title) h.title = title;
  return h;
}

export function timelineHasContent(t: TimelineSetup | undefined): boolean {
  return !!t && (!!t.lanes || t.events.length > 0 || t.highlights.length > 0);
}

/**
 * A clean timeline from untrusted input (a backup file): unusable lanes,
 * events and highlights are left out and counted, ids made unique, and the
 * lists capped. Undefined when nothing usable is left.
 */
export function cleanTimeline(v: unknown): { timeline?: TimelineSetup; skipped: number } {
  if (!isObject(v)) return { skipped: v === undefined ? 0 : 1 };
  let skipped = 0;
  const pick = <T,>(list: unknown, clean: (x: unknown) => T | undefined, max: number, key: (x: T) => string): T[] => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) {
      skipped++;
      return [];
    }
    const out: T[] = [];
    const seen = new Set<string>();
    for (const x of list) {
      const c = clean(x);
      if (!c || seen.has(key(c)) || out.length >= max) skipped++;
      else {
        seen.add(key(c));
        out.push(c);
      }
    }
    return out;
  };
  const t: TimelineSetup = {
    events: pick(v.events, cleanEvent, MAX_EVENTS, (e) => e.id),
    highlights: pick(v.highlights, cleanHighlight, MAX_HIGHLIGHTS, (h) => h.id),
  };
  if (v.lanes !== undefined) t.lanes = pick(v.lanes, cleanLane, MAX_LANES, laneKey);
  if (Array.isArray(v.range) && isTime(v.range[0]) && isTime(v.range[1]) && v.range[1] > v.range[0]) t.range = [v.range[0], v.range[1]];
  else if (v.range !== undefined) skipped++;
  if (GAP_HOUR_CHOICES.includes(v.gapHours as (typeof GAP_HOUR_CHOICES)[number])) t.gapHours = v.gapHours as number;
  else if (v.gapHours !== undefined) skipped++;
  return { timeline: timelineHasContent(t) || t.range || t.gapHours ? t : undefined, skipped };
}

/** Events in time order. */
export function sortedEvents(list: CaseEvent[]): CaseEvent[] {
  return [...list].sort((a, b) => a.ts - b.ts || a.title.localeCompare(b.title));
}
