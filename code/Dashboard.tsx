import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { DateTime } from "luxon";
import { DASHBOARD_WIDGETS, DEFAULT_DASHBOARD, type DashboardData, type ReportResult } from "@shared/modules/reports";
import { http } from "../lib/http";
import { useAction } from "../lib/queries";
import { fmtNumber, fmtPercent, fmtTime, formatMoney } from "../lib/format";
import { Badge, EmptyState, ErrorBox, PageHeader, Skeleton, Stat, pctChange } from "../ui/basics";
import { LineChart } from "../ui/Charts";
import { t } from "../strings";
import { useTitle } from "../../useTitle";
import { BarList, DateRangePicker, ReportView, WidgetCard, fmtDay, initialRange, rangeValid, type Preset, type RangeValue } from "./reports/components";

const d = t.reports.dashboard;
const DASH_PRESETS: Preset[] = ["7d", "30d", "this_month", "last_month", "custom"];

type Size = "stat" | "half" | "full";
const STAT_WIDGETS = ["new_leads", "conversions", "revenue_won", "weighted_pipeline", "tasks_due", "unread_inquiries", "no_show_rate"];
const sizeOf = (key: string): Size => (STAT_WIDGETS.includes(key) ? "stat" : key === "todays_appointments" || key === "top_sources" ? "half" : "full");
const SPAN: Record<Size, string> = { stat: "col-span-1", half: "col-span-2", full: "col-span-2 lg:col-span-4" };

type Obj = Record<string, unknown>;
const num = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0) || 0);
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const asObj = (v: unknown): Obj => (isObj(v) ? v : {});
const prevOf = (o: Obj) => (typeof o.previous === "number" ? o.previous : null);

function widgetLabel(key: string, data: DashboardData | undefined): string {
  if (key.startsWith("report:")) {
    const id = key.slice(7);
    const pinned = data?.pinnedReports.find((p) => p.id === id);
    const w = asObj(data?.widgets[key]);
    return pinned?.name ?? (typeof w.name === "string" ? w.name : d.savedReport);
  }
  return d.widgets[key] ?? (DASHBOARD_WIDGETS as Record<string, string>)[key] ?? key;
}

function StatLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="block h-full rounded-2xl transition hover:-translate-y-0.5 hover:shadow-md [&>.card]:h-full">
      {children}
    </Link>
  );
}

/** Daily points → one value per day between from and to (missing days = 0). */
function fillDays(points: { day: string; value: number }[], from: string, to: string) {
  const map = new Map(points.map((p) => [String(p.day).slice(0, 10), num(p.value)]));
  const labels: string[] = [];
  const data: number[] = [];
  let cur = DateTime.fromISO(from);
  const end = DateTime.fromISO(to);
  let guard = 0;
  while (cur.isValid && cur <= end && guard++ < 800) {
    labels.push(cur.toFormat("d LLL"));
    data.push(map.get(cur.toISODate()!) ?? 0);
    cur = cur.plus({ days: 1 });
  }
  return { labels, data };
}

function Widget({ wkey, value, period, label }: { wkey: string; value: unknown; period: { from: string; to: string }; label: string }) {
  const o = asObj(value);
  const err = typeof o.error === "string" ? o.error : null;
  if (err !== null && o.value === undefined && o.result === undefined) {
    return (
      <WidgetCard title={label} className="h-full">
        <p className="text-sm text-rose-700">{d.widgetError}</p>
        <p className="mt-1 text-xs text-slate-500">{err}</p>
      </WidgetCard>
    );
  }
  switch (wkey) {
    case "new_leads":
    case "conversions":
      return <Stat label={label} value={fmtNumber(num(o.value))} previous={pctChange(num(o.value), prevOf(o))} />;
    case "revenue_won":
      return <Stat label={label} value={formatMoney(num(o.value))} previous={pctChange(num(o.value), prevOf(o))} />;
    case "weighted_pipeline":
      return <Stat label={label} value={formatMoney(num(o.weighted))} hint={d.pipelineHint(formatMoney(num(o.total)), num(o.count))} />;
    case "tasks_due":
      return (
        <section className="card h-full p-4">
          <p className="text-sm text-slate-500">{label}</p>
          <div className="mt-1 grid grid-cols-2 gap-2">
            <Link to="/admin/tasks?view=overdue" className="rounded-xl p-1 hover:bg-rose-50">
              <span className={`block text-2xl font-bold tabular-nums ${num(o.overdue) ? "text-rose-600" : "text-slate-900"}`}>{fmtNumber(num(o.overdue))}</span>
              <span className="text-xs text-slate-500">{d.overdue}</span>
            </Link>
            <Link to="/admin/tasks?view=today" className="rounded-xl p-1 hover:bg-teal-50">
              <span className="block text-2xl font-bold tabular-nums text-slate-900">{fmtNumber(num(o.today))}</span>
              <span className="text-xs text-slate-500">{d.dueToday}</span>
            </Link>
          </div>
        </section>
      );
    case "unread_inquiries":
      return (
        <StatLink to="/admin/inquiries">
          <Stat label={label} value={fmtNumber(num(o.value))} hint={d.viewInquiries} />
        </StatLink>
      );
    case "no_show_rate":
      return <Stat label={label} value={fmtPercent(num(o.value))} hint={d.noShowHint(num(o.basis))} />;
    case "todays_appointments": {
      const items = (Array.isArray(o.items) ? o.items : []) as { start: string; patient: string; service: string; status: string }[];
      const total = num(o.value);
      return (
        <WidgetCard
          title={label}
          className="h-full"
          action={
            <Link to="/admin/appointments" className="text-sm font-semibold text-teal-700 hover:underline">
              {d.viewAppointments}
            </Link>
          }
        >
          {err !== null ? (
            <p className="text-sm text-amber-700">{err}</p>
          ) : !items.length ? (
            <p className="text-sm text-slate-500">{d.noAppointments}</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {items.map((a, i) => (
                <li key={a.start + i} className="flex items-center gap-3 py-2 text-sm">
                  <span className="w-16 shrink-0 font-semibold tabular-nums text-slate-900">{fmtTime(a.start)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-slate-800">{a.patient}</span>
                    <span className="block truncate text-xs text-slate-500">{a.service}</span>
                  </span>
                  <Badge tone={a.status === "cancelled" ? "rose" : a.status === "completed" ? "emerald" : a.status === "no_show" ? "amber" : "sky"}>{d.appointmentStatus[a.status] ?? a.status}</Badge>
                </li>
              ))}
              {total > items.length && <li className="pt-2 text-xs text-slate-500">{d.moreAppointments(total - items.length)}</li>}
            </ul>
          )}
        </WidgetCard>
      );
    }
    case "top_sources": {
      const items = (Array.isArray(value) ? value : []) as { label: string; value: number }[];
      return (
        <WidgetCard title={label} className="h-full">
          {items.length ? <BarList items={items.map((i) => ({ label: i.label, value: num(i.value) }))} /> : <p className="text-sm text-slate-500">{d.noSources}</p>}
        </WidgetCard>
      );
    }
    case "leads_trend": {
      const pts = (Array.isArray(value) ? value : []) as { day: string; value: number }[];
      const { labels, data } = fillDays(pts, period.from, period.to);
      return (
        <WidgetCard title={label}>
          <LineChart labels={labels} series={[{ name: d.leadsSeries, data }]} title={label} />
        </WidgetCard>
      );
    }
    default:
      if (wkey.startsWith("report:") && isObj(o.result)) {
        return (
          <WidgetCard
            title={label}
            action={
              <Link to={`/admin/reports/custom/${wkey.slice(7)}`} className="text-sm font-semibold text-teal-700 hover:underline">
                {d.openReport}
              </Link>
            }
          >
            <ReportView result={o.result as unknown as ReportResult} compact />
          </WidgetCard>
        );
      }
      return null;
  }
}

function CustomizePanel({
  draft,
  setDraft,
  data,
  onSave,
  onCancel,
  saving,
}: {
  draft: string[];
  setDraft: (l: string[]) => void;
  data: DashboardData | undefined;
  onSave: () => void;
  onCancel: () => void;
  saving: boolean;
}) {
  const available = [...Object.keys(DASHBOARD_WIDGETS), ...(data?.pinnedReports ?? []).map((p) => `report:${p.id}`)].filter((k) => !draft.includes(k));
  const [pick, setPick] = useState("");
  const chosen = available.includes(pick) ? pick : (available[0] ?? "");
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= draft.length) return;
    const next = [...draft];
    [next[i], next[j]] = [next[j], next[i]];
    setDraft(next);
  };
  return (
    <section className="card no-print mb-6 p-4 sm:p-5" aria-labelledby="customize-title">
      <h2 id="customize-title" className="text-base font-semibold text-slate-900">
        {d.customizeTitle}
      </h2>
      <p className="mt-1 text-sm text-slate-500">{d.customizeHelp}</p>
      {draft.length > 0 && (
        <ol className="mt-4 divide-y divide-slate-100 rounded-xl border border-slate-200">
          {draft.map((k, i) => {
            const name = widgetLabel(k, data);
            return (
              <li key={k} className="flex items-center gap-2 px-3 py-2">
                <span className="w-6 text-xs tabular-nums text-slate-400" aria-hidden="true">
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-800">{name}</span>
                <button type="button" className="rounded-lg px-2 py-1 text-slate-500 hover:bg-slate-100 disabled:opacity-30" disabled={i === 0} onClick={() => move(i, -1)} aria-label={d.moveUp(name)}>
                  <span aria-hidden="true">↑</span>
                </button>
                <button type="button" className="rounded-lg px-2 py-1 text-slate-500 hover:bg-slate-100 disabled:opacity-30" disabled={i === draft.length - 1} onClick={() => move(i, 1)} aria-label={d.moveDown(name)}>
                  <span aria-hidden="true">↓</span>
                </button>
                <button type="button" className="rounded-lg px-2 py-1 text-rose-500 hover:bg-rose-50" onClick={() => setDraft(draft.filter((x) => x !== k))} aria-label={d.removeWidget(name)}>
                  <span aria-hidden="true">✕</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
      <div className="mt-4 flex flex-wrap items-end gap-2">
        {available.length ? (
          <>
            <label className="block min-w-[12rem] flex-1 sm:flex-none">
              <span className="mb-1.5 block text-sm font-medium text-slate-700">{d.addWidget}</span>
              <select className="input py-2" value={chosen} onChange={(e) => setPick(e.target.value)}>
                {available.map((k) => (
                  <option key={k} value={k}>
                    {widgetLabel(k, data)}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="btn-secondary py-2" onClick={() => chosen && setDraft([...draft, chosen])}>
              {d.add}
            </button>
          </>
        ) : (
          <p className="text-sm text-slate-500">{d.noMoreWidgets}</p>
        )}
      </div>
      <div className="mt-5 flex flex-wrap gap-2 border-t border-slate-100 pt-4">
        <button type="button" className="btn-primary" onClick={onSave} disabled={saving}>
          {saving ? t.common.saving : d.saveLayout}
        </button>
        <button type="button" className="btn-secondary" onClick={() => setDraft([...DEFAULT_DASHBOARD])}>
          {d.reset}
        </button>
        <button type="button" className="btn-secondary" onClick={onCancel}>
          {d.cancel}
        </button>
      </div>
    </section>
  );
}

export default function Dashboard() {
  useTitle(d.title);
  const [range, setRange] = useState<RangeValue>(() => initialRange("30d"));
  const [applied, setApplied] = useState<{ from: string; to: string }>(() => ({ from: range.from, to: range.to }));
  const [draft, setDraft] = useState<string[] | null>(null);

  const onRange = (v: RangeValue) => {
    setRange(v);
    if (rangeValid(v)) setApplied({ from: v.from, to: v.to });
  };

  const q = useQuery({
    queryKey: ["dashboard", applied],
    queryFn: () => http.get<DashboardData>("/dashboard", { from: applied.from, to: applied.to }),
    placeholderData: (prev) => prev,
  });
  const save = useAction((layout: string[]) => http.put("/dashboard/layout", { layout }), {
    invalidate: [["dashboard"]],
    success: d.layoutSaved,
    onSuccess: () => setDraft(null),
  });

  const data = q.data;
  const period = data?.period ?? applied;
  const items = useMemo(() => {
    const layout = draft ?? data?.layout ?? [];
    return (
      layout
        .map((k) => ({ key: k, value: data?.widgets[k] }))
        // null = no permission (skip); undefined = not loaded yet (only shown while customizing)
        .filter((w) => w.value !== null && (w.value !== undefined || draft !== null))
    );
  }, [data, draft]);

  return (
    <div>
      <PageHeader
        title={d.title}
        subtitle={d.subtitle(fmtDay(period.from), fmtDay(period.to))}
        actions={
          <div className="no-print flex flex-wrap items-end gap-2">
            <DateRangePicker value={range} onChange={onRange} presets={DASH_PRESETS} />
            {!draft && (
              <button type="button" className="btn-secondary py-2" onClick={() => setDraft([...(data?.layout ?? DEFAULT_DASHBOARD)])} disabled={!data}>
                {d.customize}
              </button>
            )}
          </div>
        }
      />

      {draft && <CustomizePanel draft={draft} setDraft={setDraft} data={data} onSave={() => save.mutate(draft)} onCancel={() => setDraft(null)} saving={save.isPending} />}

      {q.isError && !data ? (
        <ErrorBox error={q.error} onRetry={() => void q.refetch()} />
      ) : q.isLoading ? (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" role="status" aria-label={t.common.loading}>
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-28" />
          ))}
          <Skeleton className="col-span-2 h-64 lg:col-span-4" />
        </div>
      ) : !items.length ? (
        <EmptyState title={d.emptyTitle} body={d.emptyBody} />
      ) : (
        <div className={`grid grid-cols-2 gap-4 transition-opacity lg:grid-cols-4 ${q.isFetching && q.isPlaceholderData ? "opacity-60" : ""}`} aria-busy={q.isFetching}>
          {items.map((w) => {
            const label = widgetLabel(w.key, data);
            return (
              <div key={w.key} className={`${SPAN[sizeOf(w.key)]} [&>.card]:h-full`}>
                {w.value === undefined ? (
                  <WidgetCard title={label} className="h-full border-dashed">
                    <p className="text-sm text-slate-500">{d.pendingWidget}</p>
                  </WidgetCard>
                ) : (
                  <Widget wkey={w.key} value={w.value} period={period} label={label} />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
