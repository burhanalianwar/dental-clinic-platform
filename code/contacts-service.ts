import { DateTime } from "luxon";
import type { z } from "zod";
import type {
  Contact,
  ContactListItem,
  DuplicatePair,
  FilterGroup,
  SearchResult,
  TimelineItem,
  bulkActionSchema,
  contactInputSchema,
  savedViewSchema,
} from "../../../../shared/modules/contacts";
import { currentUserId } from "../../core/context";
import { nowIso } from "../../core/db/ids";
import { decodeCursor, encodeCursor, parseJson, type Page } from "../../core/db/repo";
import type { EventBus } from "../../core/events";
import { assertCan } from "../../core/http/auth";
import { HttpError, forbidden, notFound } from "../../core/http/errors";
import type { LookupService } from "../settings/lookups";
import type { ContactsRepository, SavedViewsRepository } from "./repository";
import { toContact } from "./repository";
import type { SearchRepository } from "./search";

type ContactInput = z.output<typeof contactInputSchema>;

const TRACKED_FIELDS = ["name", "phone", "alt_phone", "email", "gender", "dob", "address", "city", "source_id", "owner_id", "lifecycle", "consent", "next_follow_up_at", "last_visit_at"] as const;

const FIELD_KEYS: Record<string, string> = {
  alt_phone: "altPhone",
  source_id: "sourceId",
  owner_id: "ownerId",
  next_follow_up_at: "nextFollowUpAt",
  last_visit_at: "lastVisitAt",
};

function toRow(input: ContactInput, custom: Record<string, unknown>) {
  return {
    name: input.name,
    phone: input.phone,
    alt_phone: input.altPhone,
    email: input.email?.toLowerCase() ?? null,
    gender: input.gender,
    dob: input.dob,
    address: input.address,
    city: input.city,
    source_id: input.sourceId,
    owner_id: input.ownerId,
    lifecycle: input.lifecycle,
    consent: input.consent ? 1 : 0,
    next_follow_up_at: input.nextFollowUpAt,
    last_visit_at: input.lastVisitAt,
    custom: JSON.stringify(custom),
  };
}

export class ContactsService {
  constructor(
    private repo: ContactsRepository,
    private views: SavedViewsRepository,
    private search: SearchRepository,
    private lookups: LookupService,
    private bus: EventBus,
  ) {}

  async list(opts: { q?: string; filter?: FilterGroup; sort: string; dir: "asc" | "desc"; mine?: boolean; cursor?: string; limit?: number }): Promise<Page<ContactListItem>> {
    assertCan("contacts.view");
    return this.repo.list({
      filter: opts.filter,
      search: opts.q ? this.search.matchCondition(opts.q) : null,
      ownerId: opts.mine ? currentUserId() : undefined,
      sort: opts.sort,
      dir: opts.dir,
      cursor: opts.cursor,
      limit: opts.limit,
    });
  }

  async count(opts: { q?: string; filter?: FilterGroup; mine?: boolean }) {
    assertCan("contacts.view");
    return this.repo.count({ filter: opts.filter, search: opts.q ? this.search.matchCondition(opts.q) : null, ownerId: opts.mine ? currentUserId() : undefined });
  }

  async get(id: string): Promise<Contact> {
    assertCan("contacts.view");
    const row = await this.repo.byId(id);
    if (!row) throw notFound("Contact");
    const tags = await this.repo.tagsFor([id]);
    return toContact(row, tags.get(id) ?? []);
  }

  async create(input: ContactInput): Promise<string> {
    assertCan("contacts.create");
    const existing = await this.repo.byPhone(input.phone);
    if (existing) throw new HttpError(409, `A contact with this phone already exists (${existing.name}).`, "phone", `duplicate:${existing.id}`);
    const custom = await this.lookups.validateCustom("contact", input.custom);
    const id = await this.repo.insert({ ...toRow(input, custom), consent_at: input.consent ? nowIso() : null });
    await this.repo.setTags(id, input.tagIds);
    await this.search.index(id, input);
    await this.bus.emit("contact.created", { contactId: id, source: input.sourceId });
    for (const tagId of input.tagIds) {
      const tag = await this.lookups.listTags().then((t) => t.find((x) => x.id === tagId));
      if (tag) await this.bus.emit("contact.tag_added", { contactId: id, tagId, tagName: tag.name });
    }
    await this.bus.emit("record.changed", { entity: "contact", entityId: id, action: "create", after: { name: input.name, lifecycle: input.lifecycle } });
    await this.bus.emit("realtime", { channel: "contacts", type: "created", data: { id } });
    return id;
  }

  async update(id: string, input: ContactInput & { version: number }) {
    assertCan("contacts.edit");
    const before = await this.repo.byId(id);
    if (!before) throw notFound("Contact");
    if (input.phone !== before.phone) {
      const other = await this.repo.byPhone(input.phone);
      if (other && other.id !== id) throw new HttpError(409, `Another contact already has this phone (${other.name}).`, "phone", `duplicate:${other.id}`);
    }
    const custom = await this.lookups.validateCustom("contact", input.custom);
    const row = toRow(input, custom);
    await this.repo.update(id, input.version, {
      ...row,
      consent_at: input.consent && !before.consent ? nowIso() : before.consent_at,
    });

    const prevTags = new Set((await this.repo.tagsFor([id])).get(id)?.map((t) => t.id) ?? []);
    await this.repo.setTags(id, input.tagIds);
    await this.search.index(id, input);

    const changed: string[] = [];
    const beforeOut: Record<string, unknown> = {};
    const afterOut: Record<string, unknown> = {};
    for (const f of TRACKED_FIELDS) {
      const a = (before as Record<string, unknown>)[f] ?? null;
      const b = (row as Record<string, unknown>)[f] ?? null;
      if (a !== b) {
        const key = FIELD_KEYS[f] ?? f;
        changed.push(key);
        beforeOut[key] = a;
        afterOut[key] = b;
      }
    }
    if (before.custom !== row.custom) {
      const oldC = parseJson<Record<string, unknown>>(before.custom, {});
      for (const k of new Set([...Object.keys(oldC), ...Object.keys(custom)])) {
        if (JSON.stringify(oldC[k]) !== JSON.stringify(custom[k])) {
          changed.push(`custom.${k}`);
          beforeOut[`custom.${k}`] = oldC[k] ?? null;
          afterOut[`custom.${k}`] = custom[k] ?? null;
        }
      }
    }
    if (changed.length) {
      await this.bus.emit("contact.updated", { contactId: id, changed, before: beforeOut, after: afterOut });
      await this.bus.emit("record.changed", { entity: "contact", entityId: id, action: "update", before: beforeOut, after: afterOut });
    }
    const tags = await this.lookups.listTags();
    for (const tagId of input.tagIds.filter((t) => !prevTags.has(t))) {
      const tag = tags.find((x) => x.id === tagId);
      if (tag) await this.bus.emit("contact.tag_added", { contactId: id, tagId, tagName: tag.name });
    }
    await this.bus.emit("realtime", { channel: "contacts", type: "updated", data: { id } });
  }

  async remove(ids: string[]) {
    assertCan("contacts.delete");
    const n = await this.repo.remove(ids);
    await this.search.remove(ids);
    await this.bus.emit("contact.deleted", { contactIds: ids });
    await this.bus.emit("record.changed", { entity: "contact", entityId: ids.length === 1 ? ids[0] : null, action: "delete", after: { ids } });
    return n;
  }

  async bulk(input: z.infer<typeof bulkActionSchema>) {
    const { ids, action, value } = input;
    switch (action) {
      case "assign":
        assertCan("contacts.edit");
        await this.repo.bulkSet(ids, { owner_id: value || null });
        break;
      case "lifecycle":
        assertCan("contacts.edit");
        if (!value || !["lead", "prospect", "patient", "inactive", "lost"].includes(value)) throw new HttpError(400, "Choose a lifecycle stage");
        await this.repo.bulkSet(ids, { lifecycle: value });
        break;
      case "archive":
        assertCan("contacts.edit");
        await this.repo.bulkSet(ids, { lifecycle: "inactive" });
        break;
      case "addTag": {
        assertCan("contacts.edit");
        if (!value) throw new HttpError(400, "Choose a tag");
        const tag = (await this.lookups.listTags()).find((t) => t.id === value);
        if (!tag) throw new HttpError(400, "Unknown tag");
        const added = await this.repo.addTag(ids, value);
        for (const contactId of added) await this.bus.emit("contact.tag_added", { contactId, tagId: tag.id, tagName: tag.name });
        break;
      }
      case "removeTag":
        assertCan("contacts.edit");
        if (!value) throw new HttpError(400, "Choose a tag");
        await this.repo.removeTag(ids, value);
        break;
      case "delete":
        await this.remove(ids);
        return { affected: ids.length };
    }
    await this.bus.emit("record.changed", { entity: "contact", entityId: null, action: `bulk_${action}`, after: { ids, value } });
    await this.bus.emit("realtime", { channel: "contacts", type: "bulk", data: { count: ids.length } });
    return { affected: ids.length };
  }

  /**
   * Find or create a contact by phone (used by the inquiry form, booking sync and imports).
   * Fills empty fields on an existing contact but never overwrites staff-entered data.
   */
  async upsertByPhone(input: { name: string; phone: string; email?: string | null; sourceName?: string; consent?: boolean; lifecycle?: string }) {
    const existing = await this.repo.byPhone(input.phone);
    if (existing) {
      const patch: Record<string, unknown> = {};
      if (!existing.email && input.email) patch.email = input.email.toLowerCase();
      if (input.consent && !existing.consent) {
        patch.consent = 1;
        patch.consent_at = nowIso();
      }
      if (Object.keys(patch).length) {
        await this.repo.touch(existing.id, patch);
        await this.search.index(existing.id, { name: existing.name, phone: existing.phone, altPhone: existing.alt_phone, email: (patch.email as string) ?? existing.email, city: existing.city });
      }
      return { id: existing.id, created: false };
    }
    const sourceId = input.sourceName ? await this.lookups.ensure("sources", input.sourceName) : null;
    const id = await this.repo.insert({
      name: input.name,
      phone: input.phone,
      email: input.email?.toLowerCase() ?? null,
      source_id: sourceId,
      lifecycle: input.lifecycle ?? "lead",
      consent: input.consent ? 1 : 0,
      consent_at: input.consent ? nowIso() : null,
      custom: "{}",
    });
    await this.search.index(id, { name: input.name, phone: input.phone, email: input.email });
    await this.bus.emit("contact.created", { contactId: id, source: sourceId });
    await this.bus.emit("realtime", { channel: "contacts", type: "created", data: { id } });
    return { id, created: true };
  }

  /** System update (no permission check): last contacted / last visit / lifecycle promotion. */
  async touch(id: string, values: { last_contacted_at?: string; last_visit_at?: string; lifecycle?: string; next_follow_up_at?: string | null }) {
    await this.repo.touch(id, values);
  }

  /** System tag change (automations); emits tag_added for new tags. */
  async setTagSystem(contactId: string, tagId: string, add: boolean) {
    if (!add) return this.repo.removeTag([contactId], tagId);
    const added = await this.repo.addTag([contactId], tagId);
    const tag = (await this.lookups.listTags()).find((t) => t.id === tagId);
    if (added.length && tag) await this.bus.emit("contact.tag_added", { contactId, tagId, tagName: tag.name });
  }

  async byPhone(phone: string) {
    return this.repo.byPhone(phone);
  }

  async rawById(id: string) {
    return this.repo.byId(id);
  }

  async merge(winnerId: string, loserIds: string[]) {
    assertCan("contacts.edit");
    assertCan("contacts.delete");
    if (loserIds.includes(winnerId)) throw new HttpError(400, "Pick a different contact to merge into.");
    const winner = await this.repo.byId(winnerId);
    const losers = await this.repo.byIds(loserIds);
    if (!winner || losers.length !== loserIds.length) throw notFound("Contact");

    // Fill the winner's empty fields from the losers (history is moved, never lost).
    const patch: Record<string, unknown> = {};
    for (const f of ["alt_phone", "email", "gender", "dob", "address", "city", "source_id", "owner_id", "last_visit_at", "last_contacted_at"] as const) {
      if (!winner[f]) {
        const v = losers.find((l) => l[f])?.[f];
        if (v) patch[f] = v;
      }
    }
    if (!patch.alt_phone && losers[0] && losers[0].phone !== winner.phone) patch.alt_phone = losers[0].phone;
    const custom = { ...Object.assign({}, ...losers.map((l) => parseJson<Record<string, unknown>>(l.custom, {}))), ...parseJson<Record<string, unknown>>(winner.custom, {}) };
    patch.custom = JSON.stringify(custom);

    await this.repo.reassignRelated(loserIds, winnerId);
    await this.repo.remove(loserIds);
    await this.repo.bulkSet(loserIds, {}); // bump versions
    for (const l of losers) await this.repo.touch(l.id, { merged_into_id: winnerId });
    await this.repo.touch(winnerId, patch);
    await this.search.remove(loserIds);
    const w = (await this.repo.byId(winnerId))!;
    await this.search.index(winnerId, { name: w.name, phone: w.phone, altPhone: w.alt_phone, email: w.email, city: w.city });

    await this.bus.emit("contact.merged", { winnerId, loserIds });
    await this.bus.emit("record.changed", {
      entity: "contact",
      entityId: winnerId,
      action: "merge",
      before: losers.map((l) => ({ id: l.id, name: l.name, phone: l.phone })),
    });
  }

  async duplicates(): Promise<DuplicatePair[]> {
    assertCan("contacts.view");
    const pairs = await this.repo.duplicates();
    const ids = [...new Set(pairs.flatMap((p) => [p.a_id, p.b_id]))];
    const rows = new Map((await this.repo.byIds(ids)).map((r) => [r.id, r]));
    const pick = (id: string) => {
      const r = rows.get(id)!;
      return { id: r.id, name: r.name, phone: r.phone, email: r.email, createdAt: r.created_at };
    };
    return pairs.filter((p) => rows.has(p.a_id) && rows.has(p.b_id)).map((p) => ({ a: pick(p.a_id), b: pick(p.b_id), reason: p.reason }));
  }

  /** Unified timeline, newest first, cursor = timestamp of the last item. */
  async timeline(contactId: string, cursor?: string, limit = 30): Promise<Page<TimelineItem>> {
    assertCan("contacts.view");
    const before = (decodeCursor(cursor)?.[0] as string) ?? null;
    const src = await this.repo.timeline(contactId, before, limit);
    const items: TimelineItem[] = [
      ...src.acts.map((a) => ({
        id: `act:${a.id}`,
        kind: (a.type === "note" ? "note" : "activity") as TimelineItem["kind"],
        at: a.at,
        title: a.type === "note" ? "Note" : `${a.type[0].toUpperCase()}${a.type.slice(1)}${a.direction ? ` (${a.direction})` : ""}${a.outcome ? ` · ${a.outcome}` : ""}`,
        body: a.body,
        userName: a.user_name,
        meta: { type: a.type, durationSec: a.duration_sec, activityId: a.id },
      })),
      ...src.inqs.map((i) => ({
        id: `inq:${i.id}`,
        kind: "inquiry" as const,
        at: i.at,
        title: "Website inquiry",
        body: i.message,
        meta: { answers: parseJson(i.answers, {}), status: i.status, inquiryId: i.id, service: i.service_key, preferredTime: i.preferred_time },
      })),
      ...src.deals.map((d) => ({ id: `deal:${d.id}`, kind: "deal" as const, at: d.at, title: `Deal created: ${d.title}`, meta: { dealId: d.id, value: Number(d.value), status: d.status } })),
      ...src.stages.map((s) => ({
        id: `stage:${s.id}`,
        kind: "stage" as const,
        at: s.at,
        title: `${s.title}: ${s.from_name ?? "—"} → ${s.to_name}`,
        userName: s.user_name,
      })),
      ...src.tasks.map((t) => ({ id: `task:${t.id}`, kind: "task" as const, at: t.at, title: `Task: ${t.title}`, userName: t.user_name, meta: { status: t.status, dueAt: t.due_at, taskId: t.id } })),
      ...src.appts.map((a) => ({
        id: `appt:${a.id}`,
        kind: "appointment" as const,
        at: a.at,
        title: { booked: "Appointment booked", cancelled: "Appointment cancelled", completed: "Visit completed", no_show: "No-show" }[a.type] ?? a.type,
        meta: { startsAt: a.starts_at, service: a.service_key },
      })),
      ...src.msgs.map((m) => ({ id: `msg:${m.id}`, kind: "message" as const, at: m.at, title: `${m.channel} message (${m.status})`, body: m.body, userName: m.user_name })),
    ]
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .slice(0, limit);
    const last = items[items.length - 1];
    return { items, nextCursor: items.length === limit && last ? encodeCursor([last.at]) : null };
  }

  /** Global search across contacts, deals, inquiries and tasks (each limited, permission-aware). */
  async globalSearch(q: string, canSee: (perm: string) => boolean): Promise<SearchResult[]> {
    const out: SearchResult[] = [];
    const term = q.trim();
    if (term.length < 2) return out;
    if (canSee("contacts.view")) {
      // Top results only: consider the newest 200 matches (keeps the search box fast for common names).
      const page = await this.repo.list({ search: this.search.matchCondition(term, 200), sort: "updatedAt", dir: "desc", limit: 8 });
      out.push(...page.items.map((c) => ({ type: "contact" as const, id: c.id, title: c.name, subtitle: c.phone, link: `/admin/contacts/${c.id}` })));
    }
    const other = await this.repo.searchOther(term, {
      deals: canSee("deals.view"),
      tasks: canSee("tasks.view"),
      inquiries: canSee("inquiries.view"),
    });
    out.push(...other);
    return out;
  }

  // ---------- saved views ----------
  async listViews(entity: string) {
    const userId = currentUserId()!;
    return (await this.views.list(entity, userId)).map((v) => ({
      id: v.id,
      name: v.name,
      entity: v.entity,
      shared: !!v.shared,
      mine: v.user_id === userId,
      definition: parseJson(v.definition, {}),
    }));
  }

  async saveView(id: string | null, input: z.infer<typeof savedViewSchema>) {
    const userId = currentUserId()!;
    if (id) {
      const v = await this.views.byId(id);
      if (!v) throw notFound("View");
      if (v.user_id !== userId) assertCan("settings.manage");
      await this.views.update(id, { name: input.name, definition: JSON.stringify(input.definition), shared: input.shared ? 1 : 0 });
      return id;
    }
    return this.views.insert({ user_id: userId, entity: input.entity, name: input.name, definition: JSON.stringify(input.definition), shared: input.shared ? 1 : 0 });
  }

  async deleteView(id: string) {
    const v = await this.views.byId(id);
    if (!v) throw notFound("View");
    if (v.user_id !== currentUserId()) {
      try {
        assertCan("settings.manage");
      } catch {
        throw forbidden("Only the creator can delete this view");
      }
    }
    await this.views.remove(id);
  }

  /** Data-privacy: everything we hold about a contact (JSON export). */
  async exportData(id: string) {
    assertCan("contacts.export");
    const contact = await this.get(id);
    const timeline = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const page = await this.timeline(id, cursor, 100);
      timeline.push(...page.items);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return { exportedAt: nowIso(), contact, timeline };
  }

  /** Data-privacy: permanent deletion (no soft delete, removes related records). */
  async purge(id: string) {
    assertCan("data.manage");
    const c = await this.repo.byId(id, { withDeleted: true });
    if (!c) throw notFound("Contact");
    await this.search.remove([id]);
    await this.repo.hardDelete(id);
    await this.bus.emit("record.changed", { entity: "contact", entityId: id, action: "purge" });
    return { deleted: true, at: DateTime.now().toISO() };
  }
}
