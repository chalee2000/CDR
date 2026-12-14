import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { ECharts } from 'echarts/core';
import { siteLabelOf } from '../lib/analysis/locations';
import { recordWhat } from '../lib/analysis/mapLines';
import {
  busiestDay,
  contactsBetween,
  dataSpan,
  defaultLanes,
  handsetsBetween,
  laneKey,
  swimlane,
  type LaneLink,
  type LaneRef,
} from '../lib/analysis/swimlane';
import {
  cleanLane,
  DEFAULT_GAP_HOURS,
  GAP_HOUR_CHOICES,
  laneOfKey,
  MAX_EVENTS,
  MAX_HIGHLIGHTS,
  MAX_LANES,
  newId,
  sortedEvents,
  type CaseEvent,
  type Highlight,
} from '../lib/caseTimeline';
import { datasetName } from '../lib/dataset';
import { imei15, imeiCore } from '../lib/imei';
import { CHROME } from '../lib/palette';
import { normalizeNumber } from '../lib/phone';
import { personName } from '../lib/profiles';
import { DAY, dayKey, fmtDateTime, fmtSeconds, fmtSpan, fromLocalInput, isoText, startOfDay, toLocalInput } from '../lib/time';
import { fmtInt } from '../lib/util';
import { ChartCard, EChart } from '../components/Chart';
import { DataTable, type Column } from '../components/DataTable';
import { Caveat, Section } from '../components/bits';
import { downloadDataUrl } from '../components/download';
import { describeLanes, swimlaneFit, swimlaneHeight, swimlaneLegend, swimlaneOption } from '../components/swimlaneOption';
import { useEffectiveTheme, useStore } from '../state/store';

/** One line of the sequence table under the chart. */
interface SeqRow {
  key: string;
  ts: number;
  end?: number;
  kind: string;
  lane: string;
  other: string;
  detail: string;
}

const NEW_LANE = '__new';

/** native: the Fullscreen API; css: a fixed overlay where the API is missing (iPhone). */
type Full = 'off' | 'native' | 'css';

/** How long a click on the chart waits for a second one (a double click shows it full screen). */
const DBL_WAIT_MS = 250;

export function SwimlaneView() {
  const { datasets, settings, profiles, timeline, updateTimeline, openPeer, notify } = useStore();
  const mode = useEffectiveTheme();
  const year = settings.yearStyle;
  const chartRef = useRef<ECharts | null>(null);
  const compact = useNarrow(700);

  const span = useMemo(() => dataSpan(datasets, settings), [datasets, settings]);
  const handsets = useMemo(() => (span ? handsetsBetween(datasets, settings, span.lo, span.hi + 1) : []), [datasets, settings, span]);
  const handsetUsers = useMemo(() => new Map(handsets.map((h) => [h.imei, h.numbers])), [handsets]);
  const baseLanes = useMemo(() => (span ? defaultLanes(datasets, settings, span.lo, span.hi + 1) : []), [datasets, settings, span]);

  // The lanes: as the user set them, or the default plus every lane an event sits on.
  const lanes = useMemo<LaneRef[]>(() => {
    if (timeline.lanes) return timeline.lanes;
    const out = [...baseLanes];
    const seen = new Set(out.map(laneKey));
    for (const e of sortedEvents(timeline.events)) {
      const l = laneOfKey(e.lane);
      if (l && !seen.has(e.lane) && out.length < MAX_LANES) {
        seen.add(e.lane);
        out.push(l);
      }
    }
    return out;
  }, [timeline.lanes, timeline.events, baseLanes]);
  const keys = useMemo(() => new Set(lanes.map(laneKey)), [lanes]);

  const busiest = useMemo(() => busiestDay(datasets, settings, lanes), [datasets, settings, lanes]);
  const [from, to] = useMemo((): [number, number] => {
    const r = timeline.range;
    if (r && span && r[1] > span.lo && r[0] <= span.hi) return r;
    const day = busiest ? Date.parse(`${busiest}T00:00:00Z`) : startOfDay(span?.lo ?? 0);
    return [day, day + DAY];
  }, [timeline.range, span, busiest]);
  const gapHours = timeline.gapHours ?? DEFAULT_GAP_HOURS;

  const chart = useMemo(() => swimlane(datasets, settings, lanes, from, to, gapHours), [datasets, settings, lanes, from, to, gapHours]);
  const views = useMemo(() => describeLanes(lanes, datasets, profiles, handsetUsers, mode), [lanes, datasets, profiles, handsetUsers, mode]);
  const viewOf = useMemo(() => new Map(views.map((v) => [v.key, v])), [views]);
  const nameOf = useMemo(() => {
    const alias = new Map(datasets.filter((d) => d.label !== d.target).map((d) => [d.target, d.label]));
    return (n: string) => personName(profiles[n]) ?? alias.get(n);
  }, [datasets, profiles]);
  const fileOf = useMemo(() => {
    const byId = new Map(datasets.map((d) => [d.id, datasetName(d)]));
    return (id: string) => byId.get(id) ?? id;
  }, [datasets]);
  const drawn = useMemo(
    () => swimlaneOption({ lanes: views, chart, events: timeline.events, highlights: timeline.highlights, from, to, mode, year, nameOf, fileOf, compact }),
    [views, chart, timeline.events, timeline.highlights, from, to, mode, year, nameOf, fileOf, compact],
  );

  const laneText = (key: string) => {
    const v = viewOf.get(key);
    if (v) return v.sub ? `${v.name} (${v.sub})` : v.name;
    return laneOfKey(key)?.id ?? key;
  };

  // ------------------------------------------------------------ period
  const setRange = (a: number, b: number) => {
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return;
    updateTimeline((t) => ({ ...t, range: [a, b] }), 'view');
  };
  const width = to - from;
  const shift = (dir: 1 | -1) => setRange(from + dir * width, to + dir * width);
  const pickDay = (value: string) => {
    const day = fromLocalInput(value);
    if (Number.isFinite(day)) setRange(day + (from - startOfDay(from)), day + (from - startOfDay(from)) + width);
  };
  const isWholeDay = from === startOfDay(from) && width === DAY;

  // ------------------------------------------------------------ lanes
  // The period on screen is kept with the lanes: the default day is the busiest
  // between the lanes, so it would move to another day as lanes come and go.
  const setLanes = (list: LaneRef[] | undefined) => updateTimeline((t) => ({ ...t, lanes: list, range: [from, to] }));
  const moveLane = (i: number, dir: 1 | -1) => {
    const list = [...lanes];
    [list[i], list[i + dir]] = [list[i + dir], list[i]];
    setLanes(list);
  };
  const addLane = (l: LaneRef | undefined) => {
    if (!l || keys.has(laneKey(l)) || lanes.length >= MAX_LANES) return false;
    setLanes([...lanes, l]);
    return true;
  };
  const contacts = useMemo(() => contactsBetween(datasets, settings, from, to).filter((c) => !keys.has(laneKey({ kind: 'number', id: c.peer }))).slice(0, 60), [datasets, settings, from, to, keys]);
  const missingTargets = useMemo(() => [...new Set(datasets.map((d) => d.target))].filter((t) => t && !keys.has(laneKey({ kind: 'number', id: t }))), [datasets, keys]);
  const freeHandsets = handsets.filter((h) => !keys.has(laneKey({ kind: 'imei', id: h.imei })));
  const [pick, setPick] = useState('');
  const [typedKind, setTypedKind] = useState<LaneRef['kind']>('number');
  const [typed, setTyped] = useState('');
  const [typedError, setTypedError] = useState<string>();
  const addTyped = (e: FormEvent) => {
    e.preventDefault();
    let lane: LaneRef | undefined;
    if (typedKind === 'number') {
      const n = normalizeNumber(typed);
      lane = n.key && n.kind !== 'none' ? { kind: 'number', id: n.key } : undefined;
    } else if (typedKind === 'imei') {
      const core = imeiCore(typed);
      lane = core ? { kind: 'imei', id: imei15(core) } : undefined;
    } else lane = cleanLane({ kind: 'custom', id: typed });
    if (!lane) return setTypedError(typedKind === 'imei' ? 'IMEI ต้องมีตัวเลขอย่างน้อย 14 หลัก' : typedKind === 'number' ? 'อ่านเบอร์นี้ไม่ได้' : 'ใส่ชื่อแถว');
    if (keys.has(laneKey(lane))) return setTypedError('แถวนี้อยู่ในผังแล้ว');
    if (!addLane(lane)) return setTypedError(`ผังมีได้ไม่เกิน ${MAX_LANES} แถว`);
    setTyped('');
    setTypedError(undefined);
  };

  // ------------------------------------------------------------ events
  const [editing, setEditing] = useState<string>();
  const [evLane, setEvLane] = useState('');
  const [evNewLane, setEvNewLane] = useState('');
  const [evTs, setEvTs] = useState('');
  const [evEnd, setEvEnd] = useState('');
  const [evTitle, setEvTitle] = useState('');
  const [evNote, setEvNote] = useState('');
  const [evError, setEvError] = useState<string>();
  const titleInput = useRef<HTMLInputElement>(null);
  const editLane = editing ? timeline.events.find((e) => e.id === editing)?.lane : undefined;
  const firstCustom = lanes.find((l) => l.kind === 'custom');
  // The lane last picked while it is still there (or the edited event's), else the first event lane.
  const laneChoice = evLane && (evLane === NEW_LANE || keys.has(evLane) || evLane === editLane) ? evLane : firstCustom ? laneKey(firstCustom) : NEW_LANE;
  const resetEvent = () => {
    setEditing(undefined);
    setEvTitle('');
    setEvNote('');
    setEvEnd('');
    setEvNewLane('');
    setEvError(undefined);
  };
  const editEvent = (e: CaseEvent) => {
    setEditing(e.id);
    setEvLane(e.lane);
    setEvTs(toLocalInput(e.ts));
    setEvEnd(e.endTs ? toLocalInput(e.endTs) : '');
    setEvTitle(e.title);
    setEvNote(e.note ?? '');
    setEvError(undefined);
    titleInput.current?.focus();
  };
  const saveEvent = (ev: FormEvent) => {
    ev.preventDefault();
    const lane = laneChoice === NEW_LANE ? cleanLane({ kind: 'custom', id: evNewLane }) : laneOfKey(laneChoice);
    const ts = fromLocalInput(evTs);
    const end = evEnd ? fromLocalInput(evEnd) : undefined;
    const title = evTitle.replace(/\s+/g, ' ').trim();
    if (!lane) return setEvError('เลือกแถว หรือใส่ชื่อแถวเหตุการณ์ใหม่');
    if (!Number.isFinite(ts)) return setEvError('ใส่วันและเวลาของเหตุการณ์');
    if (end !== undefined && !(end > ts)) return setEvError('เวลาสิ้นสุดต้องอยู่หลังเวลาเริ่ม');
    if (!title) return setEvError('ใส่ชื่อเหตุการณ์');
    if (!editing && timeline.events.length >= MAX_EVENTS) return setEvError(`เหตุการณ์มีได้ไม่เกิน ${fmtInt(MAX_EVENTS)} รายการ`);
    const key = laneKey(lane);
    const item: CaseEvent = { id: editing ?? newId(), lane: key, ts, title: title.slice(0, 200), ...(end ? { endTs: end } : {}), ...(evNote.trim() ? { note: evNote.trim().slice(0, 4000) } : {}) };
    updateTimeline((t) => ({
      ...t,
      events: editing ? t.events.map((e) => (e.id === editing ? item : e)) : [...t.events, item],
      // A lane picked by hand gets the new event lane too.
      lanes: t.lanes && !t.lanes.some((l) => laneKey(l) === key) && t.lanes.length < MAX_LANES ? [...t.lanes, lane] : t.lanes,
    }));
    setEvLane(key);
    resetEvent();
    if (ts < from || ts >= to) notify('info', `บันทึกเหตุการณ์ "${title}" แล้ว — อยู่นอกช่วงที่แสดง (${fmtDateTime(ts, year)})`);
  };
  const removeEvent = (e: CaseEvent) => {
    if (!window.confirm(`ลบเหตุการณ์ "${e.title}" หรือไม่`)) return;
    updateTimeline((t) => ({ ...t, events: t.events.filter((x) => x.id !== e.id) }));
    if (editing === e.id) resetEvent();
  };

  // ------------------------------------------------------------ highlights
  const [hlFrom, setHlFrom] = useState('');
  const [hlTo, setHlTo] = useState('');
  const [hlTitle, setHlTitle] = useState('');
  const [hlError, setHlError] = useState<string>();
  const fillFromZoom = () => {
    const c = chartRef.current;
    const dz = (c?.getOption() as { dataZoom?: { start?: number; end?: number }[] } | undefined)?.dataZoom?.[0];
    const a = from + (width * (dz?.start ?? 0)) / 100;
    const b = from + (width * (dz?.end ?? 100)) / 100;
    setHlFrom(toLocalInput(Math.floor(a / 60_000) * 60_000));
    setHlTo(toLocalInput(Math.ceil(b / 60_000) * 60_000));
  };
  const addHighlight = (ev: FormEvent) => {
    ev.preventDefault();
    const a = fromLocalInput(hlFrom);
    const b = fromLocalInput(hlTo);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return setHlError('ใส่เวลาเริ่มและเวลาสิ้นสุด');
    if (b <= a) return setHlError('เวลาสิ้นสุดต้องอยู่หลังเวลาเริ่ม');
    if (timeline.highlights.length >= MAX_HIGHLIGHTS) return setHlError(`ไฮไลต์มีได้ไม่เกิน ${MAX_HIGHLIGHTS} ช่วง`);
    const title = hlTitle.replace(/\s+/g, ' ').trim().slice(0, 200);
    const h: Highlight = { id: newId(), from: a, to: b, ...(title ? { title } : {}) };
    updateTimeline((t) => ({ ...t, highlights: [...t.highlights, h].sort((x, y) => x.from - y.from) }));
    setHlTitle('');
    setHlError(undefined);
  };

  // ------------------------------------------------------------ chart
  const savePng = () => {
    const url = chartRef.current?.getDataURL({ type: 'png', pixelRatio: 3, backgroundColor: CHROME[mode].surface, excludeComponents: ['dataZoom'] });
    if (url) downloadDataUrl(url, `cdr-swimlane-${dayKey(from)}${isWholeDay ? '' : `-${toLocalInput(from).slice(11).replace(':', '')}`}.png`);
  };
  // ------------------------------------------------------------ full screen
  // The period bar and the chart go full screen together, the lanes taller to fill it.
  const stage = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState<Full>('off');
  const [room, setRoom] = useState(0);
  const exitFull = useCallback(() => {
    if (stage.current && document.fullscreenElement === stage.current) void document.exitFullscreen().catch(() => undefined);
    setFull('off');
  }, []);
  const enterFull = () => {
    const el = stage.current;
    if (!el) return;
    if (el.requestFullscreen) el.requestFullscreen().catch(() => setFull('css'));
    else setFull('css');
  };
  const toggleFull = () => (full === 'off' ? enterFull() : exitFull());
  /** Leaves full screen, then does `fn` (what it opens is outside the full-screen part). */
  const leaveFullThen = (fn: () => void) => {
    const el = stage.current;
    if (el && document.fullscreenElement === el) {
      document.addEventListener('fullscreenchange', fn, { once: true });
      document.exitFullscreen().catch(() => {
        document.removeEventListener('fullscreenchange', fn);
        fn();
      });
    } else fn();
    setFull('off');
  };
  useEffect(() => {
    const on = () => setFull((f) => (stage.current && document.fullscreenElement === stage.current ? 'native' : f === 'native' ? 'off' : f));
    document.addEventListener('fullscreenchange', on);
    return () => {
      document.removeEventListener('fullscreenchange', on);
      // Leaving the tab ends full screen too.
      if (document.fullscreenElement?.classList.contains('sl-stage')) void document.exitFullscreen().catch(() => undefined);
    };
  }, []);
  useEffect(() => {
    if (full === 'off') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      exitFull();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [full, exitFull]);
  // The room left for the chart on the full screen.
  useEffect(() => {
    const el = fill.current;
    if (!el || full === 'off') return;
    const measure = () => setRoom(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [full]);

  // A click waits briefly, so that double-clicking does not also open what is under the pointer.
  const pending = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(pending.current), []);
  const onChartClick = (p: { data?: unknown; dataType?: string; event?: { event?: MouseEvent } } & { seriesId?: string; dataIndex?: number }) => {
    const i = p.dataIndex;
    if (i == null) return;
    let act: (() => void) | undefined;
    if (p.seriesId === 'lanes') {
      const n = views[i]?.number;
      if (n) act = () => openPeer(n);
    } else if (p.seriesId === 'marks') {
      const peer = drawn.marks[i]?.it.peer;
      if (peer) act = () => openPeer(peer);
    } else if (p.seriesId === 'events') {
      const e = drawn.events[i];
      if (e) act = () => editEvent(e);
    }
    clearTimeout(pending.current);
    if (act) pending.current = setTimeout(() => leaveFullThen(act), DBL_WAIT_MS);
  };
  const onChartDblClick = () => {
    clearTimeout(pending.current);
    toggleFull();
  };

  // ------------------------------------------------------------ sequence table
  const [withMarks, setWithMarks] = useState(false);
  const linkWhat = (l: LaneLink) => (l.service === 'sms' ? 'SMS' : l.answered === false ? 'โทร (ไม่ได้รับสาย)' : 'โทร');
  const rows = useMemo((): SeqRow[] => {
    const out: SeqRow[] = [];
    drawn.links.forEach((l, i) =>
      out.push({
        key: `l${i}`,
        ts: l.ts,
        kind: linkWhat(l),
        lane: laneText(l.from),
        other: laneText(l.to),
        detail: [
          l.service === 'call' && l.answered !== false && l.durationSec != null ? `ใช้สาย ${fmtSeconds(l.durationSec)}` : '',
          ...l.records.map((r) => (r.it.targetObs?.cell ? `เสา ${siteLabelOf(r.it.targetObs.cell).label} (ไฟล์ ${fileOf(r.ds)})` : '')),
        ]
          .filter(Boolean)
          .join(' · '),
      }),
    );
    for (const e of timeline.events)
      if ((e.endTs ?? e.ts) >= from && e.ts < to) out.push({ key: `e${e.id}`, ts: e.ts, end: e.endTs, kind: 'เหตุการณ์', lane: laneText(e.lane), other: '', detail: e.note ? `${e.title} — ${e.note}` : e.title });
    chart.gaps.forEach((g, i) => {
      if (keys.has(g.lane)) out.push({ key: `g${i}`, ts: g.start, end: g.end, kind: 'ไม่มีบันทึก', lane: laneText(g.lane), other: '', detail: fmtSpan(g.end - g.start) });
    });
    if (withMarks)
      drawn.marks.forEach((m, i) =>
        out.push({
          key: `m${i}`,
          ts: m.ts,
          kind: recordWhat(m.it),
          lane: laneText(m.lane),
          other: m.it.peer ? (nameOf(m.it.peer) ? `${m.it.peer} (${nameOf(m.it.peer)})` : m.it.peer) : '-',
          detail: m.it.targetObs?.cell ? `เสา ${siteLabelOf(m.it.targetObs.cell).label}` : '',
        }),
      );
    return out.sort((a, b) => a.ts - b.ts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawn, chart, timeline.events, from, to, keys, withMarks, viewOf, nameOf, fileOf]);
  const cols: Column<SeqRow>[] = [
    { key: 'ts', header: 'เวลา', render: (r) => fmtDateTime(r.ts, year), sortValue: (r) => r.ts, csv: (r) => isoText(r.ts) },
    { key: 'end', header: 'ถึง', render: (r) => (r.end ? fmtDateTime(r.end, year) : ''), sortValue: (r) => r.end, csv: (r) => isoText(r.end) },
    { key: 'kind', header: 'รายการ', render: (r) => r.kind, sortValue: (r) => r.kind },
    { key: 'lane', header: 'แถว (ผู้โทร / ผู้ส่ง)', render: (r) => r.lane, sortValue: (r) => r.lane },
    { key: 'other', header: 'ถึง (แถว / คู่สาย)', render: (r) => r.other, sortValue: (r) => r.other },
    { key: 'detail', header: 'รายละเอียด', render: (r) => r.detail, sortValue: (r) => r.detail },
  ];

  if (!span) return null;
  const linkCount = drawn.links.length;
  const minInput = `${dayKey(span.lo)}T00:00`;
  const maxInput = `${dayKey(span.hi)}T23:59`;

  return (
    <>
      <div ref={stage} className={`sl-stage${full !== 'off' ? ' is-full' : ''}${full === 'css' ? ' is-max' : ''}`}>
        <div className="card sl-toolbar" role="group" aria-label="ช่วงเวลาที่แสดง">
          <div className="btn-group">
            <button className="btn small" type="button" onClick={() => shift(-1)} aria-label="ช่วงก่อนหน้า" title="ช่วงก่อนหน้า">
              ◀
            </button>
            <button className="btn small" type="button" onClick={() => shift(1)} aria-label="ช่วงถัดไป" title="ช่วงถัดไป">
              ▶
            </button>
          </div>
          <label className="field inline">
            <span>วันที่</span>
            <input className="input" type="date" value={dayKey(from)} min={dayKey(span.lo)} max={dayKey(span.hi)} onChange={(e) => pickDay(e.target.value)} />
          </label>
          <label className="field inline">
            <span>ตั้งแต่</span>
            <input
              className="input"
              type="datetime-local"
              value={toLocalInput(from)}
              min={minInput}
              max={maxInput}
              onChange={(e) => {
                const a = fromLocalInput(e.target.value);
                setRange(a, a < to ? to : a + width);
              }}
            />
          </label>
          <label className="field inline">
            <span>ถึง</span>
            <input className="input" type="datetime-local" value={toLocalInput(to)} onChange={(e) => setRange(from, fromLocalInput(e.target.value))} />
          </label>
          <div className="seg" role="group" aria-label="ช่วงสำเร็จรูป">
            <button type="button" aria-pressed={isWholeDay} onClick={() => setRange(startOfDay(from), startOfDay(from) + DAY)}>
              ทั้งวัน
            </button>
            <button type="button" onClick={() => setRange(startOfDay(from) - DAY, startOfDay(from) + 2 * DAY)}>
              3 วัน
            </button>
            <button type="button" aria-pressed={from === startOfDay(span.lo) && to === startOfDay(span.hi) + DAY} onClick={() => setRange(startOfDay(span.lo), startOfDay(span.hi) + DAY)}>
              ทุกวันที่มีข้อมูล
            </button>
            {busiest && (
              <button type="button" title="วันที่มีลูกศรระหว่างแถวในผังมากที่สุด" onClick={() => setRange(Date.parse(`${busiest}T00:00:00Z`), Date.parse(`${busiest}T00:00:00Z`) + DAY)}>
                วันที่ติดต่อกันมากที่สุด
              </button>
            )}
          </div>
          <label className="field inline">
            <span>แรเงาช่วงไม่มีบันทึก ≥</span>
            <select className="input" value={gapHours} onChange={(e) => updateTimeline((t) => ({ ...t, gapHours: Number(e.target.value) }), 'view')}>
              {GAP_HOUR_CHOICES.map((h) => (
                <option key={h} value={h}>
                  {h} ชม.
                </option>
              ))}
            </select>
          </label>
        </div>

        <ChartCard
          title="ผังไทม์ไลน์"
          sub={
            <>
              {fmtDateTime(from, year).slice(0, -3)} – {fmtDateTime(to, year).slice(0, -3)} · ลูกศรระหว่างแถว {fmtInt(linkCount)} · ติดต่อกับเลขนอกผัง {fmtInt(drawn.marks.length)} · ช่วงไม่มีบันทึก{' '}
              {fmtInt(chart.gaps.filter((g) => keys.has(g.lane)).length)} · หมุนล้อเมาส์หรือลากแถบด้านล่างเพื่อซูม · คลิกชื่อแถวหรือจุดเพื่อดูรายละเอียดคู่สาย ·{' '}
              {full === 'off' ? 'ดับเบิลคลิกผังเพื่อดูเต็มจอ' : 'ดับเบิลคลิกผังหรือกด Esc เพื่อกลับ'}
            </>
          }
          legend={swimlaneLegend(mode)}
          actions={
            <>
              <button className="btn small" type="button" onClick={toggleFull} title={full === 'off' ? 'หรือดับเบิลคลิกที่ผัง · กด Esc เพื่อกลับ' : 'หรือดับเบิลคลิกที่ผัง หรือกด Esc'}>
                {full === 'off' ? 'เต็มจอ' : 'ออกจากเต็มจอ'}
              </button>
              <button className="btn small" type="button" onClick={savePng}>
                บันทึกภาพ PNG
              </button>
            </>
          }
        >
          <div ref={fill} className="sl-fill">
            <EChart
              option={drawn.option}
              height={full !== 'off' && room > 0 ? swimlaneFit(lanes.length, room) : swimlaneHeight(lanes.length)}
              label="ผังไทม์ไลน์แบบแถว: การโทรและ SMS ระหว่างเป้าหมายและคู่สายตามเวลา"
              merge
              resetKey={`${from}:${to}:${lanes.map(laneKey).join('|')}:${mode}:${compact}`}
              onReady={(c) => (chartRef.current = c)}
              onClick={onChartClick}
              onDblClick={onChartDblClick}
            />
          </div>
        </ChartCard>
      </div>

      <div className="grid two">
        <Section
          title="แถวในผัง"
          sub="เริ่มจากเป้าหมายทุกราย และคู่สายที่ติดต่อกับเป้าหมายตั้งแต่ 2 รายขึ้นไป"
          actions={
            timeline.lanes && (
              <button className="btn small" type="button" onClick={() => setLanes(undefined)}>
                คืนค่าเริ่มต้น
              </button>
            )
          }
        >
          <ol className="lane-list">
            {views.map((v, i) => (
              <li key={v.key} className="lane-item">
                <i aria-hidden="true" className="lane-bar" style={{ background: v.color }} />
                <span className="lane-text">
                  <strong>{v.name}</strong>
                  {v.sub && <span className="mono small">{v.sub}</span>}
                  <span className="muted small">{v.role}</span>
                </span>
                <span className="btn-group">
                  <button className="btn small" type="button" disabled={i === 0} onClick={() => moveLane(i, -1)} aria-label={`เลื่อนแถว ${v.name} ขึ้น`}>
                    ▲
                  </button>
                  <button className="btn small" type="button" disabled={i === views.length - 1} onClick={() => moveLane(i, 1)} aria-label={`เลื่อนแถว ${v.name} ลง`}>
                    ▼
                  </button>
                  <button className="btn small" type="button" onClick={() => setLanes(lanes.filter((_, j) => j !== i))} aria-label={`นำแถว ${v.name} ออกจากผัง`}>
                    ✕
                  </button>
                </span>
              </li>
            ))}
          </ol>
          <div className="sl-add">
            <select className="input" value={pick} onChange={(e) => setPick(e.target.value)} aria-label="เลือกแถวที่จะเพิ่ม">
              <option value="">เลือกแถวที่จะเพิ่ม…</option>
              {missingTargets.length > 0 && (
                <optgroup label="เป้าหมาย">
                  {missingTargets.map((t) => (
                    <option key={t} value={`number:${t}`}>
                      {nameOf(t) ? `${t} ${nameOf(t)}` : t}
                    </option>
                  ))}
                </optgroup>
              )}
              {contacts.length > 0 && (
                <optgroup label="คู่สายที่ติดต่อในช่วงที่แสดง">
                  {contacts.map((c) => (
                    <option key={c.peer} value={`number:${c.peer}`}>
                      {`${c.peer}${nameOf(c.peer) ? ` ${nameOf(c.peer)}` : ''} · ${fmtInt(c.count)} ครั้ง${c.targets > 1 ? ` กับ ${c.targets} เป้าหมาย` : ''}`}
                    </option>
                  ))}
                </optgroup>
              )}
              {freeHandsets.length > 0 && (
                <optgroup label="เครื่องที่เป้าหมายใช้ (IMEI)">
                  {freeHandsets.map((h) => (
                    <option key={h.imei} value={`imei:${h.imei}`}>
                      {`${h.imei} · ${h.numbers.join(', ')}`}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <button
              className="btn small"
              type="button"
              disabled={!pick || lanes.length >= MAX_LANES}
              onClick={() => {
                if (addLane(laneOfKey(pick))) setPick('');
              }}
            >
              เพิ่มแถว
            </button>
          </div>
          <form className="sl-add" onSubmit={addTyped}>
            <select className="input sl-kind" value={typedKind} onChange={(e) => setTypedKind(e.target.value as LaneRef['kind'])} aria-label="ชนิดของแถวที่พิมพ์">
              <option value="number">เบอร์โทร</option>
              <option value="imei">IMEI</option>
              <option value="custom">แถวเหตุการณ์</option>
            </select>
            <input
              className="input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={typedKind === 'number' ? 'เบอร์ที่ต้องการเพิ่ม' : typedKind === 'imei' ? 'IMEI 15 หลัก' : 'ชื่อแถว เช่น รับพัสดุ'}
              aria-label="เบอร์ IMEI หรือชื่อแถวที่จะเพิ่ม"
              maxLength={64}
            />
            <button className="btn small" type="submit" disabled={!typed.trim()}>
              เพิ่ม
            </button>
          </form>
          {typedError && <p className="field-warn">{typedError}</p>}
          <div style={{ marginTop: 10 }}>
            <Caveat>
              เมื่อเพิ่มแถว IMEI ของเครื่องที่เป้าหมายใช้ รายการที่บันทึกจากเครื่องนั้นจะย้ายมาอยู่ในแถว IMEI แทนแถวเบอร์ · แถบลายและชื่อเสาแสดงเฉพาะแถวที่มีไฟล์ CDR ของตัวเอง (เป้าหมายและเครื่อง)
            </Caveat>
          </div>
        </Section>

        <Section title="เหตุการณ์และไฮไลต์ที่กรอกเอง" sub="เช่น เวลารับพัสดุ ภาพจากกล้อง จุดตรวจ · คลิกเหตุการณ์บนผังเพื่อแก้ไข">
          <form className="sl-form" onSubmit={saveEvent} aria-label={editing ? 'แก้ไขเหตุการณ์' : 'เพิ่มเหตุการณ์'}>
            <div className="row2">
              <label className="field">
                <span>แถว</span>
                <select className="input" value={laneChoice} onChange={(e) => setEvLane(e.target.value)}>
                  {lanes.map((l) => (
                    <option key={laneKey(l)} value={laneKey(l)}>
                      {laneText(laneKey(l))}
                    </option>
                  ))}
                  {editLane && !keys.has(editLane) && <option value={editLane}>{laneOfKey(editLane)?.id ?? editLane}</option>}
                  <option value={NEW_LANE}>+ แถวเหตุการณ์ใหม่…</option>
                </select>
              </label>
              {laneChoice === NEW_LANE ? (
                <label className="field">
                  <span>ชื่อแถวใหม่</span>
                  <input className="input" value={evNewLane} onChange={(e) => setEvNewLane(e.target.value)} placeholder="เช่น รับพัสดุ" maxLength={64} />
                </label>
              ) : (
                <span />
              )}
            </div>
            <div className="row2">
              <label className="field">
                <span>วันเวลา</span>
                <input className="input" type="datetime-local" value={evTs} onChange={(e) => setEvTs(e.target.value)} />
              </label>
              <label className="field">
                <span>ถึง (ถ้าเป็นช่วงเวลา)</span>
                <input className="input" type="datetime-local" value={evEnd} onChange={(e) => setEvEnd(e.target.value)} />
              </label>
            </div>
            <label className="field">
              <span>ชื่อเหตุการณ์</span>
              <input ref={titleInput} className="input" value={evTitle} onChange={(e) => setEvTitle(e.target.value)} maxLength={200} placeholder="เช่น รับพัสดุที่สาขา" />
            </label>
            <label className="field">
              <span>หมายเหตุ</span>
              <textarea className="input" rows={2} value={evNote} onChange={(e) => setEvNote(e.target.value)} maxLength={4000} />
            </label>
            {evError && (
              <p className="field-warn" role="alert">
                {evError}
              </p>
            )}
            <div className="sl-actions">
              {!evTs && (
                <button className="btn small ghost" type="button" onClick={() => setEvTs(toLocalInput(from))}>
                  ใช้เวลาเริ่มของช่วงที่แสดง
                </button>
              )}
              <span className="spacer" />
              {editing && (
                <button className="btn small" type="button" onClick={resetEvent}>
                  ยกเลิกการแก้ไข
                </button>
              )}
              <button className="btn small primary" type="submit">
                {editing ? 'บันทึกการแก้ไข' : 'เพิ่มเหตุการณ์'}
              </button>
            </div>
          </form>
          {timeline.events.length > 0 && (
            <ul className="sl-list" aria-label="เหตุการณ์ที่กรอก">
              {sortedEvents(timeline.events).map((e) => (
                <li key={e.id} aria-current={editing === e.id ? 'true' : undefined}>
                  <span className="sl-item">
                    <strong>{e.title}</strong>
                    <span className="muted small">
                      {fmtDateTime(e.ts, year).slice(0, -3)}
                      {e.endTs ? ` – ${fmtDateTime(e.endTs, year).slice(0, -3)}` : ''} · {laneText(e.lane)}
                    </span>
                  </span>
                  <span className="btn-group">
                    <button className="btn small" type="button" onClick={() => setRange(startOfDay(e.ts), startOfDay(e.ts) + DAY)} aria-label={`ไปที่วันของ ${e.title}`}>
                      ดู
                    </button>
                    <button className="btn small" type="button" onClick={() => editEvent(e)} aria-label={`แก้ไข ${e.title}`}>
                      แก้ไข
                    </button>
                    <button className="btn small" type="button" onClick={() => removeEvent(e)} aria-label={`ลบ ${e.title}`}>
                      ลบ
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}

          <h4 className="sl-h">ไฮไลต์ช่วงเวลา</h4>
          <form className="sl-form" onSubmit={addHighlight} aria-label="เพิ่มไฮไลต์">
            <div className="row2">
              <label className="field">
                <span>ตั้งแต่</span>
                <input className="input" type="datetime-local" value={hlFrom} onChange={(e) => setHlFrom(e.target.value)} />
              </label>
              <label className="field">
                <span>ถึง</span>
                <input className="input" type="datetime-local" value={hlTo} onChange={(e) => setHlTo(e.target.value)} />
              </label>
            </div>
            <label className="field">
              <span>ชื่อไฮไลต์</span>
              <input className="input" value={hlTitle} onChange={(e) => setHlTitle(e.target.value)} maxLength={200} placeholder="เช่น ช่วงก่อนรับพัสดุ" />
            </label>
            {hlError && (
              <p className="field-warn" role="alert">
                {hlError}
              </p>
            )}
            <div className="sl-actions">
              <button className="btn small ghost" type="button" onClick={fillFromZoom} title="ใช้ช่วงเวลาที่ซูมดูอยู่บนผัง">
                ใช้ช่วงที่ซูมอยู่
              </button>
              <span className="spacer" />
              <button className="btn small primary" type="submit">
                เพิ่มไฮไลต์
              </button>
            </div>
          </form>
          {timeline.highlights.length > 0 && (
            <ul className="sl-list" aria-label="ไฮไลต์ที่กรอก">
              {timeline.highlights.map((h) => (
                <li key={h.id}>
                  <span className="sl-item">
                    <strong>{h.title ?? 'ช่วงที่ไฮไลต์'}</strong>
                    <span className="muted small">
                      {fmtDateTime(h.from, year).slice(0, -3)} – {fmtDateTime(h.to, year).slice(0, -3)} ({fmtSpan(h.to - h.from)})
                    </span>
                  </span>
                  <span className="btn-group">
                    <button className="btn small" type="button" onClick={() => setRange(startOfDay(h.from), Math.max(startOfDay(h.to - 1) + DAY, startOfDay(h.from) + DAY))} aria-label={`ไปที่ ${h.title ?? 'ไฮไลต์'}`}>
                      ดู
                    </button>
                    <button className="btn small" type="button" onClick={() => updateTimeline((t) => ({ ...t, highlights: t.highlights.filter((x) => x.id !== h.id) }))} aria-label={`ลบ ${h.title ?? 'ไฮไลต์'}`}>
                      ลบ
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div style={{ marginTop: 10 }}>
            <Caveat>เหตุการณ์ ไฮไลต์ และแถวที่เลือก อยู่ในหน้านี้เท่านั้น ไม่ได้เก็บในเบราว์เซอร์ — ใช้เมนู "สำรอง/กู้ไฟล์" เพื่อเก็บไว้ทำงานต่อ</Caveat>
          </div>
        </Section>
      </div>

      <Section
        title="ลำดับเหตุการณ์ในช่วงที่แสดง"
        sub="การโทรและ SMS ระหว่างแถว เหตุการณ์ที่กรอก และช่วงไม่มีบันทึก เรียงตามเวลา"
        actions={
          <label className="check">
            <input type="checkbox" checked={withMarks} onChange={(e) => setWithMarks(e.target.checked)} />
            <span>รวมการติดต่อกับเลขนอกผัง</span>
          </label>
        }
      >
        <DataTable
          label="ลำดับเหตุการณ์ในผังไทม์ไลน์"
          rows={rows}
          columns={cols}
          initialSort={{ key: 'ts', dir: 'asc' }}
          pageSize={50}
          empty="ไม่มีรายการในช่วงนี้"
          csvName={`swimlane-${dayKey(from)}`}
          search={(r) => `${r.kind} ${r.lane} ${r.other} ${r.detail}`}
          searchPlaceholder="ค้นหาในลำดับเหตุการณ์"
        />
      </Section>
    </>
  );
}

/** True while the window is at most `px` wide. */
function useNarrow(px: number): boolean {
  const query = `(max-width: ${px}px)`;
  const [narrow, setNarrow] = useState(() => typeof matchMedia !== 'undefined' && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia === 'undefined') return;
    const mq = matchMedia(query);
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return narrow;
}
