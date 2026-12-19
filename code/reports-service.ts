import { DateTime } from "luxon";
import type { z } from "zod";
import {
  CUSTOM_ENTITIES,
  DEFAULT_DASHBOARD,
  REPORTS,
  type CustomReportDefinition,
  type DashboardData,
  type ReportKey,
  type ReportParams,
  type ReportResult,
  type SavedReport,
  type savedReportSchema,
} from "../../../../shared/modules/reports";
import { clinicId, currentUserId, getContext } from "../../core/context";
import { uuidv7 } from "../../core/db/ids";
import { parseJson } from "../../core/db/repo";
import { assertCan, can } from "../../core/http/auth";
import { HttpError, notFound } from "../../core/http/errors";
import type { EventBus } from "../../core/events";
import type { Cache } from "../../core/infra/cache";
import type { BookingService } from "../booking/service";
import type { ClinicService } from "../clinics/service";
import type { DealsService } from "../deals/service";
import type { InquiryService } from "../inquiries/module";
import type { NotificationService } from "../notifications/module";
import type { TaskService } from "../tasks/module";
import type { Range, ReportsRepository } from "./repository";

const LIVE_MAX_DAYS = 92;
const REPORT_CACHE_MS = 20_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export class ReportsService {
  constructor(
    private repo: ReportsRepository,
    private clinics: ClinicService,
    private deals: DealsService,
    private tasks: TaskService,
    private inquiries: InquiryService,
    private booking: BookingService,
    private notifications: NotificationService,
    private bus: EventBus,
    private cache?: Cache,
  ) {}

  /** Report results are cached briefly: many staff opening the same report/dashboard share one computation. */
  private cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (!this.cache) return fn();
    return this.cache.wrap(`rep:${clinicId()}:${key}`, REPORT_CACHE_MS, fn);
  }

  private async tz() {
    return (await this.clinics.getRow(clinicId())).timezone;
  }

  private range(from: string, to: string, tz: string): Range {
    return {
      from: DateTime.fromISO(from, { zone: tz }).startOf("day").toUTC().toISO()!,
      to: DateTime.fromISO(to, { zone: tz }).endOf("day").toUTC().toISO()!,
    };
  }

  /** Same-length period right before [from, to]. */
  private previous(from: string, to: string) {
    const f = DateTime.fromISO(from);
    const t = DateTime.fromISO(to);
    const days = Math.round(t.diff(f, "days").days) + 1;
    return { from: f.minus({ days }).toISODate()!, to: f.minus({ days: 1 }).toISODate()! };
  }

  private async defaultPipelineId(id?: string) {
    if (id) return id;
    const p = (await this.deals.listPipelines()).find((x) => x.key === "leads");
    if (!p) throw new HttpError(400, "No pipeline");
    return p.id;
  }

  async run(key: ReportKey, p: ReportParams): Promise<ReportResult> {
    assertCan("reports.view");
    return this.cached(`run:${key}:${JSON.stringify(p)}`, () => this.compute(key, p));
  }

  private async compute(key: ReportKey, p: ReportParams): Promise<ReportResult> {
    if (p.from > p.to) throw new HttpError(400, "The start date must be before the end date");
    const tz = await this.tz();
    const r = this.range(p.from, p.to, tz);
    const prevDates = this.previous(p.from, p.to);
    const prev = p.compare ? this.range(prevDates.from, prevDates.to, tz) : null;
    const base = { key, title: REPORTS[key].label, generatedAt: new Date().toISOString(), source: "live" as "live" | "aggregates" };
    const days = DateTime.fromISO(p.to).diff(DateTime.fromISO(p.from), "days").days + 1;

    switch (key) {
      case "leads_by_source": {
        const rows = await this.repo.leadsBySource(r, p);
        const total = rows.reduce((s, x) => s + Number(x.leads), 0);
        const conv = rows.reduce((s, x) => s + Number(x.converted ?? 0), 0);
        let prevTotal: number | null = null;
        if (prev) prevTotal = days > LIVE_MAX_DAYS ? await this.repo.aggregateTotal("leads.created", prevDates.from, prevDates.to) : await this.repo.countContacts(prev);
        return {
          ...base,
          summary: [
            { label: "New leads", value: total, previous: prevTotal },
            { label: "Converted to patients", value: conv },
            { label: "Conversion rate", value: total ? conv / total : 0, format: "percent" },
          ],
          chart: { type: "bar", labels: rows.map((x) => x.label), series: [{ name: "Leads", data: rows.map((x) => Number(x.leads)) }, { name: "Converted", data: rows.map((x) => Number(x.converted ?? 0)) }] },
          table: {
            columns: [
              { key: "source", label: "Source", format: "text" },
              { key: "leads", label: "Leads", format: "number" },
              { key: "converted", label: "Converted", format: "number" },
              { key: "rate", label: "Conversion", format: "percent" },
            ],
            rows: rows.map((x) => ({ source: x.label, leads: Number(x.leads), converted: Number(x.converted ?? 0), rate: Number(x.leads) ? Number(x.converted ?? 0) / Number(x.leads) : 0 })),
          },
        };
      }
      case "pipeline_funnel": {
        const pipelineId = await this.defaultPipelineId(p.pipelineId);
        const rows = await this.repo.funnel(pipelineId, r);
        const first = Number(rows[0]?.deals ?? 0);
        return {
          ...base,
          summary: [
            { label: "Entered the pipeline", value: first },
            { label: "Reached a won stage", value: rows.filter((x) => x.outcome === "won").reduce((s, x) => s + Number(x.deals), 0) },
          ],
          chart: { type: "funnel", labels: rows.map((x) => x.name), series: [{ name: "Deals", data: rows.map((x) => Number(x.deals)) }] },
          table: {
            columns: [
              { key: "stage", label: "Stage", format: "text" },
              { key: "deals", label: "Deals reaching stage", format: "number" },
              { key: "rate", label: "% of first stage", format: "percent" },
            ],
            rows: rows.map((x) => ({ stage: x.name, deals: Number(x.deals), rate: first ? Number(x.deals) / first : 0 })),
          },
        };
      }
      case "time_in_stage": {
        const pipelineId = await this.defaultPipelineId(p.pipelineId);
        const [rows, ttc] = await Promise.all([this.repo.timeInStage(pipelineId, r), this.repo.timeToConvert(r, pipelineId)]);
        return {
          ...base,
          summary: [
            { label: "Average time to win", value: Number(ttc.avg_ms ?? 0), format: "duration" },
            { label: "Deals won", value: Number(ttc.n) },
          ],
          chart: { type: "bar", labels: rows.map((x) => x.name), series: [{ name: "Avg days in stage", data: rows.map((x) => Math.round((Number(x.avg_ms) / 86_400_000) * 10) / 10) }] },
          table: {
            columns: [
              { key: "stage", label: "Stage", format: "text" },
              { key: "avg", label: "Average time", format: "duration" },
              { key: "n", label: "Deals measured", format: "number" },
            ],
            rows: rows.map((x) => ({ stage: x.name, avg: Number(x.avg_ms), n: Number(x.n) })),
          },
        };
      }
      case "won_lost": {
        const [rows, reasons] = await Promise.all([this.repo.wonLost(r, p), this.repo.lostReasons(r, p)]);
        const get = (s: string) => rows.find((x) => x.status === s);
        const won = Number(get("won")?.n ?? 0);
        const lost = Number(get("lost")?.n ?? 0);
        let prevWon: number | null = null;
        if (prev) prevWon = Number((await this.repo.wonLost(prev, p)).find((x) => x.status === "won")?.n ?? 0);
        return {
          ...base,
          summary: [
            { label: "Won", value: won, previous: prevWon },
            { label: "Lost", value: lost },
            { label: "Win rate", value: won + lost ? won / (won + lost) : 0, format: "percent" },
            { label: "Value won", value: Number(get("won")?.value ?? 0), format: "money" },
          ],
          chart: { type: "pie", labels: reasons.map((x) => x.label), series: [{ name: "Lost deals", data: reasons.map((x) => Number(x.n)) }] },
          table: {
            columns: [
              { key: "reason", label: "Lost reason", format: "text" },
              { key: "n", label: "Deals", format: "number" },
              { key: "share", label: "Share", format: "percent" },
            ],
            rows: reasons.map((x) => ({ reason: x.label, n: Number(x.n), share: lost ? Number(x.n) / lost : 0 })),
          },
        };
      }
      case "revenue": {
        const rows =
          p.revenueBy === "service" ? await this.repo.revenueByService(r) : p.revenueBy === "owner" ? await this.repo.revenueByOwner(r, p) : await this.repo.revenueByMonth(r, tz, p);
        const total = rows.reduce((s, x) => s + Number(x.value ?? 0), 0);
        let prevTotal: number | null = null;
        if (prev) prevTotal = (await this.repo.revenueByMonth(prev, tz, p)).reduce((s, x) => s + Number(x.value ?? 0), 0);
        return {
          ...base,
          summary: [
            { label: "Revenue won", value: total, format: "money", previous: prevTotal },
            { label: "Deals", value: rows.reduce((s, x) => s + Number(x.n), 0) },
          ],
          chart: { type: p.revenueBy === "month" ? "line" : "bar", labels: rows.map((x) => String(x.label)), series: [{ name: "Revenue", data: rows.map((x) => Number(x.value ?? 0)), format: "money" }] },
          table: {
            columns: [
              { key: "label", label: p.revenueBy === "service" ? "Service" : p.revenueBy === "owner" ? "Owner" : "Month", format: "text" },
              { key: "value", label: "Revenue", format: "money" },
              { key: "n", label: p.revenueBy === "service" ? "Line items" : "Deals", format: "number" },
            ],
            rows: rows.map((x) => ({ label: String(x.label), value: Number(x.value ?? 0), n: Number(x.n) })),
          },
        };
      }
      case "forecast": {
        const rows = await this.repo.forecast(tz, p);
        return {
          ...base,
          summary: [
            { label: "Open pipeline", value: rows.reduce((s, x) => s + Number(x.value ?? 0), 0), format: "money" },
            { label: "Weighted forecast", value: rows.reduce((s, x) => s + Number(x.weighted ?? 0), 0), format: "money" },
          ],
          chart: { type: "bar", labels: rows.map((x) => x.label), series: [{ name: "Weighted", data: rows.map((x) => Math.round(Number(x.weighted ?? 0))), format: "money" }, { name: "Total", data: rows.map((x) => Number(x.value ?? 0)), format: "money" }] },
          table: {
            columns: [
              { key: "month", label: "Expected close", format: "text" },
              { key: "n", label: "Deals", format: "number" },
              { key: "value", label: "Total value", format: "money" },
              { key: "weighted", label: "Weighted", format: "money" },
            ],
            rows: rows.map((x) => ({ month: x.label, n: Number(x.n), value: Number(x.value ?? 0), weighted: Math.round(Number(x.weighted ?? 0)) })),
          },
        };
      }
      case "appointments": {
        const [byService, byWeekday, byHour, totals] = await Promise.all([
          this.repo.appointmentsBy(r, tz, "service"),
          this.repo.appointmentsBy(r, tz, "weekday"),
          this.repo.appointmentsBy(r, tz, "hour"),
          this.repo.appointmentTotals(r),
        ]);
        const services = await this.clinics.listServices(clinicId());
        const svcName = (k: string) => services.find((s) => s.key === k)?.name ?? k;
        const booked = totals.booked ?? 0;
        const pivot = (rows: { label: string; type: string; n: number }[], labelFn: (l: string) => string, order?: string[]) => {
          const labels = order ?? [...new Set(rows.map((x) => x.label))].sort();
          return {
            labels: labels.map(labelFn),
            series: ["booked", "cancelled", "no_show"].map((t) => ({ name: t === "no_show" ? "No-shows" : t[0].toUpperCase() + t.slice(1), data: labels.map((l) => Number(rows.find((x) => x.label === l && x.type === t)?.n ?? 0)) })),
          };
        };
        const wd = pivot(byWeekday as never, (l) => WEEKDAYS[Number(l)] ?? l, ["1", "2", "3", "4", "5", "6", "0"]);
        const svc = pivot(byService as never, svcName);
        return {
          ...base,
          summary: [
            { label: "Booked", value: booked },
            { label: "Cancelled", value: totals.cancelled ?? 0 },
            { label: "Completed", value: totals.completed ?? 0 },
            { label: "No-show rate", value: (totals.completed ?? 0) + (totals.no_show ?? 0) ? (totals.no_show ?? 0) / ((totals.completed ?? 0) + (totals.no_show ?? 0)) : 0, format: "percent" },
          ],
          chart: { type: "bar", labels: wd.labels, series: wd.series },
          table: {
            columns: [
              { key: "label", label: "Service", format: "text" },
              { key: "booked", label: "Booked", format: "number" },
              { key: "cancelled", label: "Cancelled", format: "number" },
              { key: "no_show", label: "No-shows", format: "number" },
            ],
            rows: svc.labels.map((l, i) => ({ label: l, booked: svc.series[0].data[i], cancelled: svc.series[1].data[i], no_show: svc.series[2].data[i] })),
          },
          ...{ extra: { byHour } },
        } as ReportResult;
      }
      case "staff_activity": {
        const [rows, resp] = await Promise.all([this.repo.activityByUser(r), this.repo.responseTime(r)]);
        const users = [...new Set(rows.map((x) => x.label))];
        const types = [...new Set(rows.map((x) => x.type))];
        return {
          ...base,
          summary: [
            { label: "Activities logged", value: rows.reduce((s, x) => s + Number(x.n), 0) },
            { label: "Avg response to inquiries", value: resp.avgMs ?? 0, format: "duration" },
            { label: "Inquiries without a response", value: resp.unanswered },
          ],
          chart: { type: "bar", labels: users, series: types.map((t) => ({ name: t, data: users.map((u) => Number(rows.find((x) => x.label === u && x.type === t)?.n ?? 0)) })) },
          table: {
            columns: [{ key: "user", label: "User", format: "text" }, ...types.map((t) => ({ key: t, label: t, format: "number" as const })), { key: "total", label: "Total", format: "number" }],
            rows: users.map((u) => {
              const row: Record<string, string | number> = { user: u };
              let total = 0;
              for (const t of types) {
                const n = Number(rows.find((x) => x.label === u && x.type === t)?.n ?? 0);
                row[t] = n;
                total += n;
              }
              row.total = total;
              return row;
            }),
          },
        };
      }
      case "recall": {
        const rows = await this.repo.recall(r);
        const n = (s: string) => Number(rows.find((x) => x.status === s)?.n ?? 0);
        const total = n("open") + n("won") + n("lost");
        return {
          ...base,
          summary: [
            { label: "Recalls created", value: total },
            { label: "Booked / done", value: n("won") },
            { label: "No response", value: n("lost") },
            { label: "Success rate", value: total ? n("won") / total : 0, format: "percent" },
          ],
          chart: { type: "pie", labels: ["Open", "Done", "No response"], series: [{ name: "Recalls", data: [n("open"), n("won"), n("lost")] }] },
          table: { columns: [{ key: "status", label: "Status", format: "text" }, { key: "n", label: "Deals", format: "number" }], rows: [{ status: "Open", n: n("open") }, { status: "Done", n: n("won") }, { status: "No response", n: n("lost") }] },
        };
      }
      case "retention": {
        const x = await this.repo.retention(r);
        return {
          ...base,
          summary: [
            { label: "Patients with a completed visit", value: x.patients },
            { label: "Returning patients (2+ visits)", value: x.returning },
            { label: "Retention rate", value: x.patients ? x.returning / x.patients : 0, format: "percent" },
            { label: "Patients seen in period", value: x.visitedInRange },
          ],
          chart: { type: "pie", labels: ["Returning", "One visit"], series: [{ name: "Patients", data: [x.returning, x.patients - x.returning] }] },
          table: { columns: [{ key: "k", label: "Metric", format: "text" }, { key: "v", label: "Value", format: "number" }], rows: [{ k: "Patients (all time)", v: x.patients }, { k: "Returning", v: x.returning }, { k: "Seen in period", v: x.visitedInRange }] },
        };
      }
      case "automation_performance": {
        const rows = await this.repo.automationPerformance(r);
        return {
          ...base,
          summary: [
            { label: "Runs", value: rows.reduce((s, x) => s + Number(x.runs), 0) },
            { label: "Failed", value: rows.reduce((s, x) => s + Number(x.failed ?? 0), 0) },
          ],
          chart: { type: "bar", labels: rows.map((x) => x.label), series: [{ name: "Completed", data: rows.map((x) => Number(x.completed ?? 0)) }, { name: "Failed", data: rows.map((x) => Number(x.failed ?? 0)) }] },
          table: {
            columns: [
              { key: "label", label: "Workflow", format: "text" },
              { key: "runs", label: "Runs", format: "number" },
              { key: "completed", label: "Completed", format: "number" },
              { key: "failed", label: "Failed", format: "number" },
              { key: "active", label: "In progress", format: "number" },
            ],
            rows: rows.map((x) => ({ label: x.label, runs: Number(x.runs), completed: Number(x.completed ?? 0), failed: Number(x.failed ?? 0), active: Number(x.active ?? 0) })),
          },
        };
      }
      default:
        throw notFound("Report");
    }
  }

  // ---------- custom reports ----------

  async runCustom(def: CustomReportDefinition): Promise<ReportResult> {
    assertCan("reports.view");
    return this.cached(`custom:${JSON.stringify(def)}`, () => this.computeCustom(def));
  }

  private async computeCustom(def: CustomReportDefinition): Promise<ReportResult> {
    const tz = await this.tz();
    const entity = CUSTOM_ENTITIES[def.entity];
    const today = DateTime.now().setZone(tz).toISODate()!;
    const from = def.from ?? (def.lastDays ? DateTime.now().setZone(tz).minus({ days: def.lastDays - 1 }).toISODate()! : null);
    const to = def.to ?? today;
    const range = from ? this.range(from, to, tz) : null;
    let rows;
    try {
      rows = await this.repo.custom(def, range, tz);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    const metricLabel = (entity.metrics as Record<string, string>)[def.metric] ?? "Count";
    const money = def.metric === "sum_value" || def.metric === "avg_value";
    const groupLabels = def.groupBy.map((g) => (entity.groupBy as Record<string, string>)[g] ?? g);
    let chart: ReportResult["chart"];
    if (def.groupBy.length === 2) {
      const xs = [...new Set(rows.map((r) => r.d0))];
      const ss = [...new Set(rows.map((r) => r.d1 ?? "—"))];
      chart = { type: def.chart, labels: xs, series: ss.map((s) => ({ name: s, data: xs.map((x) => rows.find((r) => r.d0 === x && (r.d1 ?? "—") === s)?.value ?? 0), format: money ? "money" : "number" })) };
    } else {
      chart = { type: def.chart, labels: rows.map((r) => r.d0), series: [{ name: metricLabel, data: rows.map((r) => r.value), format: money ? "money" : "number" }] };
    }
    return {
      key: "custom",
      title: `${entity.label} by ${groupLabels.join(" & ")}`,
      generatedAt: new Date().toISOString(),
      source: "live",
      summary: [{ label: `Total (${metricLabel.toLowerCase()})`, value: def.metric === "avg_value" ? (rows.length ? rows.reduce((s, r) => s + r.value, 0) / rows.length : 0) : rows.reduce((s, r) => s + r.value, 0), format: money ? "money" : "number" }],
      chart,
      table: {
        columns: [
          { key: "d0", label: groupLabels[0], format: "text" },
          ...(def.groupBy.length === 2 ? [{ key: "d1", label: groupLabels[1], format: "text" as const }] : []),
          { key: "value", label: metricLabel, format: money ? "money" : "number" },
        ],
        rows: rows.map((r) => ({ d0: r.d0, ...(r.d1 !== undefined ? { d1: r.d1 } : {}), value: Math.round(r.value * 100) / 100 })),
      },
    };
  }

  async listSaved(): Promise<SavedReport[]> {
    assertCan("reports.view");
    const userId = currentUserId();
    const roleKey = getContext()?.roleKey;
    return (await this.repo.listReports())
      .map((r) => ({
        id: r.id,
        name: r.name,
        definition: parseJson<CustomReportDefinition>(r.definition, { entity: "contacts", groupBy: ["source"], metric: "count", chart: "bar" }),
        sharedRoles: parseJson<string[]>(r.shared_roles, []),
        pinned: !!r.pinned,
        mine: r.user_id === userId,
        updatedAt: r.updated_at,
      }))
      // Private unless shared: visible to its creator, report managers, and the roles it's shared with.
      .filter((r) => r.mine || can("reports.manage") || (!!roleKey && r.sharedRoles.includes(roleKey)));
  }

  async saveReport(id: string | null, input: z.infer<typeof savedReportSchema>) {
    assertCan("reports.create");
    const values = { name: input.name, definition: JSON.stringify(input.definition), shared_roles: JSON.stringify(input.sharedRoles), pinned: input.pinned ? 1 : 0 };
    if (id) {
      const r = await this.repo.reportById(id);
      if (!r) throw notFound("Report");
      if (r.user_id !== currentUserId()) assertCan("reports.manage");
      await this.repo.updateReport(id, values);
      return id;
    }
    return this.repo.insertReport({ ...values, user_id: currentUserId() ?? null });
  }

  async deleteReport(id: string) {
    const r = await this.repo.reportById(id);
    if (!r) throw notFound("Report");
    if (r.user_id !== currentUserId()) assertCan("reports.manage");
    await this.repo.removeReport(id);
  }

  // ---------- dashboard ----------

  async dashboard(period: { from?: string; to?: string }): Promise<DashboardData> {
    assertCan("dashboard.view");
    // Per user (layout + permissions differ); short TTL so live updates still show quickly.
    return this.cached(`dash:${currentUserId()}:${period.from ?? ""}:${period.to ?? ""}`, () => this.computeDashboard(period));
  }

  private async computeDashboard(period: { from?: string; to?: string }): Promise<DashboardData> {
    const tz = await this.tz();
    const userId = currentUserId()!;
    const now = DateTime.now().setZone(tz);
    const to = period.to ?? now.toISODate()!;
    const from = period.from ?? now.minus({ days: 29 }).toISODate()!;
    const r = this.range(from, to, tz);
    const saved = await this.repo.dashboard(userId);
    const layout = parseJson<string[]>(saved?.layout, DEFAULT_DASHBOARD);
    const widgets: Record<string, unknown> = {};
    const prev = this.previous(from, to);

    for (const w of layout) {
      try {
        switch (w) {
          case "new_leads":
            widgets[w] = { value: await this.repo.countContacts(r), previous: await this.repo.countContacts(this.range(prev.from, prev.to, tz)) };
            break;
          case "conversions":
          case "revenue_won": {
            const rows = await this.repo.wonLost(r, {});
            const prevRows = await this.repo.wonLost(this.range(prev.from, prev.to, tz), {});
            const pick = (rs: typeof rows) => rs.find((x) => x.status === "won");
            widgets[w] = w === "conversions" ? { value: Number(pick(rows)?.n ?? 0), previous: Number(pick(prevRows)?.n ?? 0) } : { value: Number(pick(rows)?.value ?? 0), previous: Number(pick(prevRows)?.value ?? 0), format: "money" };
            break;
          }
          case "weighted_pipeline":
            widgets[w] = { ...(await this.repo.weightedPipeline()), format: "money" };
            break;
          case "tasks_due":
            widgets[w] = can("tasks.view") ? await this.tasks.counts(true) : null;
            break;
          case "unread_inquiries":
            widgets[w] = can("inquiries.view") ? { value: await this.inquiries.unreadCount() } : null;
            break;
          case "todays_appointments":
            if (!can("appointments.view")) {
              widgets[w] = null;
              break;
            }
            try {
              const list = await this.booking.listAppointments(now.startOf("day").toISO()!, now.endOf("day").toISO()!);
              widgets[w] = { value: list.length, items: list.slice(0, 8).map((a) => ({ start: a.start, patient: a.patientName, service: a.serviceName, status: a.status })) };
            } catch {
              widgets[w] = { value: null, error: "Calendar not connected" };
            }
            break;
          case "no_show_rate": {
            const t = await this.repo.appointmentTotals(this.range(now.minus({ days: 29 }).toISODate()!, now.toISODate()!, tz));
            const denom = (t.completed ?? 0) + (t.no_show ?? 0);
            widgets[w] = { value: denom ? (t.no_show ?? 0) / denom : 0, format: "percent", basis: denom };
            break;
          }
          case "top_sources":
            widgets[w] = (await this.repo.leadsBySource(r, {})).slice(0, 6).map((x) => ({ label: x.label, value: Number(x.leads) }));
            break;
          case "leads_trend": {
            const days = await this.repo.aggregateByDay("leads.created", from, to);
            widgets[w] = days.map((d) => ({ day: d.day, value: Number(d.v) }));
            break;
          }
          default:
            if (w.startsWith("report:")) {
              const rep = await this.repo.reportById(w.slice(7));
              if (rep) widgets[w] = { name: rep.name, result: await this.runCustom(parseJson(rep.definition, {} as CustomReportDefinition)) };
            }
        }
      } catch (err) {
        widgets[w] = { error: (err as Error).message };
      }
    }
    const pinned = (await this.listSaved()).filter((x) => x.pinned).map((x) => ({ id: x.id, name: x.name }));
    return { layout, period: { from, to }, widgets, pinnedReports: pinned };
  }

  async saveLayout(layout: string[]) {
    assertCan("dashboard.view");
    const userId = currentUserId()!;
    await this.cache?.delPrefix(`rep:${clinicId()}:dash:${userId}:`);
    const existing = await this.repo.dashboard(userId);
    await this.repo.saveDashboard(userId, layout, existing?.id ?? uuidv7());
  }

  // ---------- aggregates & snapshots ----------

  async recomputeDay(day: string) {
    return this.repo.recomputeDay(day, await this.tz());
  }

  /** Nightly: today + yesterday (late events). */
  async recomputeRecent() {
    const tz = await this.tz();
    const now = DateTime.now().setZone(tz);
    await this.repo.recomputeDay(now.toISODate()!, tz);
    await this.repo.recomputeDay(now.minus({ days: 1 }).toISODate()!, tz);
  }

  /** Rebuild every day since the first record (CLI / admin). */
  async rebuildAll() {
    const tz = await this.tz();
    const first = await this.repo.firstDataDay(tz);
    if (!first) return 0;
    let d = DateTime.fromISO(first, { zone: tz });
    const end = DateTime.now().setZone(tz);
    let n = 0;
    while (d <= end) {
      await this.repo.recomputeDay(d.toISODate()!, tz);
      d = d.plus({ days: 1 });
      n++;
    }
    return n;
  }

  /** Daily: snapshots for saved reports with a schedule; notify their owners. */
  async runScheduledSnapshots() {
    const tz = await this.tz();
    const isMonday = DateTime.now().setZone(tz).weekday === 1;
    for (const r of await this.repo.listReports()) {
      const def = parseJson<CustomReportDefinition>(r.definition, {} as CustomReportDefinition);
      if (!def.schedule || (def.schedule === "weekly" && !isMonday)) continue;
      const result = await this.runCustom(def);
      const id = uuidv7();
      await this.repo.insertSnapshot(id, `custom:${r.id}`, def, result);
      await this.notifications.notify([r.user_id], { type: "export", title: `Report snapshot ready: ${r.name}`, link: `/admin/reports?snapshot=${id}` });
    }
  }

  snapshots(key: string) {
    assertCan("reports.view");
    return this.repo.snapshots(key);
  }
  async snapshot(id: string) {
    assertCan("reports.view");
    const s = await this.repo.snapshot(id);
    if (!s) throw notFound("Snapshot");
    return { id: s.id, reportKey: s.report_key, createdAt: s.created_at, params: parseJson(s.params, {}), data: parseJson(s.data, {}) };
  }

  /** Subscribe to events: recompute today's aggregates (debounced via idempotent job keys). */
  registerAggregateTriggers(queue: { enqueue: (type: string, payload: unknown, opts: { clinicId?: string | null; idempotencyKey?: string; runAt?: Date }) => Promise<string | null> }) {
    const types = ["contact.created", "inquiry.submitted", "deal.created", "deal.stage_changed", "deal.won", "deal.lost", "appointment.synced", "activity.logged"] as const;
    for (const t of types) {
      this.bus.on(t, async (_e, meta) => {
        if (!meta.clinicId) return;
        // One recompute per clinic per 2-minute window, 30 s after the first event in the window.
        const bucket = Math.floor(Date.now() / 120_000);
        await queue.enqueue("reports.aggregate_today", {}, { clinicId: meta.clinicId, idempotencyKey: `agg:${meta.clinicId}:${bucket}`, runAt: new Date(Date.now() + 30_000) });
      });
    }
  }
}
