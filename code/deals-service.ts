import type { z } from "zod";
import { toMinor } from "../../../../shared/common";
import {
  DEFAULT_PIPELINES,
  type BoardColumn,
  type Deal,
  type Pipeline,
  type dealInputSchema,
  type pipelineInputSchema,
} from "../../../../shared/modules/deals";
import { currentUserId } from "../../core/context";
import { nowIso } from "../../core/db/ids";
import { parseJson } from "../../core/db/repo";
import type { EventBus } from "../../core/events";
import { assertCan } from "../../core/http/auth";
import { HttpError, notFound } from "../../core/http/errors";
import type { ContactsService } from "../contacts/service";
import type { LookupService } from "../settings/lookups";
import { toStage, type DealsRepository, type PipelinesRepository } from "./repository";

type DealInput = z.output<typeof dealInputSchema>;

export class DealsService {
  constructor(
    private pipelines: PipelinesRepository,
    private deals: DealsRepository,
    private contacts: ContactsService,
    private lookups: LookupService,
    private bus: EventBus,
  ) {}

  // ---------- pipelines ----------

  async seed() {
    for (const [i, p] of DEFAULT_PIPELINES.entries()) {
      if (await this.pipelines.byKey(p.key)) continue;
      const id = await this.pipelines.insert({ key: p.key, name: p.name, sort: i, active: 1 });
      for (const [j, s] of p.stages.entries()) {
        await this.pipelines.insertStage({
          pipeline_id: id,
          name: s.name,
          color: s.color ?? "#64748b",
          sort: j,
          probability: s.probability ?? 0,
          rotting_days: s.rottingDays ?? null,
          outcome: s.outcome ?? "open",
          required_fields: JSON.stringify(s.requiredFields ?? []),
        });
      }
    }
  }

  async listPipelines(includeInactive = false): Promise<Pipeline[]> {
    const [pipes, stages] = await Promise.all([this.pipelines.list(includeInactive), this.pipelines.stages()]);
    return pipes.map((p) => ({
      id: p.id,
      key: p.key,
      name: p.name,
      active: !!p.active,
      sort: p.sort,
      version: p.version,
      stages: stages.filter((s) => s.pipeline_id === p.id).map(toStage),
    }));
  }

  async pipelineByKey(key: string) {
    return (await this.listPipelines(true)).find((p) => p.key === key) ?? null;
  }

  async savePipeline(id: string | null, input: z.output<typeof pipelineInputSchema>) {
    assertCan("pipelines.manage");
    let pipelineId = id;
    if (id) {
      const p = await this.pipelines.byId(id);
      if (!p) throw notFound("Pipeline");
      await this.pipelines.update(id, input.version, { name: input.name, active: input.active ? 1 : 0 });
    } else {
      const key = `custom-${Date.now().toString(36)}`;
      pipelineId = await this.pipelines.insert({ key, name: input.name, active: input.active ? 1 : 0, sort: 99 });
    }
    const existing = await this.pipelines.stages(pipelineId!);
    const keep = new Set(input.stages.map((s) => s.id).filter(Boolean));
    const removed = existing.filter((s) => !keep.has(s.id));
    if (removed.length) {
      const counts = await this.pipelines.dealCountByStage(removed.map((s) => s.id));
      const busy = removed.find((s) => (counts.get(s.id) ?? 0) > 0);
      if (busy) throw new HttpError(400, `Move the deals out of "${busy.name}" before deleting that stage.`);
      await this.pipelines.removeStages(removed.map((s) => s.id));
    }
    for (const [i, s] of input.stages.entries()) {
      const values = {
        name: s.name,
        color: s.color,
        sort: i,
        probability: s.probability,
        rotting_days: s.rottingDays,
        outcome: s.outcome,
        required_fields: JSON.stringify(s.requiredFields),
      };
      if (s.id && existing.some((e) => e.id === s.id)) await this.pipelines.updateStage(s.id, values);
      else await this.pipelines.insertStage({ ...values, pipeline_id: pipelineId });
    }
    await this.bus.emit("record.changed", { entity: "pipeline", entityId: pipelineId, action: id ? "update" : "create", after: input });
    return pipelineId!;
  }

  async deletePipeline(id: string) {
    assertCan("pipelines.manage");
    const stages = await this.pipelines.stages(id);
    const counts = await this.pipelines.dealCountByStage(stages.map((s) => s.id));
    if ([...counts.values()].some((n) => n > 0)) throw new HttpError(400, "This pipeline still has deals. Archive it instead (set it inactive).");
    await this.pipelines.remove(id);
    await this.bus.emit("record.changed", { entity: "pipeline", entityId: id, action: "delete" });
  }

  // ---------- board ----------

  async board(f: { pipelineId: string; ownerId?: string; mine?: boolean; q?: string; status: "open" | "all" }): Promise<BoardColumn[]> {
    assertCan("deals.view");
    const stages = (await this.pipelines.stages(f.pipelineId)).map(toStage);
    if (!stages.length) throw notFound("Pipeline");
    const filter = { pipelineId: f.pipelineId, ownerId: f.mine ? currentUserId() : f.ownerId, q: f.q, openOnly: f.status === "open" };
    const totals = await this.deals.columnTotals(filter);
    return Promise.all(
      stages
        .filter((s) => f.status !== "open" || s.outcome === "open")
        .map(async (stage) => {
          const page = await this.deals.column({ ...filter, stageId: stage.id, limit: 30 }, stage.rottingDays);
          const t = totals.get(stage.id) ?? { count: 0, total: 0 };
          return { stage, count: t.count, total: t.total, items: page.items, nextCursor: page.nextCursor };
        }),
    );
  }

  async column(f: { pipelineId: string; stageId: string; ownerId?: string; mine?: boolean; q?: string; status: "open" | "all"; cursor?: string; limit?: number }) {
    assertCan("deals.view");
    const stage = await this.pipelines.stageById(f.stageId);
    if (!stage) throw notFound("Stage");
    return this.deals.column(
      { pipelineId: f.pipelineId, stageId: f.stageId, ownerId: f.mine ? currentUserId() : f.ownerId, q: f.q, openOnly: f.status === "open", cursor: f.cursor, limit: f.limit },
      stage.rotting_days,
    );
  }

  async list(f: Parameters<DealsRepository["list"]>[0] & { mine?: boolean }) {
    assertCan("deals.view");
    return this.deals.list({ ...f, ownerId: f.mine ? currentUserId() : f.ownerId });
  }

  // ---------- deals ----------

  async get(id: string): Promise<Deal> {
    assertCan("deals.view");
    const d = await this.deals.byId(id);
    if (!d) throw notFound("Deal");
    const [items, history, stage] = await Promise.all([this.deals.items(id), this.deals.history(id), this.pipelines.stageById(d.stage_id)]);
    return {
      id: d.id,
      title: d.title,
      contactId: d.contact_id,
      contactName: d.contact_name,
      contactPhone: d.contact_phone,
      stageId: d.stage_id,
      value: Number(d.value),
      ownerId: d.owner_id,
      ownerName: d.owner_name,
      status: d.status as Deal["status"],
      expectedClose: d.expected_close,
      stageEnteredAt: d.stage_entered_at,
      rotting: d.status === "open" && !!stage?.rotting_days && Date.now() - Date.parse(d.stage_entered_at) > stage.rotting_days * 86_400_000,
      updatedAt: d.updated_at,
      version: d.version,
      pipelineId: d.pipeline_id,
      pipelineName: d.pipeline_name,
      sourceId: d.source_id,
      lostReasonId: d.lost_reason_id,
      lostReasonName: d.lost_reason_name,
      lostNote: d.lost_note,
      currency: d.currency,
      closedAt: d.closed_at,
      createdAt: d.created_at,
      custom: parseJson(d.custom, {}),
      items: items.map((i) => ({ id: i.id, serviceId: i.service_id, description: i.description, qty: i.qty, unitPrice: Number(i.unit_price), discount: Number(i.discount) })),
      history: history.map((h) => ({
        id: h.id,
        fromStageId: h.from_stage_id,
        fromStageName: h.from_name,
        toStageId: h.to_stage_id,
        toStageName: h.to_name,
        userName: h.user_name,
        changedAt: h.changed_at,
        durationMs: h.duration_ms === null ? null : Number(h.duration_ms),
      })),
    };
  }

  private async requireStage(pipelineId: string, stageId: string) {
    const stage = await this.pipelines.stageById(stageId);
    if (!stage || stage.pipeline_id !== pipelineId) throw new HttpError(400, "That stage doesn't belong to this pipeline", "stageId");
    return stage;
  }

  /** Stage entry requirements ("required fields") and lost reason. */
  private checkRequirements(stage: { name: string; outcome: string; required_fields: string }, d: { value: number; expectedClose: string | null; ownerId: string | null; sourceId: string | null; itemCount: number; lostReasonId: string | null }) {
    if (stage.outcome === "lost" && !d.lostReasonId) throw new HttpError(400, "Choose a lost reason", "lostReasonId", "lost_reason_required");
    const labels: Record<string, string> = { value: "a value", expectedClose: "an expected close date", ownerId: "an owner", sourceId: "a source", items: "at least one line item" };
    for (const f of parseJson<string[]>(stage.required_fields, [])) {
      const missing =
        (f === "value" && !d.value) ||
        (f === "expectedClose" && !d.expectedClose) ||
        (f === "ownerId" && !d.ownerId) ||
        (f === "sourceId" && !d.sourceId) ||
        (f === "items" && d.itemCount === 0);
      if (missing) throw new HttpError(400, `"${stage.name}" requires ${labels[f] ?? f}.`, f, "stage_requirement");
    }
  }

  private totals(input: DealInput) {
    const items = input.items.map((i) => ({
      service_id: i.serviceId ?? null,
      description: i.description,
      qty: i.qty,
      unit_price: toMinor(i.unitPrice),
      discount: toMinor(i.discount),
    }));
    const value = items.length ? items.reduce((sum, i) => sum + Math.max(0, i.qty * i.unit_price - i.discount), 0) : toMinor(input.value);
    return { items, value };
  }

  async create(input: DealInput, opts: { system?: boolean } = {}): Promise<string> {
    if (!opts.system) assertCan("deals.create");
    const contact = await this.contacts.rawById(input.contactId);
    if (!contact) throw new HttpError(400, "Contact not found", "contactId");
    const stage = await this.requireStage(input.pipelineId, input.stageId);
    const { items, value } = this.totals(input);
    this.checkRequirements(stage, { value, expectedClose: input.expectedClose, ownerId: input.ownerId, sourceId: input.sourceId, itemCount: items.length, lostReasonId: input.lostReasonId });
    const custom = await this.lookups.validateCustom("deal", input.custom);
    const now = nowIso();
    const status = stage.outcome;
    const id = await this.deals.insert({
      contact_id: input.contactId,
      pipeline_id: input.pipelineId,
      stage_id: input.stageId,
      title: input.title,
      value,
      currency: "PKR",
      expected_close: input.expectedClose,
      owner_id: input.ownerId,
      source_id: input.sourceId ?? contact.source_id,
      lost_reason_id: status === "lost" ? input.lostReasonId : null,
      lost_note: status === "lost" ? input.lostNote : null,
      status,
      stage_entered_at: now,
      closed_at: status === "open" ? null : now,
      custom: JSON.stringify(custom),
    });
    await this.deals.setItems(id, items);
    await this.deals.addHistory({ deal_id: id, pipeline_id: input.pipelineId, from_stage_id: null, to_stage_id: input.stageId, user_id: currentUserId() ?? null, duration_ms: null });
    await this.bus.emit("deal.created", { dealId: id, contactId: input.contactId, pipelineId: input.pipelineId, stageId: input.stageId });
    await this.bus.emit("record.changed", { entity: "deal", entityId: id, action: "create", after: { title: input.title, value, stageId: input.stageId } });
    await this.bus.emit("realtime", { channel: "deals", type: "created", data: { id, pipelineId: input.pipelineId, stageId: input.stageId } });
    return id;
  }

  async update(id: string, input: DealInput & { version: number }) {
    assertCan("deals.edit");
    const before = await this.deals.byId(id);
    if (!before) throw notFound("Deal");
    if (input.pipelineId !== before.pipeline_id || input.stageId !== before.stage_id) {
      // Stage changes go through move() so history/events/requirements apply.
      await this.move(id, { stageId: input.stageId, version: input.version, lostReasonId: input.lostReasonId, lostNote: input.lostNote }, input.pipelineId);
      input = { ...input, version: input.version + 1 };
    }
    const { items, value } = this.totals(input);
    const stage = (await this.pipelines.stageById(input.stageId))!;
    this.checkRequirements(stage, { value, expectedClose: input.expectedClose, ownerId: input.ownerId, sourceId: input.sourceId, itemCount: items.length, lostReasonId: input.lostReasonId ?? before.lost_reason_id });
    const custom = await this.lookups.validateCustom("deal", input.custom);
    await this.deals.update(id, input.version, {
      title: input.title,
      value,
      expected_close: input.expectedClose,
      owner_id: input.ownerId,
      source_id: input.sourceId,
      lost_reason_id: stage.outcome === "lost" ? input.lostReasonId : null,
      lost_note: stage.outcome === "lost" ? input.lostNote : null,
      custom: JSON.stringify(custom),
    });
    await this.deals.setItems(id, items);
    await this.bus.emit("record.changed", {
      entity: "deal",
      entityId: id,
      action: "update",
      before: { title: before.title, value: Number(before.value), ownerId: before.owner_id },
      after: { title: input.title, value, ownerId: input.ownerId },
    });
    await this.bus.emit("realtime", { channel: "deals", type: "updated", data: { id, pipelineId: before.pipeline_id } });
  }

  /** Move a deal to another stage (kanban drag, automation, booking sync). */
  async move(id: string, input: { stageId: string; version?: number; lostReasonId?: string | null; lostNote?: string | null }, pipelineId?: string, opts: { system?: boolean } = {}) {
    if (!opts.system) assertCan("deals.edit");
    const d = await this.deals.byId(id);
    if (!d) throw notFound("Deal");
    const targetPipeline = pipelineId ?? d.pipeline_id;
    const stage = await this.requireStage(targetPipeline, input.stageId);
    if (stage.id === d.stage_id && targetPipeline === d.pipeline_id) return;
    const itemCount = (await this.deals.items(id)).length;
    this.checkRequirements(stage, {
      value: Number(d.value),
      expectedClose: d.expected_close,
      ownerId: d.owner_id,
      sourceId: d.source_id,
      itemCount,
      lostReasonId: input.lostReasonId ?? null,
    });
    const now = nowIso();
    const status = stage.outcome;
    await this.deals.update(id, input.version, {
      pipeline_id: targetPipeline,
      stage_id: stage.id,
      status,
      stage_entered_at: now,
      closed_at: status === "open" ? null : now,
      lost_reason_id: status === "lost" ? (input.lostReasonId ?? null) : null,
      lost_note: status === "lost" ? (input.lostNote ?? null) : null,
    });
    await this.deals.addHistory({
      deal_id: id,
      pipeline_id: targetPipeline,
      from_stage_id: d.stage_id,
      to_stage_id: stage.id,
      user_id: currentUserId() ?? null,
      duration_ms: Date.now() - Date.parse(d.stage_entered_at),
    });
    await this.bus.emit("deal.stage_changed", { dealId: id, contactId: d.contact_id, pipelineId: targetPipeline, fromStageId: d.stage_id, toStageId: stage.id });
    if (status === "won" && d.status !== "won") {
      await this.bus.emit("deal.won", { dealId: id, contactId: d.contact_id, value: Number(d.value) });
      const c = await this.contacts.rawById(d.contact_id);
      if (c && (c.lifecycle === "lead" || c.lifecycle === "prospect")) await this.contacts.touch(d.contact_id, { lifecycle: "patient" });
    }
    if (status === "lost" && d.status !== "lost") await this.bus.emit("deal.lost", { dealId: id, contactId: d.contact_id, lostReasonId: input.lostReasonId ?? null });
    await this.bus.emit("record.changed", { entity: "deal", entityId: id, action: "move", before: { stageId: d.stage_id }, after: { stageId: stage.id } });
    await this.bus.emit("realtime", { channel: "deals", type: "moved", data: { id, pipelineId: targetPipeline, fromStageId: d.stage_id, toStageId: stage.id } });
  }

  async remove(id: string) {
    assertCan("deals.delete");
    const d = await this.deals.byId(id);
    if (!d) throw notFound("Deal");
    await this.deals.remove([id]);
    await this.bus.emit("record.changed", { entity: "deal", entityId: id, action: "delete", before: { title: d.title } });
    await this.bus.emit("realtime", { channel: "deals", type: "deleted", data: { id, pipelineId: d.pipeline_id } });
  }

  /** Find the stage of a pipeline by (case-insensitive) name. */
  async stageByName(pipelineKey: string, name: string) {
    const p = await this.pipelineByKey(pipelineKey);
    return p?.stages.find((s) => s.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  openDealsForContact(contactId: string, pipelineId: string) {
    return this.deals.openForContact(contactId, pipelineId);
  }

  /** Scheduled: flag deals idle too long in their stage (once per stage entry). */
  async checkRotting() {
    const rows = await this.deals.rotting();
    for (const r of rows) {
      await this.deals.markRottingNotified(r.id);
      await this.bus.emit("deal.rotting", {
        dealId: r.id,
        contactId: r.contact_id,
        stageId: r.stage_id,
        days: Math.floor((Date.now() - Date.parse(r.stage_entered_at)) / 86_400_000),
        ownerId: r.owner_id,
      });
    }
    return rows.length;
  }
}
