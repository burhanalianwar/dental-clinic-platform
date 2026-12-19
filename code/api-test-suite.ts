/**
 * API integration suite: a real HTTP server, a real database (SQLite file or Postgres via PGlite) and a
 * fake Google Calendar. Instantiated by api.test.ts (SQLite) and api.pglite.test.ts (Postgres engine).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runWithContext } from "../core/context";
import { createTestApp, nextMondaySlot, startedAgo, waitFor, type Client, type TestApp } from "./helpers";

export function defineApiSuite(engine: "sqlite" | "pglite") {
let app: TestApp;
let owner: Client;

beforeAll(async () => {
  app = await createTestApp({ engine });
  owner = await app.login();
});
afterAll(async () => {
  await app.close();
});

async function makeUser(roleKey: string, username: string) {
  const roles = (await owner.get("/roles")).body.roles as { id: string; key: string }[];
  const role = roles.find((r) => r.key === roleKey)!;
  const res = await owner.post("/users", { name: `${roleKey} ${username}`, username, roleId: role.id, password: "password-123" });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function createContact(c: Client, name: string, phone: string, extra: Record<string, unknown> = {}) {
  const res = await c.post("/contacts", { name, phone, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

describe("auth & security", () => {
  it("logs in, returns me with permissions and a CSRF token", async () => {
    const me = await owner.get("/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.user.roleKey).toBe("owner");
    expect(me.body.permissions).toContain("users.manage");
    expect(me.body.csrfToken.length).toBeGreaterThan(10);
  });

  it("rejects mutations without the CSRF token", async () => {
    const res = await owner.raw("/api/v1/contacts", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": "wrong" }, body: JSON.stringify({ name: "X Y", phone: "03001111111" }) });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("csrf");
  });

  it("lets a logged-in staff member use the public forms (session cookie, no CSRF token)", async () => {
    const answers = { name: "Staff Visitor", phone: "03004445556", consent: true };
    const res = await owner.raw("/api/v1/forms/contact/submit", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": "" }, body: JSON.stringify({ answers, startedAt: Date.now() - 10_000 }) });
    expect(res.status).toBe(201);
  });

  it("locks an account after 5 failed logins", async () => {
    await makeUser("viewer", "locky");
    for (let i = 0; i < 5; i++) {
      const r = await app.anon.post("/auth/login", { username: "locky", password: "nope-nope" });
      expect(r.status).toBe(401);
    }
    const locked = await app.anon.post("/auth/login", { username: "locky", password: "password-123" });
    expect(locked.status).toBe(423);
  });

  it("enforces permissions at the route and service layer", async () => {
    await makeUser("viewer", "viewer1");
    const viewer = await app.login("viewer1", "password-123");
    expect((await viewer.get("/contacts")).status).toBe(200);
    expect((await viewer.post("/contacts", { name: "Nope", phone: "03001112222" })).status).toBe(403);
    expect((await viewer.get("/users")).status).toBe(403);
    // Service layer: a system-less context without permissions can't create.
    await expect(
      runWithContext({ requestId: "t", clinicId: (await app.c.clinicsRepo.first())!.id, permissions: new Set(["contacts.view"]) }, () =>
        app.c.contacts.create({ name: "Direct Call", phone: "+923009998887", altPhone: null, email: null, gender: null, dob: null, address: null, city: null, sourceId: null, ownerId: null, lifecycle: "lead", consent: false, nextFollowUpAt: null, lastVisitAt: null, tagIds: [], custom: {} }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("revokes sessions on 'log out all devices'", async () => {
    await makeUser("receptionist", "multi");
    const a = await app.login("multi", "password-123");
    const b = await app.login("multi", "password-123");
    expect((await b.post("/auth/logout-all")).body.revoked).toBeGreaterThanOrEqual(1);
    expect((await a.get("/auth/me")).status).toBe(401);
    expect((await b.get("/auth/me")).status).toBe(200);
  });

  it("serves health, docs and protects metrics", async () => {
    expect((await fetch(`${app.url}/health/live`)).status).toBe(200);
    const ready = await (await fetch(`${app.url}/health/ready`)).json();
    expect(ready.checks.database).toBe("ok");
    expect(ready.checks.migrations).toBe("ok");
    expect((await fetch(`${app.url}/metrics`)).status).toBe(401);
    expect((await owner.raw("/metrics")).status).toBe(200);
    const spec = await (await fetch(`${app.url}/api/docs/openapi.json`)).json();
    expect(Object.keys(spec.paths).length).toBeGreaterThan(80);
  });
});

describe("contacts", () => {
  it("normalizes phone, rejects duplicates and stale updates", async () => {
    const id = await createContact(owner, "Ali Khan", "0300 1234567", { city: "Lahore" });
    const dup = await owner.post("/contacts", { name: "Other", phone: "+92 300 1234567" });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe(`duplicate:${id}`);
    const c = (await owner.get(`/contacts/${id}`)).body;
    expect(c.phone).toBe("+923001234567");
    const ok = await owner.put(`/contacts/${id}`, { ...c, tagIds: [], city: "Karachi", version: c.version });
    expect(ok.status).toBe(200);
    const stale = await owner.put(`/contacts/${id}`, { ...c, tagIds: [], city: "Multan", version: c.version });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("conflict");
  });

  it("searches by any phone format and filters with AND/OR", async () => {
    await createContact(owner, "Sana Malik", "03214445556", { city: "Lahore", lifecycle: "patient" });
    for (const q of ["0321 4445556", "3214445556", "+923214445556", "sana", "mal"]) {
      const r = await owner.get(`/contacts?q=${encodeURIComponent(q)}`);
      expect(r.body.items.map((x: { name: string }) => x.name), q).toContain("Sana Malik");
    }
    const filter = { op: "and", rules: [{ field: "lifecycle", op: "eq", value: "patient" }, { op: "or", rules: [{ field: "city", op: "eq", value: "Lahore" }, { field: "city", op: "eq", value: "Quetta" }] }] };
    const r = await owner.get(`/contacts?filter=${encodeURIComponent(JSON.stringify(filter))}`);
    expect(r.body.items.map((x: { name: string }) => x.name)).toEqual(["Sana Malik"]);
    const bad = await owner.get(`/contacts?filter=${encodeURIComponent(JSON.stringify({ op: "and", rules: [{ field: "password", op: "eq", value: 1 }] }))}`);
    expect(bad.status).toBe(400);
  });

  it("paginates with cursors without gaps or duplicates", async () => {
    for (let i = 0; i < 23; i++) await createContact(owner, `Page Person ${i}`, `0345${String(1000000 + i)}`);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r: { body: { items: { id: string }[]; nextCursor: string | null } } = await owner.get(`/contacts?q=page&sort=name&dir=asc&limit=7${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...r.body.items.map((x) => x.id));
      cursor = r.body.nextCursor;
    } while (cursor);
    expect(seen.length).toBe(23);
    expect(new Set(seen).size).toBe(23);
  });

  it("merges duplicates and keeps all history", async () => {
    const a = await createContact(owner, "Merge Me", "03007770001", { email: "merge@example.com" });
    const b = await createContact(owner, "Merge Me", "03007770002", { email: "merge@example.com" });
    await owner.post("/activities", { type: "note", contactId: b, body: "History on B" });
    const dups = (await owner.get("/contacts/duplicates")).body.items as { a: { id: string }; b: { id: string } }[];
    expect(dups.some((p) => [p.a.id, p.b.id].includes(a) && [p.a.id, p.b.id].includes(b))).toBe(true);
    expect((await owner.post("/contacts/merge", { winnerId: a, loserIds: [b] })).status).toBe(200);
    expect((await owner.get(`/contacts/${b}`)).status).toBe(404);
    const tl = (await owner.get(`/contacts/${a}/timeline`)).body.items as { body?: string }[];
    expect(tl.some((i) => i.body === "History on B")).toBe(true);
    expect((await owner.get(`/contacts/${a}`)).body.altPhone).toBe("+923007770002");
  });

  it("bulk tags contacts and records the audit log", async () => {
    const tag = (await owner.post("/tags", { name: "VIP", color: "#e11d48" })).body.id;
    const id = await createContact(owner, "Bulk Person", "03008880001");
    expect((await owner.post("/contacts/bulk", { ids: [id], action: "addTag", value: tag })).status).toBe(200);
    expect((await owner.get(`/contacts/${id}`)).body.tags.map((t: { name: string }) => t.name)).toEqual(["VIP"]);
    const audit = (await owner.get("/audit?entity=contact")).body.items as { action: string }[];
    expect(audit.map((x) => x.action)).toEqual(expect.arrayContaining(["create", "update", "bulk_addTag", "merge"]));
  });
});

describe("public contact form", () => {
  const submit = (answers: Record<string, unknown>, extra: Record<string, unknown> = {}) => app.anon.post("/forms/contact/submit", { answers, startedAt: startedAgo(), ...extra });

  it("creates contact + inquiry + lead deal, and de-duplicates resubmits", async () => {
    const first = await submit({ name: "Form Person", phone: "0311 2223334", message: "Tooth pain", consent: true });
    expect(first.status).toBe(201);
    const again = await submit({ name: "Form Person", phone: "+923112223334", message: "tooth  PAIN", consent: true });
    expect(again.body.inquiryId).toBe(first.body.inquiryId);
    const inbox = (await owner.get("/inquiries")).body;
    const inq = inbox.items.find((i: { id: string }) => i.id === first.body.inquiryId);
    expect(inq.dealId).toBeTruthy();
    expect(inbox.unread).toBeGreaterThanOrEqual(1);
    const c = (await owner.get(`/contacts?q=2223334`)).body.items[0];
    expect(c.sourceName).toBe("Website form");
    expect(c.consent).toBe(true);
  });

  it("blocks spam: honeypot, too-fast submissions, missing consent, long text", async () => {
    const before = (await owner.get("/inquiries?limit=200")).body.items.length;
    expect((await submit({ name: "Bot", phone: "03119998877", consent: true }, { website: "http://spam" })).status).toBe(201);
    expect((await app.anon.post("/forms/contact/submit", { answers: { name: "Fast", phone: "03119998876", consent: true }, startedAt: Date.now() })).body.code).toBe("too_fast");
    expect((await submit({ name: "No consent", phone: "03119998875" })).status).toBe(400);
    expect((await submit({ name: "Long", phone: "03119998874", consent: true, message: "x".repeat(2500) })).status).toBe(400);
    expect((await owner.get("/inquiries?limit=200")).body.items.length).toBe(before);
  });
});

describe("pipelines & deals", () => {
  it("enforces stage requirements and lost reasons, records history, updates lifecycle on win", async () => {
    const pipelines = (await owner.get("/pipelines")).body.items as { id: string; key: string; stages: { id: string; name: string; outcome: string }[] }[];
    const treatment = pipelines.find((p) => p.key === "treatment")!;
    const contactId = await createContact(owner, "Deal Person", "03019990001");
    const proposed = treatment.stages.find((s) => s.name === "Proposed")!;
    const noValue = await owner.post("/deals", { title: "Braces", contactId, pipelineId: treatment.id, stageId: proposed.id });
    expect(noValue.status).toBe(400);
    expect(noValue.body.code).toBe("stage_requirement");
    const created = await owner.post("/deals", { title: "Braces", contactId, pipelineId: treatment.id, stageId: proposed.id, items: [{ description: "Braces", qty: 1, unitPrice: 150000, discount: 10000 }] });
    expect(created.status).toBe(201);
    const deal = (await owner.get(`/deals/${created.body.id}`)).body;
    expect(deal.value).toBe(14_000_000);
    const lost = treatment.stages.find((s) => s.outcome === "lost")!;
    const noReason = await owner.post(`/deals/${deal.id}/move`, { stageId: lost.id, version: deal.version });
    expect(noReason.body.code).toBe("lost_reason_required");
    const won = treatment.stages.find((s) => s.outcome === "won")!;
    expect((await owner.post(`/deals/${deal.id}/move`, { stageId: won.id, version: deal.version })).status).toBe(200);
    const after = (await owner.get(`/deals/${deal.id}`)).body;
    expect(after.status).toBe("won");
    expect(after.history.length).toBe(2);
    expect((await owner.get(`/contacts/${contactId}`)).body.lifecycle).toBe("patient");
    const board = (await owner.get(`/deals/board?pipelineId=${treatment.id}`)).body.columns as { stage: { id: string }; count: number; total: number }[];
    expect(board.find((c) => c.stage.id === won.id)!.count).toBe(1);
    expect(board.find((c) => c.stage.id === won.id)!.total).toBe(14_000_000);
  });

  it("rejects simultaneous edits with optimistic locking", async () => {
    const leads = (await owner.get("/pipelines")).body.items.find((p: { key: string }) => p.key === "leads");
    const contactId = await createContact(owner, "Race Person", "03019990002");
    const id = (await owner.post("/deals", { title: "Race", contactId, pipelineId: leads.id, stageId: leads.stages[0].id })).body.id;
    const d = (await owner.get(`/deals/${id}`)).body;
    const body = { title: "A", contactId, pipelineId: leads.id, stageId: d.stageId, value: 100, version: d.version };
    const [r1, r2] = await Promise.all([owner.put(`/deals/${id}`, body), owner.put(`/deals/${id}`, { ...body, title: "B" })]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
  });

  it("flags rotting deals once and notifies", async () => {
    const leads = (await owner.get("/pipelines")).body.items.find((p: { key: string }) => p.key === "leads");
    const contactId = await createContact(owner, "Rot Person", "03019990003");
    const id = (await owner.post("/deals", { title: "Rot", contactId, pipelineId: leads.id, stageId: leads.stages[0].id })).body.id;
    await app.c.db.updateTable("deals").set({ stage_entered_at: new Date(Date.now() - 10 * 86_400_000).toISOString() }).where("id", "=", id).execute();
    const clinicId = (await app.c.clinicsRepo.first())!.id;
    const first = await runWithContext({ requestId: "t", clinicId, system: true }, () => app.c.deals.checkRotting());
    const second = await runWithContext({ requestId: "t", clinicId, system: true }, () => app.c.deals.checkRotting());
    expect(first).toBeGreaterThanOrEqual(1);
    expect(second).toBe(0);
    expect((await owner.get(`/deals/${id}`)).body.rotting).toBe(true);
  });
});

describe("tasks", () => {
  it("creates the next occurrence when a recurring task is completed", async () => {
    const due = new Date(Date.now() + 86_400_000).toISOString();
    const id = (await owner.post("/tasks", { title: "Weekly recall calls", dueAt: due, recurrence: { freq: "weekly", interval: 1 } })).body.id;
    expect((await owner.post(`/tasks/${id}/complete`)).status).toBe(200);
    const open = (await owner.get("/tasks?view=all&limit=200")).body.items as { title: string; dueAt: string }[];
    const next = open.find((t) => t.title === "Weekly recall calls");
    expect(next).toBeTruthy();
    expect(Date.parse(next!.dueAt) - Date.parse(due)).toBe(7 * 86_400_000);
  });
});

describe("booking (fake Google Calendar)", () => {
  it("prevents double booking under concurrency and syncs the booking into the CRM", async () => {
    const start = nextMondaySlot("10:00");
    const body = { serviceId: "checkup", start, name: "Booker One", phone: "0333 5556667" };
    const results = await Promise.all([app.anon.post("/bookings", body), app.anon.post("/bookings", { ...body, phone: "0333 5556668" }), app.anon.post("/bookings", { ...body, phone: "0333 5556669" })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(app.store.inserts).toBe(1);
    // CRM sync runs as a background job.
    const contact = await waitFor(async () => (await owner.get("/contacts?q=5556667")).body.items[0]);
    expect(contact.lifecycle).toBe("prospect");
    expect(contact.sourceName).toBe("Online booking");
    const tl = await waitFor(async () => {
      const items = (await owner.get(`/contacts/${contact.id}/timeline`)).body.items as { kind: string }[];
      return items.some((i) => i.kind === "appointment") ? items : null;
    });
    expect(tl.length).toBeGreaterThan(0);
    // Staff marks a no-show; Google stays the source of truth (status stored on the event).
    const appts = (await owner.get(`/contacts/${contact.id}/appointments`)).body.appointments;
    expect(appts).toHaveLength(1);
    expect((await owner.post(`/admin/appointments/${appts[0].eventId}/status`, { status: "no_show" })).status).toBe(200);
    expect([...app.store.events.values()][0].status).toBe("no_show");
  });
});

describe("automations", () => {
  it("assigns inquiries round-robin and creates a call task", async () => {
    const r1 = await makeUser("receptionist", "rr1");
    const r2 = await makeUser("receptionist", "rr2");
    const wf = (await owner.get("/automations")).body.items.find((w: { templateKey: string }) => w.templateKey === "new-inquiry-round-robin");
    expect((await owner.post(`/automations/${wf.id}/enabled`, { enabled: true })).status).toBe(200);
    const owners: string[] = [];
    for (let i = 0; i < 4; i++) {
      await app.anon.post("/forms/contact/submit", { answers: { name: `RR Lead ${i}`, phone: `0300555000${i}`, consent: true }, startedAt: startedAgo() });
      const c = await waitFor(async () => {
        const item = (await owner.get(`/contacts?q=555000${i}`)).body.items[0];
        return item?.ownerId ? item : null;
      });
      owners.push(c.ownerId);
    }
    // All receptionists take turns (earlier tests created another receptionist too).
    expect(new Set(owners).size).toBeGreaterThanOrEqual(2);
    expect(owners).toEqual(expect.arrayContaining([r1, r2]));
    const tasks = (await owner.get("/tasks?view=all&limit=200")).body.items as { title: string }[];
    expect(tasks.filter((t) => t.title.startsWith("Call RR Lead")).length).toBe(4);
    await owner.post(`/automations/${wf.id}/enabled`, { enabled: false });
  });

  it("dry-runs a workflow without side effects", async () => {
    const contactId = await createContact(owner, "Dry Run", "03006660001");
    const wf = (await owner.get("/automations")).body.items.find((w: { templateKey: string }) => w.templateKey === "no-show-follow-up");
    const tasksBefore = (await owner.get("/tasks?view=all&limit=200")).body.items.length;
    const res = await owner.post(`/automations/${wf.id}/dry-run`, { contactId });
    expect(res.status).toBe(200);
    expect(res.body.steps.map((s: { status: string }) => s.status)).toEqual(["dry", "dry"]);
    expect((await owner.get("/tasks?view=all&limit=200")).body.items.length).toBe(tasksBefore);
  });
});

describe("reports & exports", () => {
  it("runs built-in and custom reports", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const to = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const r = await owner.get(`/reports/leads_by_source?from=${from}&to=${to}&compare=true`);
    expect(r.status).toBe(200);
    expect(r.body.summary[0].value).toBeGreaterThan(10);
    for (const key of ["pipeline_funnel", "won_lost", "revenue", "forecast", "appointments", "staff_activity", "recall", "retention", "automation_performance", "time_in_stage"]) {
      expect((await owner.get(`/reports/${key}?from=${from}&to=${to}`)).status, key).toBe(200);
    }
    const custom = await owner.post("/reports/custom/run", { entity: "deals", groupBy: ["pipeline", "status"], metric: "sum_value", chart: "bar" });
    expect(custom.status).toBe(200);
    expect(custom.body.table.rows.length).toBeGreaterThan(0);
    const dash = await owner.get("/dashboard");
    expect(dash.body.widgets.new_leads.value).toBeGreaterThan(0);
    void today;
  });

  it("exports contacts to CSV as a background job", async () => {
    const { jobId } = (await owner.post("/exports", { kind: "contacts" })).body;
    await waitFor(async () => (await owner.get(`/jobs/${jobId}`)).body.status === "succeeded");
    const res = await owner.raw(`/api/v1/exports/${jobId}/download`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.split("\n")[0]).toContain("Name,Phone");
    expect(text).toContain("+923001234567");
  });

  it("imports contacts from CSV with per-row errors", async () => {
    const csv = "Full Name,Mobile,City,Tags\nImported One,0333-1112223,Lahore,VIP;New\nBad,12,,\nImported Two,+92 345 1112224,Karachi,\n";
    const fd = new FormData();
    fd.append("file", new Blob([csv], { type: "text/csv" }), "people.csv");
    const csrf = (await owner.get("/auth/me")).body.csrfToken;
    const prev = await owner.raw("/api/v1/imports/preview?entity=contacts", { method: "POST", body: fd, headers: { "x-csrf-token": csrf } });
    const p = await prev.json();
    expect(p.mapping).toMatchObject({ "Full Name": "name", Mobile: "phone", City: "city", Tags: "tags" });
    const { jobId } = (await owner.post("/imports", { uploadId: p.uploadId, entity: "contacts", mapping: p.mapping })).body;
    const job = await waitFor(async () => {
      const j = (await owner.get(`/jobs/${jobId}`)).body;
      return j.status === "succeeded" ? j : null;
    });
    expect(job.result.created).toBe(2);
    expect(job.result.errors).toEqual([{ row: 3, message: 'Invalid phone "12"' }]);
  });
});
}
