/**
 * Automation engine (workflow builder backend).
 *
 *  Event / date / schedule trigger ──► startRun() inserts a workflow_run (dedupe key) and enqueues
 *  "automation.run" ──► executeRun() walks the compiled program from run.current_step:
 *    - actions are idempotent per (run, instruction): a step already logged "ok" is never re-done
 *    - waits store the next instruction index and enqueue a delayed job (survives restarts)
 *    - failures retry with backoff (job queue); after the last attempt the run is marked failed and
 *      Owners get an alert
 *  Loop protection: runs started by work that an automation caused carry depth+1 (max 5), and each
 *  workflow is limited to N runs per contact per day. Versions are immutable: running items finish on
 *  the version they started with.
 */
import { DateTime } from "luxon";
import { sql } from "kysely";
import type { z } from "zod";
import { CONTACT_FIELDS } from "../contacts/repository";
import {
  WORKFLOW_TEMPLATES,
  workflowInputSchema,
  type Recipient,
  type RunItem,
  type RunStepItem,
  type Step,
  type TriggerType,
  type WorkflowDefinition,
  type WorkflowItem,
} from "../../../../shared/modules/automations";
import type { FilterGroup } from "../../../../shared/modules/contacts";
import { fromMinor, toMinor } from "../../../../shared/common";
import { renderTemplate } from "../../../../shared/template";
import { clinicId, currentUserId, getContext, runWithContext } from "../../core/context";
import type { Database } from "../../core/db";
import { compileFilter } from "../../core/db/filters";
import { nowIso, uuidv7 } from "../../core/db/ids";
import { TenantRepository, clampLimit, decodeCursor, encodeCursor, parseJson } from "../../core/db/repo";
import type { DomainEvents, EventBus, EventMeta, EventType } from "../../core/events";
import { assertCan } from "../../core/http/auth";
import { HttpError, notFound } from "../../core/http/errors";
import type { Cache } from "../../core/infra/cache";
import { nextCronRun } from "../../core/jobs/cron";
import type { JobQueue } from "../../core/jobs/queue";
import type { JobRegistry } from "../../core/jobs/worker";
import { logger } from "../../core/logger";
import type { UsersRepository } from "../auth/repository";
import type { ClinicService } from "../clinics/service";
import type { ContactsService } from "../contacts/service";
import type { DealsService } from "../deals/service";
import type { MessagingService, NotificationService } from "../notifications/module";
import type { LookupService } from "../settings/lookups";
import type { TaskService } from "../tasks/module";
import { compileProgram, evaluateConditions, resolveDelay, roundRobinPick, type RunRecord } from "./logic";

export const MAX_DEPTH = 5;
const RUN_JOB = "automation.run";

// ---------- repository ----------

export class AutomationRepository extends TenantRepository {
  list() {
    return this.scoped("workflows").selectAll().orderBy("name").execute();
  }
  byId(id: string) {
    return this.scoped("workflows").selectAll().where("id", "=", id).executeTakeFirst();
  }
  byTemplate(key: string) {
    return this.scoped("workflows", { withDeleted: true }).select("id").where("template_key", "=", key).executeTakeFirst();
  }
  enabledByTrigger(trigger: string) {
    return this.scoped("workflows").select(["id", "current_version_id", "name"]).where("enabled", "=", 1).where("trigger_type", "=", trigger).execute();
  }
  enabledByTriggerPrefix(prefix: string) {
    return this.scoped("workflows").select(["id", "current_version_id", "trigger_type"]).where("enabled", "=", 1).where("trigger_type", "like", `${prefix}%`).execute();
  }
  insert(values: Record<string, unknown>) {
    return this.insertScoped("workflows", values);
  }
  update(id: string, version: number | undefined, values: Record<string, unknown>) {
    return this.updateVersioned("workflows", id, version, values);
  }
  remove(id: string) {
    return this.softDelete("workflows", [id]);
  }
  async addVersion(workflowId: string, definition: WorkflowDefinition) {
    const last = await this.db.selectFrom("workflow_versions").select((eb) => eb.fn.max("number").as("n")).where("workflow_id", "=", workflowId).executeTakeFirst();
    const id = uuidv7();
    const number = Number(last?.n ?? 0) + 1;
    await this.db
      .insertInto("workflow_versions")
      .values({ id, clinic_id: this.clinicId, workflow_id: workflowId, number, definition: JSON.stringify(definition), created_by: currentUserId() ?? null, created_at: nowIso() })
      .execute();
    return { id, number };
  }
  version(id: string) {
    return this.db.selectFrom("workflow_versions").selectAll().where("id", "=", id).where("clinic_id", "=", this.clinicId).executeTakeFirst();
  }
  versions(workflowId: string) {
    return this.db.selectFrom("workflow_versions").select(["id", "number", "created_at", "created_by"]).where("workflow_id", "=", workflowId).orderBy("number", "desc").execute();
  }

  async insertRun(values: { workflow_id: string; version_id: string; trigger: string; contact_id: string | null; deal_id: string | null; depth: number; dry_run: number; dedupe_key: string | null }) {
    const id = uuidv7();
    const res = await this.db
      .insertInto("workflow_runs")
      .values({ id, clinic_id: this.clinicId, status: "running", current_step: "0", context: "{}", error: null, started_at: nowIso(), finished_at: null, ...values })
      .onConflict((oc) => oc.column("dedupe_key").doNothing())
      .executeTakeFirst();
    return Number(res.numInsertedOrUpdatedRows ?? 1) > 0 ? id : null;
  }
  run(id: string) {
    return this.db.selectFrom("workflow_runs").selectAll().where("id", "=", id).where("clinic_id", "=", this.clinicId).executeTakeFirst();
  }
  async updateRun(id: string, values: Record<string, unknown>) {
    await this.db.updateTable("workflow_runs").set(values).where("id", "=", id).where("clinic_id", "=", this.clinicId).execute();
  }
  async runsToday(workflowId: string, contactId: string) {
    const r = await this.db
      .selectFrom("workflow_runs")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("clinic_id", "=", this.clinicId)
      .where("workflow_id", "=", workflowId)
      .where("contact_id", "=", contactId)
      .where("dry_run", "=", 0)
      .where("started_at", ">=", new Date(Date.now() - 86_400_000).toISOString())
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }
  async stepDone(runId: string, stepKey: string) {
    const r = await this.db.selectFrom("workflow_run_steps").select("id").where("run_id", "=", runId).where("step_id", "=", stepKey).where("status", "=", "ok").executeTakeFirst();
    return !!r;
  }
  async logStep(runId: string, stepKey: string, type: string, status: string, output: unknown, error?: string) {
    await this.db
      .insertInto("workflow_run_steps")
      .values({ id: uuidv7(), clinic_id: this.clinicId, run_id: runId, step_id: stepKey, type, status, output: output === undefined ? null : JSON.stringify(output), error: error ?? null, created_at: nowIso() })
      .execute();
  }
  steps(runId: string) {
    return this.db.selectFrom("workflow_run_steps").selectAll().where("run_id", "=", runId).where("clinic_id", "=", this.clinicId).orderBy("created_at").orderBy("id").execute();
  }
  async listRuns(f: { workflowId?: string; status?: string; cursor?: string; limit?: number }) {
    const limit = clampLimit(f.limit);
    let q = this.db
      .selectFrom("workflow_runs as r")
      .leftJoin("contacts", "contacts.id", "r.contact_id")
      .innerJoin("workflow_versions as v", "v.id", "r.version_id")
      .selectAll("r")
      .select(["contacts.name as contact_name", "v.number as version_number"])
      .where("r.clinic_id", "=", this.clinicId);
    if (f.workflowId) q = q.where("r.workflow_id", "=", f.workflowId);
    if (f.status) q = q.where("r.status", "=", f.status);
    const cur = decodeCursor(f.cursor);
    if (cur) q = q.where("r.id", "<", String(cur[0]));
    const rows = await q.orderBy("r.id", "desc").limit(limit + 1).execute();
    const more = rows.length > limit;
    const items: RunItem[] = (more ? rows.slice(0, limit) : rows).map((r) => ({
      id: r.id,
      workflowId: r.workflow_id,
      status: r.status as RunItem["status"],
      contactId: r.contact_id,
      contactName: r.contact_name,
      dealId: r.deal_id,
      dryRun: !!r.dry_run,
      error: r.error,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      versionNumber: r.version_number,
    }));
    return { items, nextCursor: more ? encodeCursor([items[items.length - 1].id]) : null };
  }
  async stats() {
    const rows = await this.db
      .selectFrom("workflow_runs")
      .select(["workflow_id", (eb) => eb.fn.countAll<number>().as("runs"), sql<number>`sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)`.as("failed"), (eb) => eb.fn.max("started_at").as("last")])
      .where("clinic_id", "=", this.clinicId)
      .where("dry_run", "=", 0)
      .groupBy("workflow_id")
      .execute();
    return new Map(rows.map((r) => [r.workflow_id, { runs: Number(r.runs), failed: Number(r.failed ?? 0), lastRunAt: (r.last as string | null) ?? null }]));
  }
  /** Atomic counter (round-robin). */
  async nextCounter(key: string): Promise<number> {
    const row = await this.db
      .insertInto("counters")
      .values({ clinic_id: this.clinicId, key, value: 1 })
      .onConflict((oc) => oc.columns(["clinic_id", "key"]).doUpdateSet({ value: sql`counters.value + 1` }))
      .returning("value")
      .executeTakeFirstOrThrow();
    return Number(row.value);
  }
  /** Contacts matching workflow conditions (contact.* rules only) — for scheduled / date triggers. */
  contactQuery(conditions?: FilterGroup) {
    let q = this.scoped("contacts").select(["contacts.id"]);
    const contactRules = conditions ? stripPrefix(conditions) : null;
    if (contactRules) {
      q = q.where((eb) =>
        compileFilter(eb, contactRules, {
          dialect: this.dialect,
          fields: CONTACT_FIELDS,
          customColumn: "contacts.custom",
          tagCondition: (tagId) => sql`EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = contacts.id AND ct.tag_id = ${tagId})`,
        }),
      );
    }
    return q;
  }
}

/** Keep only contact.* rules (renamed to plain contact fields); other rules are re-checked per run. */
function stripPrefix(group: FilterGroup): FilterGroup | null {
  const rules = group.rules
    .map((r) => {
      if ("rules" in r) return stripPrefix(r);
      if (!r.field.startsWith("contact.")) return null;
      const field = r.field === "contact.tag" ? "tag" : r.field.slice(8);
      return { ...r, field };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);
  if (!rules.length) return null;
  // An OR group with a non-contact rule removed would become narrower; only push down AND groups.
  if (group.op === "or" && rules.length !== group.rules.length) return null;
  return { op: group.op, rules };
}

// ---------- service ----------

export interface EngineDeps {
  database: Database;
  repo: AutomationRepository;
  bus: EventBus;
  queue: JobQueue;
  jobs: JobRegistry;
  cache: Cache;
  contacts: ContactsService;
  deals: DealsService;
  tasks: TaskService;
  lookups: LookupService;
  notifications: NotificationService;
  messaging: MessagingService;
  users: UsersRepository;
  clinics: ClinicService;
}

export class AutomationService {
  constructor(private d: EngineDeps) {}

  private get repo() {
    return this.d.repo;
  }

  // ---------- CRUD ----------

  async seed() {
    for (const t of WORKFLOW_TEMPLATES) {
      if (await this.repo.byTemplate(t.key)) continue;
      const id = await this.repo.insert({ name: t.name, description: t.description, enabled: 0, trigger_type: t.definition.trigger.type, template_key: t.key });
      const v = await this.repo.addVersion(id, t.definition);
      await this.repo.update(id, undefined, { current_version_id: v.id });
    }
  }

  async list(): Promise<WorkflowItem[]> {
    assertCan("automations.view");
    const [rows, stats] = await Promise.all([this.repo.list(), this.repo.stats()]);
    const out: WorkflowItem[] = [];
    for (const w of rows) {
      const v = w.current_version_id ? await this.repo.version(w.current_version_id) : undefined;
      out.push({
        id: w.id,
        name: w.name,
        description: w.description,
        enabled: !!w.enabled,
        triggerType: w.trigger_type as TriggerType,
        templateKey: w.template_key,
        versionNumber: v?.number ?? 0,
        definition: parseJson<WorkflowDefinition>(v?.definition, { trigger: { type: "contact.created", config: {} }, steps: [], maxRunsPerContactPerDay: 3 }),
        updatedAt: w.updated_at,
        version: w.version,
        stats: stats.get(w.id) ?? { runs: 0, failed: 0, lastRunAt: null },
      });
    }
    return out;
  }

  async get(id: string) {
    const all = await this.list();
    const w = all.find((x) => x.id === id);
    if (!w) throw notFound("Workflow");
    return { ...w, versions: await this.repo.versions(id) };
  }

  private async invalidate() {
    await this.d.cache.delPrefix(`wf:${clinicId()}:`);
  }

  async save(id: string | null, input: z.output<typeof workflowInputSchema>) {
    assertCan("automations.manage");
    let wfId = id;
    if (!wfId) {
      wfId = await this.repo.insert({ name: input.name, description: input.description, enabled: input.enabled ? 1 : 0, trigger_type: input.definition.trigger.type, template_key: null });
    } else if (!(await this.repo.byId(wfId))) throw notFound("Workflow");
    // Every save is a new immutable version; running items keep their version.
    const v = await this.repo.addVersion(wfId, input.definition);
    await this.repo.update(wfId, id ? input.version : undefined, {
      name: input.name,
      description: input.description,
      enabled: input.enabled ? 1 : 0,
      trigger_type: input.definition.trigger.type,
      current_version_id: v.id,
    });
    await this.invalidate();
    await this.d.bus.emit("record.changed", { entity: "workflow", entityId: wfId, action: id ? "update" : "create", after: { name: input.name, version: v.number, enabled: input.enabled } });
    return wfId;
  }

  async setEnabled(id: string, enabled: boolean) {
    assertCan("automations.manage");
    await this.repo.update(id, undefined, { enabled: enabled ? 1 : 0 });
    await this.invalidate();
    await this.d.bus.emit("record.changed", { entity: "workflow", entityId: id, action: enabled ? "enable" : "disable" });
  }

  async remove(id: string) {
    assertCan("automations.manage");
    await this.repo.remove(id);
    await this.invalidate();
    await this.d.bus.emit("record.changed", { entity: "workflow", entityId: id, action: "delete" });
  }

  listRuns(f: { workflowId?: string; status?: string; cursor?: string; limit?: number }) {
    assertCan("automations.view");
    return this.repo.listRuns(f);
  }

  async runDetail(runId: string) {
    assertCan("automations.view");
    const run = await this.repo.run(runId);
    if (!run) throw notFound("Run");
    const steps: RunStepItem[] = (await this.repo.steps(runId)).map((s) => ({
      stepId: s.step_id,
      type: s.type,
      status: s.status as RunStepItem["status"],
      output: parseJson(s.output, null),
      error: s.error,
      createdAt: s.created_at,
    }));
    return { id: run.id, status: run.status, error: run.error, startedAt: run.started_at, finishedAt: run.finished_at, trigger: parseJson(run.trigger, {}), steps };
  }

  async cancelRun(runId: string) {
    assertCan("automations.manage");
    await this.repo.updateRun(runId, { status: "cancelled", finished_at: nowIso() });
  }

  // ---------- starting runs ----------

  private async enabled(trigger: string) {
    return this.d.cache.wrap(`wf:${clinicId()}:${trigger}`, 30_000, () => this.repo.enabledByTrigger(trigger));
  }

  private async definition(versionId: string): Promise<WorkflowDefinition | null> {
    const v = await this.repo.version(versionId);
    return v ? parseJson<WorkflowDefinition | null>(v.definition, null) : null;
  }

  /** Called (inside a clinic context) by event subscribers and date/schedule triggers. */
  async startRuns(
    trigger: TriggerType,
    data: { contactId: string | null; dealId: string | null; payload: Record<string, unknown>; dedupeBase: string; depth: number },
    matches?: (def: WorkflowDefinition) => boolean,
  ) {
    if (data.depth >= MAX_DEPTH) {
      logger.warn({ trigger, depth: data.depth }, "automation loop protection: not starting runs");
      return 0;
    }
    let started = 0;
    for (const wf of await this.enabled(trigger)) {
      if (!wf.current_version_id) continue;
      const def = await this.definition(wf.current_version_id);
      if (!def || (matches && !matches(def))) continue;
      if (data.contactId && (await this.repo.runsToday(wf.id, data.contactId)) >= (def.maxRunsPerContactPerDay ?? 3)) continue;
      const runId = await this.repo.insertRun({
        workflow_id: wf.id,
        version_id: wf.current_version_id,
        trigger: JSON.stringify({ type: trigger, ...data.payload }),
        contact_id: data.contactId,
        deal_id: data.dealId,
        depth: data.depth,
        dry_run: 0,
        dedupe_key: `${wf.id}:${data.dedupeBase}`,
      });
      if (!runId) continue; // duplicate trigger
      await this.d.queue.enqueue(RUN_JOB, { runId }, { clinicId: clinicId(), idempotencyKey: `${runId}:start`, maxAttempts: 4 });
      started++;
    }
    return started;
  }

  // ---------- executing runs ----------

  private async record(run: { contact_id: string | null; deal_id: string | null; trigger: string }): Promise<RunRecord> {
    const trigger = parseJson<Record<string, unknown>>(run.trigger, {});
    let contact: Record<string, unknown> | null = null;
    let deal: Record<string, unknown> | null = null;
    if (run.contact_id) {
      const c = await this.d.contacts.rawById(run.contact_id);
      if (c) {
        const tags = await this.d.database.db.selectFrom("contact_tags").select("tag_id").where("contact_id", "=", c.id).execute();
        contact = {
          id: c.id,
          name: c.name,
          phone: c.phone,
          email: c.email,
          city: c.city,
          gender: c.gender,
          lifecycle: c.lifecycle,
          sourceId: c.source_id,
          ownerId: c.owner_id,
          consent: !!c.consent,
          lastContactedAt: c.last_contacted_at,
          lastVisitAt: c.last_visit_at,
          tagIds: tags.map((t) => t.tag_id),
          custom: parseJson(c.custom, {}),
        };
      }
    }
    if (run.deal_id) {
      try {
        const dl = await runWithContext({ ...(getContext() ?? { requestId: "wf" }), system: true }, () => this.d.deals.get(run.deal_id!));
        deal = { id: dl.id, title: dl.title, pipelineId: dl.pipelineId, stageId: dl.stageId, value: fromMinor(dl.value), valueMinor: dl.value, status: dl.status, ownerId: dl.ownerId };
      } catch {
        deal = null;
      }
    }
    return { contact, deal, trigger };
  }

  /** Job handler: continue a run from its current instruction. */
  async executeRun(runId: string, job: { attempts: number; maxAttempts: number }) {
    const run = await this.repo.run(runId);
    if (!run || !["running", "waiting"].includes(run.status)) return { skipped: true };
    const def = await this.definition(run.version_id);
    if (!def) return this.finish(runId, "failed", "Workflow version missing");

    return runWithContext({ requestId: `run:${runId}`, clinicId: run.clinic_id, system: true, automationDepth: run.depth + 1 }, async () => {
      const prog = compileProgram(def.steps);
      let pc = Number(run.current_step ?? 0);
      await this.repo.updateRun(runId, { status: "running" });

      if (pc === 0 && !(await this.repo.stepDone(runId, "conditions"))) {
        const rec = await this.record(run);
        if (!evaluateConditions(def.conditions, rec)) {
          await this.repo.logStep(runId, "conditions", "conditions", "skipped", { met: false });
          return this.finish(runId, "completed");
        }
        await this.repo.logStep(runId, "conditions", "conditions", "ok", { met: true });
      }

      let guard = 0;
      while (pc < prog.length) {
        if (++guard > 500) return this.finish(runId, "failed", "Too many steps executed (possible loop)");
        const ins = prog[pc];
        if (ins.kind === "jump") {
          pc = ins.to;
          continue;
        }
        const stepKey = `${pc}:${ins.step.id}`;
        if (ins.kind === "stop") {
          await this.repo.logStep(runId, stepKey, "stop", "ok", null);
          return this.finish(runId, "completed");
        }
        if (ins.kind === "branch") {
          const rec = await this.record(run);
          const ok = evaluateConditions(ins.step.conditions, rec);
          if (!(await this.repo.stepDone(runId, stepKey))) await this.repo.logStep(runId, stepKey, "branch", "ok", { result: ok ? "then" : "else" });
          pc = ok ? pc + 1 : ins.elseAt;
          await this.repo.updateRun(runId, { current_step: String(pc) });
          continue;
        }
        if (ins.kind === "wait") {
          if (await this.repo.stepDone(runId, stepKey)) {
            pc++;
            continue;
          }
          const trigger = parseJson<Record<string, unknown>>(run.trigger, {});
          const until = resolveDelay(ins.step.delay ?? { amount: 0, unit: "minutes", relativeTo: "now" }, Date.now(), (trigger.start as string) ?? null);
          await this.repo.logStep(runId, stepKey, "wait", "ok", { until: new Date(until).toISOString() });
          pc++;
          await this.repo.updateRun(runId, { current_step: String(pc) });
          if (until > Date.now() + 1000) {
            await this.repo.updateRun(runId, { status: "waiting" });
            await this.d.queue.enqueue(RUN_JOB, { runId }, { clinicId: run.clinic_id, runAt: new Date(until), idempotencyKey: `${runId}:resume:${pc}`, maxAttempts: 4 });
            return { waiting: true, until: new Date(until).toISOString() };
          }
          continue;
        }
        // action
        if (!(await this.repo.stepDone(runId, stepKey))) {
          try {
            const output = await this.runAction(ins.step, run, false);
            await this.repo.logStep(runId, stepKey, ins.step.action ?? "action", "ok", output);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (job.attempts >= job.maxAttempts || err instanceof HttpError) {
              // Permanent: alert and stop (HttpErrors are validation problems that retrying won't fix).
              await this.repo.logStep(runId, stepKey, ins.step.action ?? "action", "failed", null, message);
              await this.finish(runId, "failed", message);
              await this.alertFailure(run.workflow_id, message);
              return { failed: true };
            }
            throw err; // retried by the queue with backoff
          }
        }
        pc++;
        await this.repo.updateRun(runId, { current_step: String(pc) });
      }
      return this.finish(runId, "completed");
    });
  }

  private async finish(runId: string, status: "completed" | "failed", error?: string) {
    await this.repo.updateRun(runId, { status, error: error ?? null, finished_at: nowIso() });
    return { status };
  }

  private async alertFailure(workflowId: string, message: string) {
    const wf = await this.repo.byId(workflowId);
    await this.d.notifications.notifyRoles(["owner"], {
      type: "automation",
      title: `Automation failed: ${wf?.name ?? "workflow"}`,
      body: message.slice(0, 300),
      link: `/admin/automations/${workflowId}`,
    });
  }

  // ---------- actions ----------

  private async recipients(to: Recipient | undefined, rec: RunRecord): Promise<string[]> {
    const ownerFallback = async () => (await this.d.users.activeWithRoleKeys(["owner"])).map((u) => u.id);
    if (!to || to.kind === "owner") {
      const owner = (rec.deal?.ownerId as string | null) ?? (rec.contact?.ownerId as string | null);
      return owner ? [owner] : ownerFallback();
    }
    if (to.kind === "user") return [to.userId];
    if (to.kind === "role") return (await this.d.users.activeWithRoleKeys([to.roleKey])).map((u) => u.id);
    const users = await this.d.users.activeWithRoleKeys([to.roleKey]);
    const pick = roundRobinPick(users, await this.repo.nextCounter(`rr:${to.roleKey}`));
    return pick ? [pick.id] : ownerFallback();
  }

  private async vars(run: { contact_id: string | null; trigger: string }, rec: RunRecord) {
    const trigger = parseJson<Record<string, unknown>>(run.trigger, {});
    return this.d.messaging.variables(run.contact_id, {
      appointment: trigger.start ? { start: trigger.start, service: trigger.serviceName ?? "" } : undefined,
      deal: rec.deal ? { title: rec.deal.title, value: rec.deal.valueMinor } : undefined,
    });
  }

  /** Executes one action. With dryRun, only describes what would happen. */
  async runAction(step: Step, run: { id?: string; contact_id: string | null; deal_id: string | null; trigger: string }, dryRun: boolean): Promise<unknown> {
    const cfg = step.config ?? {};
    const rec = await this.record(run);
    const vars = await this.vars(run, rec);
    const text = (s?: string) => renderTemplate(s ?? "", vars);
    const contactId = run.contact_id;
    const trigger = parseJson<Record<string, unknown>>(run.trigger, {});
    const need = (cond: unknown, msg: string) => {
      if (!cond) throw new HttpError(400, msg);
    };

    switch (step.action) {
      case "create_task": {
        const assignees = await this.recipients(cfg.to, rec);
        const due = cfg.due ? new Date(resolveDelay(cfg.due, Date.now(), (trigger.start as string) ?? null)).toISOString() : null;
        const title = text(cfg.title) || "Follow up";
        if (dryRun) return { wouldCreateTask: title, assignees, due };
        const ids = [];
        for (const a of assignees.slice(0, 1)) {
          ids.push(await this.d.tasks.create({ title, description: text(cfg.body) || null, assigneeId: a, dueAt: due, priority: cfg.priority ?? "normal", reminderAt: null, recurrence: null, contactId, dealId: run.deal_id }, { system: true }));
        }
        if (!assignees.length) ids.push(await this.d.tasks.create({ title, description: null, assigneeId: null, dueAt: due, priority: cfg.priority ?? "normal", reminderAt: null, recurrence: null, contactId, dealId: run.deal_id }, { system: true }));
        return { taskIds: ids };
      }
      case "assign_owner": {
        need(contactId, "This workflow has no contact to assign");
        const [owner] = await this.recipients(cfg.to ?? { kind: "owner" }, rec);
        if (dryRun) return { wouldAssign: owner ?? null };
        if (owner) {
          await this.d.contacts.touch(contactId!, { owner_id: owner } as never);
          if (run.deal_id && rec.deal && !rec.deal.ownerId) await this.d.database.db.updateTable("deals").set({ owner_id: owner }).where("id", "=", run.deal_id).where("clinic_id", "=", clinicId()).execute();
          // Unassigned inquiries from this contact follow the owner.
          await this.d.database.db.updateTable("inquiries").set({ assigned_to: owner }).where("clinic_id", "=", clinicId()).where("contact_id", "=", contactId!).where("assigned_to", "is", null).execute();
        }
        return { ownerId: owner ?? null };
      }
      case "move_stage": {
        need(cfg.stageId, "Choose a stage");
        let dealId = run.deal_id;
        if (!dealId && contactId && cfg.pipelineId) dealId = (await this.d.deals.openDealsForContact(contactId, cfg.pipelineId))[0]?.id ?? null;
        need(dealId, "No open deal to move");
        if (dryRun) return { wouldMove: dealId, toStageId: cfg.stageId };
        await this.d.deals.move(dealId!, { stageId: cfg.stageId! }, cfg.pipelineId, { system: true });
        return { moved: dealId };
      }
      case "create_deal": {
        need(contactId, "This workflow has no contact for the deal");
        const pipelines = await this.d.deals.listPipelines();
        const pipeline = pipelines.find((p) => p.id === cfg.pipelineId) ?? pipelines.find((p) => p.key === (trigger.type === "date.recall_due" ? "recall" : "leads"));
        const stage = pipeline?.stages.find((s) => s.id === cfg.stageId) ?? pipeline?.stages.find((s) => s.outcome === "open");
        need(pipeline && stage, "Pipeline / stage not found");
        const title = text(cfg.title) || `${rec.contact?.name ?? "Deal"}`;
        if (dryRun) return { wouldCreateDeal: title, pipeline: pipeline!.name, stage: stage!.name };
        const id = await this.d.deals.create(
          { title, contactId: contactId!, pipelineId: pipeline!.id, stageId: stage!.id, value: cfg.dealValue ?? 0, expectedClose: null, ownerId: (rec.contact?.ownerId as string) ?? null, sourceId: null, lostReasonId: null, lostNote: null, items: [], custom: {} },
          { system: true },
        );
        return { dealId: id };
      }
      case "add_tag":
      case "remove_tag": {
        need(contactId && cfg.tagId, "Choose a tag");
        if (dryRun) return { [step.action === "add_tag" ? "wouldAddTag" : "wouldRemoveTag"]: cfg.tagId };
        await this.d.contacts.setTagSystem(contactId!, cfg.tagId!, step.action === "add_tag");
        return { tagId: cfg.tagId };
      }
      case "update_field": {
        need(cfg.field, "Choose a field");
        const field = cfg.field!;
        const value = cfg.value ?? null;
        if (dryRun) return { wouldSet: field, value };
        if (field.startsWith("deal.")) {
          need(run.deal_id, "No deal in this workflow");
          const map: Record<string, string> = { "deal.value": "value", "deal.ownerId": "owner_id", "deal.expectedClose": "expected_close" };
          const col = map[field];
          need(col, `Unsupported field ${field}`);
          const v = field === "deal.value" ? toMinor(Number(value)) : field === "deal.expectedClose" ? DateTime.now().plus({ days: Number(value) }).toISODate() : value;
          await this.d.database.db.updateTable("deals").set({ [col]: v, updated_at: nowIso() }).where("id", "=", run.deal_id!).where("clinic_id", "=", clinicId()).execute();
          return { set: field };
        }
        need(contactId, "No contact in this workflow");
        const cmap: Record<string, string> = { "contact.lifecycle": "lifecycle", "contact.ownerId": "owner_id", "contact.city": "city", "contact.consent": "consent", "contact.nextFollowUpAt": "next_follow_up_at" };
        if (field.startsWith("contact.custom.")) {
          const c = await this.d.contacts.rawById(contactId!);
          const custom = { ...parseJson<Record<string, unknown>>(c?.custom, {}), [field.slice(15)]: value };
          await this.d.contacts.touch(contactId!, { custom: JSON.stringify(custom) } as never);
          return { set: field };
        }
        const col = cmap[field];
        need(col, `Unsupported field ${field}`);
        const v = field === "contact.nextFollowUpAt" ? new Date(Date.now() + Number(value) * 86_400_000).toISOString() : field === "contact.consent" ? (value ? 1 : 0) : value;
        await this.d.contacts.touch(contactId!, { [col]: v } as never);
        return { set: field };
      }
      case "add_note": {
        const body = text(cfg.body);
        need(body && (contactId || run.deal_id), "A note needs text and a contact or deal");
        if (dryRun) return { wouldAddNote: body };
        const id = await this.d.database.db
          .insertInto("activities")
          .values({ id: uuidv7(), clinic_id: clinicId(), contact_id: contactId, deal_id: run.deal_id, user_id: null, type: "note", direction: null, outcome: null, duration_sec: null, body, occurred_at: nowIso(), created_at: nowIso(), updated_at: nowIso() })
          .returning("id")
          .executeTakeFirstOrThrow();
        return { activityId: id.id };
      }
      case "notify": {
        const to = await this.recipients(cfg.to, rec);
        const title = text(cfg.title) || "Automation alert";
        if (dryRun) return { wouldNotify: to, title };
        await this.d.notifications.notify(to, { type: "automation", title, body: text(cfg.body) || null, link: contactId ? `/admin/contacts/${contactId}` : null });
        return { notified: to.length };
      }
      case "send_message": {
        need(contactId, "No contact to message");
        const channel = cfg.channel ?? "whatsapp";
        if (dryRun) {
          const preview = await this.d.messaging.render(cfg.templateId ?? null, cfg.body ?? "", contactId, { appointment: trigger.start ? { start: trigger.start, service: trigger.serviceName } : undefined });
          return { wouldPrepare: channel, body: preview.body };
        }
        const msg = await this.d.messaging.send({
          contactId: contactId!,
          channel,
          body: cfg.body ?? "",
          templateId: cfg.templateId ?? null,
          workflowRunId: run.id ?? null,
          extra: { appointment: trigger.start ? { start: trigger.start, service: trigger.serviceName } : undefined },
        });
        // One-click channel: tell the contact owner there's a message ready to send.
        if (msg.status === "draft") {
          const to = await this.recipients({ kind: "owner" }, rec);
          await this.d.notifications.notify(to, { type: "automation", title: `Message ready to send to ${rec.contact?.name ?? "a contact"}`, body: msg.body.slice(0, 140), link: `/admin/contacts/${contactId}?tab=messages` });
        }
        return { messageId: msg.id, status: msg.status };
      }
      case "call_workflow": {
        need(cfg.workflowId, "Choose a workflow");
        const target = await this.repo.byId(cfg.workflowId!);
        need(target?.current_version_id, "Workflow not found");
        if (dryRun) return { wouldRun: target!.name };
        const depth = (getContext()?.automationDepth ?? 1);
        if (depth >= MAX_DEPTH) throw new HttpError(400, "Workflow nesting too deep");
        const runId = await this.repo.insertRun({
          workflow_id: target!.id,
          version_id: target!.current_version_id!,
          trigger: run.trigger,
          contact_id: contactId,
          deal_id: run.deal_id,
          depth,
          dry_run: 0,
          dedupe_key: `${target!.id}:call:${run.id ?? uuidv7()}`,
        });
        if (runId) await this.d.queue.enqueue(RUN_JOB, { runId }, { clinicId: clinicId(), idempotencyKey: `${runId}:start` });
        return { runId };
      }
      default:
        throw new HttpError(400, `Unknown action "${step.action}"`);
    }
  }

  /** Test a workflow on a contact without side effects; returns what each step would do. */
  async dryRun(workflowId: string, contactId: string, definitionOverride?: WorkflowDefinition) {
    assertCan("automations.manage");
    const wf = await this.repo.byId(workflowId);
    const def = definitionOverride ?? (wf?.current_version_id ? await this.definition(wf.current_version_id) : null);
    if (!def) throw notFound("Workflow");
    const deals = await this.d.database.db.selectFrom("deals").select("id").where("clinic_id", "=", clinicId()).where("contact_id", "=", contactId).where("status", "=", "open").where("deleted_at", "is", null).orderBy("created_at", "desc").limit(1).execute();
    const run = { contact_id: contactId, deal_id: deals[0]?.id ?? null, trigger: JSON.stringify({ type: def.trigger.type, dryRun: true, start: DateTime.now().plus({ days: 2 }).toISO(), serviceName: "Checkup" }) };
    const rec = await this.record(run);
    const steps: { stepId: string; type: string; status: string; output?: unknown; error?: string }[] = [];
    if (!evaluateConditions(def.conditions, rec)) return { conditionsMet: false, steps };
    const prog = compileProgram(def.steps);
    let pc = 0;
    let guard = 0;
    while (pc < prog.length && guard++ < 200) {
      const ins = prog[pc];
      if (ins.kind === "jump") {
        pc = ins.to;
        continue;
      }
      if (ins.kind === "stop") {
        steps.push({ stepId: ins.step.id, type: "stop", status: "dry" });
        break;
      }
      if (ins.kind === "branch") {
        const ok = evaluateConditions(ins.step.conditions, rec);
        steps.push({ stepId: ins.step.id, type: "branch", status: "dry", output: { result: ok ? "then" : "else" } });
        pc = ok ? pc + 1 : ins.elseAt;
        continue;
      }
      if (ins.kind === "wait") {
        steps.push({ stepId: ins.step.id, type: "wait", status: "dry", output: { wouldWait: ins.step.delay } });
        pc++;
        continue;
      }
      try {
        steps.push({ stepId: ins.step.id, type: ins.step.action ?? "action", status: "dry", output: await this.runAction(ins.step, run, true) });
      } catch (err) {
        steps.push({ stepId: ins.step.id, type: ins.step.action ?? "action", status: "failed", error: (err as Error).message });
      }
      pc++;
    }
    return { conditionsMet: true, steps };
  }

  // ---------- date & schedule triggers ----------

  /** Daily (per clinic): date-based triggers. `hourly` handles "no contact for N hours". */
  async runDateTriggers(kind: "daily" | "hourly") {
    const tz = (await this.d.clinics.getRow(clinicId())).timezone;
    const today = DateTime.now().setZone(tz);
    const day = today.toISODate()!;
    const db = this.d.database.db;
    const cid = clinicId();
    let started = 0;

    const fire = async (trigger: TriggerType, rows: { contactId: string; dealId?: string | null }[], dedupe: string) => {
      for (const r of rows) {
        started += await this.startRuns(trigger, { contactId: r.contactId, dealId: r.dealId ?? null, payload: { date: day }, dedupeBase: `${dedupe}:${r.contactId}:${r.dealId ?? ""}`, depth: 0 });
      }
    };

    for (const wf of await this.repo.enabledByTriggerPrefix("date.")) {
      if (!wf.current_version_id) continue;
      const def = await this.definition(wf.current_version_id);
      if (!def) continue;
      const cfg = def.trigger.config;
      const base = this.repo.contactQuery(def.conditions);
      if (kind === "hourly" && wf.trigger_type === "date.no_contact") {
        const hours = cfg.hours ?? 24;
        const to = new Date(Date.now() - hours * 3_600_000).toISOString();
        const from = new Date(Date.now() - (hours + 1) * 3_600_000).toISOString();
        const rows = await db
          .selectFrom("deals")
          .innerJoin("pipelines", "pipelines.id", "deals.pipeline_id")
          .innerJoin("contacts", "contacts.id", "deals.contact_id")
          .select(["deals.id as deal_id", "contacts.id as contact_id"])
          .where("deals.clinic_id", "=", cid)
          .where("pipelines.key", "=", "leads")
          .where("deals.status", "=", "open")
          .where("deals.deleted_at", "is", null)
          .where("deals.created_at", ">=", from)
          .where("deals.created_at", "<", to)
          .where((eb) => eb.or([eb("contacts.last_contacted_at", "is", null), eb("contacts.last_contacted_at", "<", eb.ref("deals.created_at"))]))
          .limit(5000)
          .execute();
        await fire("date.no_contact", rows.map((r) => ({ contactId: r.contact_id, dealId: r.deal_id })), `nc:${day}`);
        continue;
      }
      if (kind !== "daily") continue;
      const dayRange = (d: DateTime) => [d.startOf("day").toUTC().toISO()!, d.endOf("day").toUTC().toISO()!] as const;
      let rows: { contactId: string; dealId?: string | null }[] = [];
      if (wf.trigger_type === "date.after_last_visit") {
        const [a, b] = dayRange(today.minus({ days: cfg.days ?? 2 }));
        rows = (await base.where("contacts.last_visit_at", ">=", a).where("contacts.last_visit_at", "<=", b).limit(5000).execute()).map((r) => ({ contactId: r.id }));
      } else if (wf.trigger_type === "date.recall_due") {
        const [a, b] = dayRange(today.minus({ months: cfg.months ?? 6 }));
        rows = (await base.where("contacts.last_visit_at", ">=", a).where("contacts.last_visit_at", "<=", b).limit(5000).execute()).map((r) => ({ contactId: r.id }));
      } else if (wf.trigger_type === "date.birthday") {
        const md = today.toFormat("MM-dd");
        rows = (await base.where(sql`substr(contacts.dob, 6, 5)`, "=", md).limit(5000).execute()).map((r) => ({ contactId: r.id }));
      } else if (wf.trigger_type === "date.after_lost") {
        const [a, b] = dayRange(today.minus({ days: cfg.days ?? 30 }));
        rows = (
          await db
            .selectFrom("deals")
            .select(["id", "contact_id"])
            .where("clinic_id", "=", cid)
            .where("status", "=", "lost")
            .where("deleted_at", "is", null)
            .where("closed_at", ">=", a)
            .where("closed_at", "<=", b)
            .limit(5000)
            .execute()
        ).map((r) => ({ contactId: r.contact_id, dealId: r.id }));
      }
      // Each trigger type only fires for its own workflows (startRuns filters by workflow id below).
      for (const r of rows) {
        const runId = await this.startSingle(wf.id, wf.current_version_id, def, wf.trigger_type as TriggerType, r.contactId, r.dealId ?? null, `${wf.trigger_type}:${day}:${r.contactId}`);
        if (runId) started++;
      }
    }
    return started;
  }

  private async startSingle(workflowId: string, versionId: string, def: WorkflowDefinition, trigger: TriggerType, contactId: string, dealId: string | null, dedupe: string) {
    if ((await this.repo.runsToday(workflowId, contactId)) >= (def.maxRunsPerContactPerDay ?? 3)) return null;
    const runId = await this.repo.insertRun({
      workflow_id: workflowId,
      version_id: versionId,
      trigger: JSON.stringify({ type: trigger }),
      contact_id: contactId,
      deal_id: dealId,
      depth: 0,
      dry_run: 0,
      dedupe_key: `${workflowId}:${dedupe}`,
    });
    if (runId) await this.d.queue.enqueue(RUN_JOB, { runId }, { clinicId: clinicId(), idempotencyKey: `${runId}:start`, maxAttempts: 4 });
    return runId;
  }

  /** Every minute (per clinic): scheduled workflows whose cron time has come run for their segment. */
  async runSchedules() {
    const db = this.d.database.db;
    const tz = (await this.d.clinics.getRow(clinicId())).timezone;
    let started = 0;
    for (const wf of await this.repo.enabledByTriggerPrefix("schedule")) {
      if (!wf.current_version_id) continue;
      const def = await this.definition(wf.current_version_id);
      const cron = def?.trigger.config.cron;
      if (!def || !cron) continue;
      const name = `wf:${wf.id}`;
      const now = new Date();
      const row = await db.selectFrom("schedules").selectAll().where("name", "=", name).executeTakeFirst();
      if (!row || row.cron !== cron) {
        const next = nextCronRun(cron, now, tz).toISOString();
        await db.insertInto("schedules").values({ name, cron, next_run_at: next, last_run_at: null, locked_by: null, locked_until: null }).onConflict((oc) => oc.column("name").doUpdateSet({ cron, next_run_at: next })).execute();
        continue;
      }
      if (row.next_run_at > now.toISOString()) continue;
      // Lease so only one instance fires.
      const res = await db
        .updateTable("schedules")
        .set({ next_run_at: nextCronRun(cron, now, tz).toISOString(), last_run_at: now.toISOString() })
        .where("name", "=", name)
        .where("next_run_at", "=", row.next_run_at)
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 0) continue;
      const fireKey = row.next_run_at;
      let after = "";
      for (let page = 0; page < 10; page++) {
        const contacts = await this.repo.contactQuery(def.conditions).where("contacts.id", ">", after).orderBy("contacts.id").limit(500).execute();
        if (!contacts.length) break;
        for (const c of contacts) if (await this.startSingle(wf.id, wf.current_version_id, def, "schedule", c.id, null, `sched:${fireKey}:${c.id}`)) started++;
        after = contacts[contacts.length - 1].id;
      }
    }
    return started;
  }

  // ---------- event subscriptions ----------

  register() {
    const { bus, jobs } = this.d;
    jobs.register(RUN_JOB, (payload, ctx) => {
      const { runId } = payload as { runId: string };
      return runWithContext({ requestId: `run:${runId}`, clinicId: ctx.job.clinicId ?? undefined, system: true }, () =>
        this.executeRun(runId, { attempts: ctx.job.attempts, maxAttempts: ctx.job.maxAttempts }),
      );
    });
    jobs.register("automation.dates", () => this.runDateTriggers("daily"));
    jobs.register("automation.hourly", () => this.runDateTriggers("hourly"));
    jobs.register("automation.schedules", () => this.runSchedules());

    const on = <K extends EventType>(type: K, map: (e: DomainEvents[K]) => { trigger: TriggerType; contactId: string | null; dealId: string | null; payload: Record<string, unknown>; matches?: (def: WorkflowDefinition) => boolean } | null) =>
      bus.onDurable(type, "automations", (e, meta: EventMeta) =>
        runWithContext({ requestId: `trigger:${meta.eventId}`, clinicId: meta.clinicId, system: true }, async () => {
          const m = map(e);
          if (!m) return;
          await this.startRuns(m.trigger, { contactId: m.contactId, dealId: m.dealId, payload: m.payload, dedupeBase: meta.eventId, depth: meta.depth ?? 0 }, m.matches);
        }),
      );

    const pipelineMatch = (pipelineId: string) => (def: WorkflowDefinition) => !def.trigger.config.pipelineId || def.trigger.config.pipelineId === pipelineId;

    on("contact.created", (e) => ({ trigger: "contact.created", contactId: e.contactId, dealId: null, payload: {} }));
    on("contact.updated", (e) => ({
      trigger: "contact.updated",
      contactId: e.contactId,
      dealId: null,
      payload: { changed: e.changed },
      matches: (def) => !def.trigger.config.field || e.changed.includes(def.trigger.config.field),
    }));
    on("contact.tag_added", (e) => ({ trigger: "contact.tag_added", contactId: e.contactId, dealId: null, payload: { tagId: e.tagId }, matches: (def) => !def.trigger.config.tagId || def.trigger.config.tagId === e.tagId }));
    on("inquiry.submitted", (e) => ({ trigger: "inquiry.submitted", contactId: e.contactId, dealId: e.dealId, payload: { inquiryId: e.inquiryId } }));
    on("deal.created", (e) => ({ trigger: "deal.created", contactId: e.contactId, dealId: e.dealId, payload: { pipelineId: e.pipelineId }, matches: pipelineMatch(e.pipelineId) }));
    on("deal.stage_changed", (e) => ({
      trigger: "deal.stage_changed",
      contactId: e.contactId,
      dealId: e.dealId,
      payload: { fromStageId: e.fromStageId, toStageId: e.toStageId, pipelineId: e.pipelineId },
      matches: (def) => pipelineMatch(e.pipelineId)(def) && (!def.trigger.config.stageId || def.trigger.config.stageId === e.toStageId),
    }));
    on("deal.won", (e) => ({ trigger: "deal.won", contactId: e.contactId, dealId: e.dealId, payload: { value: e.value } }));
    on("deal.lost", (e) => ({ trigger: "deal.lost", contactId: e.contactId, dealId: e.dealId, payload: { lostReasonId: e.lostReasonId } }));
    on("deal.rotting", (e) => ({ trigger: "deal.rotting", contactId: e.contactId, dealId: e.dealId, payload: { days: e.days, stageId: e.stageId } }));
    on("task.overdue", (e) => ({ trigger: "task.overdue", contactId: e.contactId, dealId: null, payload: { taskId: e.taskId } }));
    on("appointment.synced", (e) => ({
      trigger: `appointment.${e.kind}` as TriggerType,
      contactId: e.contactId,
      dealId: e.dealId,
      payload: { serviceKey: e.serviceKey, serviceName: e.serviceName, start: e.start, googleEventId: e.googleEventId },
    }));
  }
}
