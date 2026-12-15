import type { EChartsCoreOption } from 'echarts/core';
import { siteLabelOf } from '../lib/analysis/locations';
import { recordWhat } from '../lib/analysis/mapLines';
import type { LaneLink, LaneMark, LaneRef, Swimlane } from '../lib/analysis/swimlane';
import type { CaseEvent, Highlight } from '../lib/caseTimeline';
import { CATEGORICAL, slotColor, type ThemeMode } from '../lib/palette';
import { personName, type PersonProfile, type ProfileMap } from '../lib/profiles';
import { fmtDate, fmtDateTime, fmtSeconds, fmtSpan, fmtTime, type YearStyle } from '../lib/time';
import type { Dataset } from '../lib/types';
import { chrome } from './Chart';
import { escapeHtml } from './download';

/*
 * The swimlane timeline drawn with ECharts custom series on one grid: a time
 * axis across, one category band per lane down. Lane headers sit in the left
 * margin (name, number, role, photo), so a saved PNG carries them too.
 */

/** How a lane is shown. */
export interface LaneView {
  key: string;
  ref: LaneRef;
  /** First line: the person's name, the target's alias, or the id itself. */
  name: string;
  /** Second line: the number or IMEI when the name is something else. */
  sub?: string;
  /** Third line: เป้าหมาย / คู่สาย / เครื่อง / แถวเหตุการณ์. */
  role: string;
  color: string;
  /** Lanes whose own records are loaded get a tinted band. */
  tint: boolean;
  photo?: string;
  /** Number lanes open the contact drawer when clicked. */
  number?: string;
}

/** Who a number belongs to, from its person profile: the ID card number, else the full name; undefined when unknown. */
function personOf(p: PersonProfile | undefined): string | undefined {
  if (p?.nationalId) return `id:${p.nationalId}`;
  const name = personName(p)?.replace(/\s+/g, ' ');
  return name ? `name:${name}` : undefined;
}

/**
 * Names, colours and roles for the lanes; `handsets` maps an IMEI to the targets that used it.
 *
 * A target keeps its file's colour, as everywhere in the app. A contact takes
 * a colour of its own, so the arrows of different people differ: the
 * palette's slots no file uses, in order, down the lanes; once they run out,
 * grey (never a slot twice). One person keeps one colour on every lane (by
 * ID card number, else name), a target's when the contact is a target too.
 */
export function describeLanes(lanes: LaneRef[], datasets: Dataset[], profiles: ProfileMap, handsets: Map<string, string[]>, mode: ThemeMode): LaneView[] {
  const ch = chrome(mode);
  const byTarget = new Map<string, Dataset>();
  for (const d of [...datasets].sort((a, b) => a.slot - b.slot)) if (!byTarget.has(d.target)) byTarget.set(d.target, d);
  const colorOf = new Map<string, string>();
  for (const d of byTarget.values()) {
    const who = personOf(profiles[d.target]);
    if (who && !colorOf.has(who)) colorOf.set(who, slotColor(d.slot, mode));
  }
  const taken = new Set(datasets.map((d) => d.slot));
  const free = CATEGORICAL[mode].filter((_, i) => !taken.has(i));
  const contactColor = (number: string) => {
    const who = personOf(profiles[number]);
    const known = who && colorOf.get(who);
    if (known) return known;
    const color = free.shift() ?? ch.ink2;
    if (who) colorOf.set(who, color);
    return color;
  };
  return lanes.map((ref) => {
    const key = `${ref.kind}:${ref.id}`;
    if (ref.kind === 'number') {
      const ds = byTarget.get(ref.id);
      const p = profiles[ref.id];
      const alias = ds && ds.label !== ds.target ? ds.label : undefined;
      const name = personName(p) ?? alias ?? ref.id;
      return {
        key,
        ref,
        name,
        sub: name !== ref.id ? ref.id : undefined,
        role: ds ? (alias && personName(p) ? `เป้าหมาย · ${alias}` : 'เป้าหมาย') : 'คู่สาย',
        color: ds ? slotColor(ds.slot, mode) : contactColor(ref.id),
        tint: !!ds,
        photo: p?.photo,
        number: ref.id,
      };
    }
    if (ref.kind === 'imei') {
      const users = handsets.get(ref.id) ?? [];
      const ds = users.map((u) => byTarget.get(u)).find(Boolean);
      return {
        key,
        ref,
        name: 'เครื่อง (IMEI)',
        sub: ref.id,
        role: users.length ? `ใช้กับ ${users.join(', ')}` : 'เครื่อง',
        color: ds ? slotColor(ds.slot, mode) : ch.ink2,
        tint: true,
      };
    }
    return { key, ref, name: ref.id, role: 'แถวเหตุการณ์', color: ch.muted, tint: false };
  });
}

export const LANE_H = 62;
/** The tallest a lane grows to fill a full screen. */
const LANE_H_MAX = 160;
export const HEAD_W = 200;
const HEAD_W_COMPACT = 112;
const TOP = 36;
const BOTTOM = 64;

export function swimlaneHeight(lanes: number): number {
  return TOP + BOTTOM + Math.max(lanes, 1) * LANE_H;
}

/** The chart's height to fill `room` pixels (full screen): taller lanes, up to a limit; never shorter than usual. */
export function swimlaneFit(lanes: number, room: number): number {
  const n = Math.max(lanes, 1);
  const laneH = Math.min(LANE_H_MAX, Math.max(LANE_H, Math.floor((room - TOP - BOTTOM) / n)));
  return TOP + BOTTOM + n * laneH;
}

/** #rrggbb + alpha → rgba(). */
function alpha(hex: string, a: number): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${a})` : hex;
}

const hhmm = (ts: number) => fmtTime(ts).slice(0, 5);

const hatches = new Map<string, HTMLCanvasElement>();
/** Diagonal hatching for stretches without records (a plain tint where there is no canvas). */
function hatch(color: string, fallback: string): unknown {
  if (typeof document === 'undefined') return fallback;
  let c = hatches.get(color);
  if (!c) {
    c = document.createElement('canvas');
    c.width = c.height = 8;
    const g = c.getContext('2d');
    if (!g) return fallback;
    g.strokeStyle = color;
    g.lineWidth = 1.2;
    g.beginPath();
    g.moveTo(-2, 10);
    g.lineTo(10, -2);
    g.moveTo(6, 10);
    g.lineTo(10, 6);
    g.moveTo(-2, 2);
    g.lineTo(2, -2);
    g.stroke();
    hatches.set(color, c);
  }
  return { image: c, repeat: 'repeat' };
}

interface RenderParams {
  dataIndex: number;
  coordSys: { x: number; y: number; width: number; height: number };
}
interface RenderApi {
  coord: (v: number[]) => number[];
  size: (v: number[]) => number[];
}
type El = Record<string, unknown>;
/** An item's drawing, or null for none (ECharts keeps an item's old drawing when it gets an empty group). */
type Render = (params: RenderParams, api: RenderApi) => El | null;
/** A label's room on screen: left, top, right, bottom. */
type Box = [number, number, number, number];
/** Room around a label's text, left and right. */
const PAD = 3;

let measurer: CanvasRenderingContext2D | null | undefined;
/** The width of a text in the chart's font (an estimate where there is no canvas). */
function measureText(value: string, size: number, weight: number, family: string): number {
  if (measurer === undefined) measurer = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  if (!measurer) return value.length * size * 0.6;
  measurer.font = `${weight} ${size}px ${family}`;
  return measurer.measureText(value).width;
}

export interface SwimlaneInput {
  lanes: LaneView[];
  chart: Swimlane;
  events: CaseEvent[];
  highlights: Highlight[];
  from: number;
  to: number;
  mode: ThemeMode;
  year: YearStyle;
  /** A number's person name or target alias, if any. */
  nameOf: (n: string) => string | undefined;
  /** How to name the file (target) a record came from. */
  fileOf: (datasetId: string) => string;
  /** A narrow screen: a slimmer column of lane names, without photos. */
  compact?: boolean;
}

export interface SwimlaneChart {
  option: EChartsCoreOption;
  /** What is drawn, by series data index (for clicks). */
  events: CaseEvent[];
  marks: LaneMark[];
  links: LaneLink[];
}

/** The ECharts option for a swimlane timeline. */
export function swimlaneOption(input: SwimlaneInput): SwimlaneChart {
  const { lanes, chart, from, to, mode, year, nameOf, fileOf, compact } = input;
  const headW = compact ? HEAD_W_COMPACT : HEAD_W;
  const ch = chrome(mode);
  const font = ch.textStyle.fontFamily;
  const index = new Map(lanes.map((l, i) => [l.key, i]));
  const accent = CATEGORICAL[mode][3];
  const ring = ch.surface;
  const center = (api: RenderApi, ts: number, lane: number) => api.coord([ts, lane]);
  const band = (api: RenderApi) => api.size([0, 1])[1];
  const text = (style: El): El => ({ fontFamily: font, ...style });
  /** Nothing to draw (an item out of view): null, which removes what was drawn for it before. */
  const none = () => null;
  /** From x1 to x2 lies wholly outside the plot (more than `margin` px off it): zoomed out of view, so not drawn at all. */
  const off = (cs: RenderParams['coordSys'], x1: number, x2 = x1, margin = 8) => x2 < cs.x - margin || x1 > cs.x + cs.width + margin;
  // zrender truncates a text unless its width is a pixel more than the text: leave two.
  const measure = (value: string, size: number, weight = 400) => Math.ceil(measureText(value, size, weight, font)) + 2;

  // Only what has a lane on the chart.
  const gaps = chart.gaps.filter((g) => index.has(g.lane));
  const marks = chart.marks.filter((m) => index.has(m.lane));
  const links = chart.links.filter((l) => index.has(l.from) && index.has(l.to));
  const events = input.events.filter((e) => index.has(e.lane) && (e.endTs ?? e.ts) >= from && e.ts < to);
  const highlights = input.highlights.filter((h) => h.to > from && h.from < to);
  const sites = chart.sites
    .filter((s) => index.has(s.lane))
    .map((s, i, all) => ({ ...s, next: all[i + 1]?.lane === s.lane ? all[i + 1].from : to, shade: i % 2 }));

  const named = (n: string) => {
    const name = nameOf(n);
    return name ? `${n} (${name})` : n;
  };
  const laneName = (key: string) => {
    const l = lanes[index.get(key)!];
    return l.sub ? `${l.name} ${l.sub}` : l.name;
  };
  const row = (label: string, value: string) => `<div style="margin-top:2px"><span style="opacity:.7">${escapeHtml(label)}</span> ${escapeHtml(value)}</div>`;
  const head = (title: string) => `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(title)}</div>`;

  const linkWhat = (l: LaneLink) => {
    if (l.service === 'sms') return 'SMS';
    if (l.answered === false) return 'ไม่ได้รับสาย (0 วินาที)';
    return l.durationSec != null ? `ใช้สาย ${fmtSeconds(l.durationSec)}` : 'โทร';
  };
  const linkLabel = (l: LaneLink) => {
    if (l.service === 'sms') return `${hhmm(l.ts)} · SMS`;
    if (l.answered === false) return `${hhmm(l.ts)} · ไม่ได้รับ`;
    return l.durationSec != null ? `${hhmm(l.ts)} · ${l.durationSec.toLocaleString('th-TH')} วิ` : hhmm(l.ts);
  };

  const tooltip = (p: { seriesId?: string; dataIndex: number }): string => {
    switch (p.seriesId) {
      case 'lanes': {
        const l = lanes[p.dataIndex];
        return head(l.name) + (l.sub ? row('', l.sub) : '') + row('', l.role) + (l.number ? row('', 'คลิกเพื่อดูรายละเอียดการติดต่อ') : '');
      }
      case 'links': {
        const l = links[p.dataIndex];
        const out = [head(fmtDateTime(l.ts, year)), row(l.service === 'sms' ? 'SMS' : 'โทร', `${laneName(l.from)} → ${laneName(l.to)}`), row('', linkWhat(l))];
        if (!l.directed) out.push(row('', 'ไม่ทราบทิศทาง (เช่น การโอนสาย)'));
        for (const r of l.records) {
          const cell = r.it.targetObs?.cell;
          out.push(row(`ไฟล์ ${fileOf(r.ds)}:`, cell ? `เสา ${siteLabelOf(cell).label}` : 'ไม่มีข้อมูลเสา'));
        }
        return out.join('');
      }
      case 'marks': {
        const m = marks[p.dataIndex];
        const cell = m.it.targetObs?.cell;
        return [
          head(fmtDateTime(m.ts, year)),
          row(`${laneName(m.lane)}:`, recordWhat(m.it)),
          row('คู่สาย', m.it.peer ? named(m.it.peer) : '-'),
          cell ? row('เสา', siteLabelOf(cell).label) : '',
        ].join('');
      }
      case 'gaps': {
        const g = gaps[p.dataIndex];
        return head(`ไม่มีบันทึก ${fmtSpan(g.end - g.start)}`) + row(`${laneName(g.lane)}:`, '') + row('รายการสุดท้ายก่อนเงียบ', fmtDateTime(g.start, year)) + row('รายการแรกหลังเงียบ', fmtDateTime(g.end, year));
      }
      case 'sites': {
        const s = sites[p.dataIndex];
        return head(s.label) + row(`${laneName(s.lane)}:`, s.from === s.to ? `พบที่เสานี้ ${fmtDateTime(s.from, year)}` : `${fmtDateTime(s.from, year)} – ${fmtTime(s.to)}`);
      }
      case 'events': {
        const e = events[p.dataIndex];
        return (
          head(e.title) +
          row('', e.endTs ? `${fmtDateTime(e.ts, year)} – ${fmtDateTime(e.endTs, year)} (${fmtSpan(e.endTs - e.ts)})` : fmtDateTime(e.ts, year)) +
          row('แถว', laneName(e.lane)) +
          (e.note ? `<div style="margin-top:4px;max-width:320px;white-space:pre-wrap">${escapeHtml(e.note)}</div>` : '')
        );
      }
      case 'highlights': {
        const h = highlights[p.dataIndex];
        return head(h.title ?? 'ช่วงที่ไฮไลต์') + row('', `${fmtDateTime(h.from, year)} – ${fmtDateTime(h.to, year)} (${fmtSpan(h.to - h.from)})`);
      }
      default:
        return '';
    }
  };

  const renderLane: Render = (params, api) => {
    const i = params.dataIndex;
    const cs = params.coordSys;
    if (i === 0) {
      placed.length = 0;
      onTop.length = 0;
      arrows.length = 0;
      for (const k of links) {
        const [x, ya] = center(api, k.ts, index.get(k.from)!);
        if (off(cs, x)) continue;
        const yb = center(api, k.ts, index.get(k.to)!)[1];
        arrows.push([x, Math.min(ya, yb), Math.max(ya, yb)]);
      }
    }
    const l = lanes[i];
    const y = center(api, from, i)[1];
    const h = band(api);
    const top = y - h / 2;
    const photo = compact ? undefined : l.photo;
    const tx = photo ? 54 : compact ? 13 : 16;
    const tw = headW - tx - (compact ? 6 : 12);
    // Everything in a lane sits by its line (y), so a taller lane (full screen) only adds room around it.
    const children: El[] = [
      { type: 'rect', silent: true, shape: { x: cs.x, y: top + 1, width: cs.width, height: h - 2 }, style: { fill: l.tint ? alpha(l.color, mode === 'light' ? 0.06 : 0.1) : 'rgba(0,0,0,0)' } },
      { type: 'line', silent: true, shape: { x1: cs.x, y1: y, x2: cs.x + cs.width, y2: y }, style: { stroke: alpha(l.color, 0.55), lineWidth: 1.5 } },
      // The header: a hover/click target over the whole of it, then what it shows.
      { type: 'rect', shape: { x: 0, y: top, width: headW - 6, height: h }, style: { fill: 'rgba(0,0,0,0)' }, cursor: l.number ? 'pointer' : 'default' },
      { type: 'rect', silent: true, shape: { x: compact ? 4 : 6, y: y - 22, width: 3, height: 44, r: 1.5 }, style: { fill: l.color } },
      { type: 'text', silent: true, style: text({ x: tx, y: y - 22, text: l.name, fontSize: compact ? 11.5 : 12.5, fontWeight: 600, fill: ch.ink, width: tw, overflow: 'truncate' }) },
      ...(l.sub ? [{ type: 'text', silent: true, style: text({ x: tx, y: y - 5, text: l.sub, fontSize: compact ? 10 : 11, fill: ch.ink2, width: tw, overflow: 'truncate' }) }] : []),
      { type: 'text', silent: true, style: text({ x: tx, y: y + (l.sub ? 10 : -5), text: l.role, fontSize: compact ? 10 : 10.5, fill: ch.muted, width: tw, overflow: 'truncate' }) },
    ];
    if (photo) {
      children.push({
        type: 'image',
        silent: true,
        style: { image: photo, x: 14, y: y - 17, width: 34, height: 34 },
        clipPath: { type: 'circle', shape: { cx: 31, cy: y, r: 17 } },
      });
    }
    if (i < lanes.length - 1) children.push({ type: 'line', silent: true, shape: { x1: 6, y1: top + h, x2: cs.x + cs.width, y2: top + h }, style: { stroke: ch.gridColor, lineWidth: 1 } });
    if (i === 0) {
      // The period shown, for a saved picture.
      const span = to - from;
      const title = `${fmtDateTime(from, year).slice(0, -3)} – ${span <= 86_400_000 && fmtTime(to) === '00:00:00' ? '24:00' : fmtDateTime(to, year).slice(0, -3)}`;
      children.push({ type: 'text', silent: true, style: text({ x: 8, y: cs.y - 18, text: title, fontSize: 12, fontWeight: 600, fill: ch.ink2, verticalAlign: 'middle', width: cs.x + cs.width - 16, overflow: 'truncate' }) });
    }
    return { type: 'group', children };
  };

  /*
   * Labels are placed as the items are drawn, each into free room or not at
   * all: events first, then the stretches without records, the call labels
   * and last the site names. ECharts draws the series in their order, the
   * lanes first, which clears the room taken on the previous draw and notes
   * where every arrow runs. A label keeps off the arrows where it can, and
   * the labels of the stretches, calls and sites are drawn last, over every
   * line, so an arrow that has to pass a label never runs through its words.
   */
  const placed: Box[] = [];
  /** Every arrow on the chart: x, top, bottom. */
  const arrows: [number, number, number][] = [];
  /** Labels drawn in the top layer (the last series). */
  const onTop: El[] = [];
  const fits = (b: Box, cs: RenderParams['coordSys'], above = false) =>
    b[0] >= cs.x - 0.5 && b[2] <= cs.x + cs.width + 0.5 && (above || (b[1] >= cs.y - 0.5 && b[3] <= cs.y + cs.height + 0.5)) && !placed.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
  const crossed = (b: Box) => arrows.some(([x, y1, y2]) => x > b[0] - 1 && x < b[2] + 1 && y1 < b[3] && y2 > b[1]);
  /** The first of `boxes` that is free and clear of the arrows, else the first that is free; now taken. Undefined when none is free. */
  const take = (boxes: Box[], cs: RenderParams['coordSys'], above = false): Box | undefined => {
    const b = boxes.find((x) => fits(x, cs, above) && !crossed(x)) ?? boxes.find((x) => fits(x, cs, above));
    if (b) placed.push(b);
    return b;
  };
  /** A text label in box `b` (its left edge, vertically centred), with a plate behind it, else a halo around the letters. */
  const label = (b: Box, value: string, size: number, fill: string, weight = 400, plate = true): El => ({
    type: 'text',
    silent: true,
    style: text({
      x: b[0] + (plate ? PAD : 0),
      y: (b[1] + b[3]) / 2,
      text: value,
      fontSize: size,
      fontWeight: weight,
      fill,
      verticalAlign: 'middle',
      width: b[2] - b[0] - (plate ? 2 * PAD : 0),
      overflow: 'truncate',
      ...(plate ? { backgroundColor: alpha(ch.surface, 0.9), padding: [1, PAD], borderRadius: 3 } : { stroke: alpha(ch.surface, 0.85), lineWidth: 3 }),
    }),
  });

  const renderHighlight: Render = (params, api) => {
    const h = highlights[params.dataIndex];
    const cs = params.coordSys;
    const left = Math.max(center(api, h.from, 0)[0], cs.x);
    const right = Math.min(center(api, h.to, 0)[0], cs.x + cs.width);
    if (right <= left) return none();
    const children: El[] = [
      { type: 'rect', silent: true, shape: { x: left, y: cs.y, width: right - left, height: cs.height }, style: { fill: alpha(accent, mode === 'light' ? 0.12 : 0.16), stroke: alpha(accent, 0.7), lineWidth: 1, lineDash: [4, 3] } },
    ];
    if (h.title) {
      const w = Math.min(measure(h.title, 11, 600) + 4, Math.max(right - left, 140), cs.x + cs.width - left);
      const b = take([[left, cs.y - 20, left + w, cs.y - 4]], cs, true);
      // The title is a hover target of its own (the shaded area lets the chart through).
      if (b) children.push({ ...label(b, h.title, 11, ch.ink2, 600, false), silent: false });
    }
    return { type: 'group', children };
  };

  const renderGap: Render = (params, api) => {
    const g = gaps[params.dataIndex];
    const cs = params.coordSys;
    const li = index.get(g.lane)!;
    const [x1, y] = center(api, g.from, li);
    const x2 = center(api, g.to, li)[0];
    if (off(cs, x1, x2, 0)) return none();
    const width = Math.max(x2 - x1, 1);
    // Below the row of site names, around the lane's line.
    const children: El[] = [
      { type: 'rect', shape: { x: x1, y: y - 7, width, height: 31, r: 3 }, style: { fill: hatch(alpha(ch.muted, 0.45), alpha(ch.muted, 0.15)), stroke: alpha(ch.muted, 0.7), lineWidth: 1, lineDash: [3, 3] } },
    ];
    // Centred in the part on screen, else to one side, away from the arrows; just the length when the words do not fit.
    const left = Math.max(x1, cs.x);
    const right = Math.min(x2, cs.x + cs.width);
    const mid = (left + right) / 2;
    const value = [`ไม่มีบันทึก ${fmtSpan(g.end - g.start)}`, fmtSpan(g.end - g.start)].find((v) => measure(v, 11) + 2 * PAD <= right - left - 8);
    if (value) {
      const w = measure(value, 11) + 2 * PAD;
      const b = take(
        [
          [mid - w / 2, y - 8, mid + w / 2, y + 8],
          [left + 4, y - 8, left + 4 + w, y + 8],
          [right - 4 - w, y - 8, right - 4, y + 8],
        ],
        cs,
      );
      if (b) onTop.push(label(b, value, 11, ch.ink2));
    }
    return { type: 'group', children };
  };

  const renderSite: Render = (params, api) => {
    const s = sites[params.dataIndex];
    const cs = params.coordSys;
    const li = index.get(s.lane)!;
    const [x1, y] = center(api, s.from, li);
    const x2 = Math.max(center(api, s.to, li)[0], x1 + 2);
    if (off(cs, x1, x2, 0)) return none();
    const children: El[] = [{ type: 'rect', shape: { x: x1, y: y - 26, width: x2 - x1, height: 3, r: 1.5 }, style: { fill: alpha(ch.muted, s.shade ? 0.6 : 0.32) } }];
    // Named from where the run starts (or the chart's left edge) up to where the next one does.
    const left = Math.max(x1, cs.x);
    const w = Math.min(measure(s.label, 10), center(api, s.next, li)[0] - left - 6, 220);
    if (w >= 30) {
      const b = take([[left, y - 21, left + w, y - 9]], cs);
      if (b) onTop.push(label(b, s.label, 10, ch.muted, 400, false));
    }
    return { type: 'group', children };
  };

  const renderMark: Render = (params, api) => {
    const m = marks[params.dataIndex];
    const li = index.get(m.lane)!;
    const [x, y] = center(api, m.ts, li);
    if (off(params.coordSys, x)) return none();
    const color = lanes[li].color;
    const missed = m.it.service === 'call' && m.it.answered === false;
    const mark =
      m.it.service === 'sms'
        ? { type: 'rect', shape: { x: x - 3, y: y - 3, width: 6, height: 6, r: 1 }, style: { fill: color, stroke: ring, lineWidth: 1 } }
        : { type: 'circle', shape: { cx: x, cy: y, r: 3.5 }, style: missed ? { fill: ring, stroke: color, lineWidth: 1.5 } : { fill: color, stroke: ring, lineWidth: 1 } };
    return { type: 'group', children: [{ type: 'circle', shape: { cx: x, cy: y, r: 7 }, style: { fill: 'rgba(0,0,0,0)' } }, mark] };
  };

  const renderLink: Render = (params, api) => {
    const l = links[params.dataIndex];
    const cs = params.coordSys;
    const fi = index.get(l.from)!;
    const [x, y1] = center(api, l.ts, fi);
    if (off(cs, x)) return none();
    const y2 = center(api, l.ts, index.get(l.to)!)[1];
    const dir = Math.sign(y2 - y1) || 1;
    const color = lanes[fi].color;
    const missed = l.service === 'call' && l.answered === false;
    const lineDash = l.service === 'sms' ? [5, 3] : missed ? [2, 3] : undefined;
    const opacity = missed ? 0.65 : 1;
    const dot = (cy: number) => ({ type: 'circle', shape: { cx: x, cy, r: 3 }, style: missed ? { fill: ring, stroke: color, lineWidth: 1.5 } : { fill: color, stroke: ring, lineWidth: 1 } });
    const children: El[] = [
      { type: 'line', shape: { x1: x, y1, x2: x, y2 }, style: { stroke: 'rgba(0,0,0,0)', lineWidth: 9 } },
      { type: 'line', silent: true, shape: { x1: x, y1: y1 + dir * 3, x2: x, y2: y2 - dir * (l.directed ? 8 : 3) }, style: { stroke: color, lineWidth: 1.6, lineDash, opacity } },
      ...(l.directed ? [{ type: 'polygon', silent: true, shape: { points: [[x, y2], [x - 4.5, y2 - dir * 9], [x + 4.5, y2 - dir * 9]] }, style: { fill: color, opacity } }] : [dot(y2)]),
      dot(y1),
    ];
    // Beside the arrow, on the right first: between two lanes it passes (the
    // one nearest its middle first), off the lanes' own lines and dots; else
    // halfway along it, or nearer either end.
    if (x >= cs.x && x <= cs.x + cs.width) {
      const value = linkLabel(l);
      const w = measure(value, 10.5) + 2 * PAD;
      const mid = (y1 + y2) / 2;
      const ti = index.get(l.to)!;
      const between: number[] = [];
      for (let i = Math.min(fi, ti); i < Math.max(fi, ti); i++) between.push((center(api, l.ts, i)[1] + center(api, l.ts, i + 1)[1]) / 2);
      between.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid));
      // Taller lanes (full screen) leave room for more rows of labels between
      // them: as many as fit below the upper lane's hatching and above the
      // lower lane's site names.
      const h = band(api);
      const rows = (b: number) => {
        const out = [b];
        for (let k = 1; ; k++) {
          const up = b - 17 * k;
          const down = b + 17 * k;
          const upFits = up - 8 >= b - (h / 2 - 24);
          const downFits = down + 8 <= b + (h / 2 - 26);
          if (upFits) out.push(up);
          if (downFits) out.push(down);
          if (!upFits && !downFits) return out;
        }
      };
      const ys = [...between.flatMap(rows), mid, y1 + (y2 - y1) / 4, y1 + ((y2 - y1) * 3) / 4];
      const b = take(
        ys.flatMap((y) => [
          [x + 4, y - 8, x + 4 + w, y + 8] as Box,
          [x - 4 - w, y - 8, x - 4, y + 8] as Box,
        ]),
        cs,
      );
      if (b) onTop.push(label(b, value, 10.5, ch.ink2));
    }
    return { type: 'group', children };
  };

  const renderEvent: Render = (params, api) => {
    const e = events[params.dataIndex];
    const cs = params.coordSys;
    const li = index.get(e.lane)!;
    const [x, y] = center(api, e.ts, li);
    const w = Math.min(measure(e.title, 11, 600) + 2 * PAD, 240);
    if (e.endTs) {
      const width = Math.max(center(api, e.endTs, li)[0] - x, 3);
      if (off(cs, x, x + width, 0)) return none();
      const left = Math.max(x, cs.x);
      const right = Math.min(x + width, cs.x + cs.width);
      const children: El[] = [{ type: 'rect', shape: { x, y: y - 8, width, height: 16, r: 4 }, style: { fill: alpha(ch.ink, 0.16), stroke: ch.ink, lineWidth: 1 } }];
      // Inside the bar when it is wide enough, else beside it.
      const inside = right - left >= Math.min(w, 80) + 8 ? take([[left + 4, y - 8, left + 4 + Math.min(w, right - left - 8), y + 8]], cs) : undefined;
      if (inside) children.push(label(inside, e.title, 11, ch.ink, 600, false));
      else {
        const b = take([[x + width + 4, y - 8, x + width + 4 + w, y + 8], [x - 4 - w, y - 8, x - 4, y + 8]], cs);
        if (b) children.push(label(b, e.title, 11, ch.ink, 600));
      }
      return { type: 'group', children };
    }
    if (off(cs, x)) return none();
    const children: El[] = [{ type: 'polygon', shape: { points: [[x, y - 7], [x + 7, y], [x, y + 7], [x - 7, y]] }, style: { fill: ch.ink, stroke: ring, lineWidth: 1.5 } }];
    const b = take([[x + 10, y - 8, x + 10 + w, y + 8], [x - 10 - w, y - 8, x - 10, y + 8], [x - w / 2, y - 26, x + w / 2, y - 10]], cs);
    if (b) children.push(label(b, e.title, 11, ch.ink, 600));
    return { type: 'group', children };
  };

  // The labels kept for the top layer, drawn after everything else has been placed.
  const renderLabels: Render = () => (onTop.length ? { type: 'group', children: onTop.slice() } : none());

  const custom = (id: string, data: number[][], renderItem: Render, encode: El, z: number, clip = true): El => ({
    id,
    type: 'custom',
    data,
    renderItem,
    encode,
    z,
    clip,
    // Drawn whole, never a few hundred items a frame: ECharts does not clip
    // what it draws in steps (3,000 items or more, months of records), so
    // dots zoomed out of view landed on the lane names; and the labels are
    // placed as the series are drawn, in their order, in one go.
    progressive: 0,
    animation: false,
  });

  const option: EChartsCoreOption = {
    useUTC: true,
    animation: false,
    textStyle: ch.textStyle,
    grid: { left: headW, right: compact ? 10 : 18, top: TOP, bottom: BOTTOM, containLabel: false },
    tooltip: { ...ch.tooltip, trigger: 'item', formatter: tooltip },
    xAxis: {
      type: 'time',
      min: from,
      max: to,
      position: 'bottom',
      axisLine: { lineStyle: { color: ch.axisColor } },
      axisTick: { show: false },
      splitLine: { show: true, lineStyle: { color: ch.gridColor, width: 1 } },
      axisLabel: {
        color: ch.muted,
        fontSize: 11,
        hideOverlap: true,
        formatter: (v: number) => (fmtTime(v) === '00:00:00' ? `{d|${fmtDate(v, year).slice(0, 5)}}` : hhmm(v)),
        rich: { d: { fontWeight: 600, color: ch.ink2, fontSize: 11 } },
      },
    },
    yAxis: { type: 'category', data: lanes.map((l) => l.key), inverse: true, show: false },
    dataZoom: [
      { type: 'inside', xAxisIndex: 0, filterMode: 'none' },
      { type: 'slider', xAxisIndex: 0, filterMode: 'none', height: 16, bottom: 6, borderColor: 'transparent', showDetail: false, textStyle: { color: ch.muted } },
    ],
    // Drawn by z; laid out (and labelled) in this order: lanes, highlights, events, gaps, calls, sites, marks, and last the top layer of labels.
    series: [
      custom('lanes', lanes.map((_, i) => [from, i]), renderLane, { x: 0, y: 1 }, 0, false),
      custom('highlights', highlights.map((h) => [h.from, h.to, 0]), renderHighlight, { x: [0, 1], y: 2 }, 1, false),
      custom('events', events.map((e) => [e.ts, e.endTs ?? e.ts, index.get(e.lane)!]), renderEvent, { x: [0, 1], y: 2 }, 7),
      custom('gaps', gaps.map((g) => [g.from, g.to, index.get(g.lane)!]), renderGap, { x: [0, 1], y: 2 }, 2),
      custom('links', links.map((l) => [l.ts, index.get(l.from)!, index.get(l.to)!]), renderLink, { x: 0, y: [1, 2] }, 5),
      custom('sites', sites.map((s) => [s.from, s.to, index.get(s.lane)!]), renderSite, { x: [0, 1], y: 2 }, 3),
      custom('marks', marks.map((m) => [m.ts, index.get(m.lane)!]), renderMark, { x: 0, y: 1 }, 4),
      { ...custom('labels', lanes.length ? [[from, 0]] : [], renderLabels, { x: 0, y: 1 }, 6, false), silent: true },
    ],
  };
  return { option, events, marks, links };
}

/** The legend under the chart's title. */
export function swimlaneLegend(mode: ThemeMode): { color: string; label: string; shape?: 'rect' | 'line' | 'dot' }[] {
  const ch = chrome(mode);
  return [
    { color: ch.ink2, label: 'ลูกศร = โทร (จากผู้โทรถึงผู้รับ สีตามผู้โทร) · เส้นประ = SMS · จุดประจาง = ไม่ได้รับสาย', shape: 'line' },
    { color: ch.ink2, label: 'จุดบนแถว = ติดต่อกับเลขที่ไม่อยู่ในผัง (● โทร ■ SMS ○ ไม่ได้รับ)', shape: 'dot' },
    { color: alpha(ch.muted, 0.5), label: 'แถบลาย = ไม่มีบันทึก · ชื่อตัวเล็กบนแถว = เสาที่ใช้', shape: 'rect' },
    { color: ch.ink, label: '◆ เหตุการณ์ที่กรอกเอง', shape: 'rect' },
    { color: alpha(CATEGORICAL[mode][3], 0.5), label: 'ช่วงที่ไฮไลต์', shape: 'rect' },
  ];
}
