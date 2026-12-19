/**
 * Table types for Kysely. Conventions (same in SQLite and Postgres):
 *  - ids: UUIDv7 text
 *  - timestamps: ISO-8601 UTC strings (SQLite text, Postgres timestamptz parsed back to ISO)
 *  - JSON: stored as text, (de)serialized in repositories
 *  - booleans: integer 0/1
 *  - money: integer minor units (1 PKR = 100)
 */
import type { ColumnType, Generated, Selectable } from "kysely";

type Ts = string;
type Nullable<T> = T | null;
/** Column with a DB default: optional on insert. */
type Def<T> = ColumnType<T, T | undefined, T>;

interface Base {
  id: string;
  clinic_id: string;
  created_at: Ts;
  updated_at: Ts;
  deleted_at: Def<Nullable<Ts>>;
  version: Def<number>;
}

export interface ClinicsTable {
  id: string;
  slug: string;
  name: string;
  timezone: string;
  currency: string;
  profile: string; // JSON ClinicProfile
  booking: string; // JSON BookingSettings
  settings: string; // JSON misc clinic settings
  status: string;
  host: Nullable<string>;
  google_tokens: Nullable<string>; // AES-GCM encrypted JSON
  google_email: Nullable<string>;
  google_calendar_id: string;
  legacy_imported_at: Nullable<Ts>;
  created_at: Ts;
  updated_at: Ts;
  version: Def<number>;
}

export interface ServicesTable extends Base {
  key: string;
  name: string;
  duration_min: number;
  price_label: string;
  price_amount: number;
  description: Nullable<string>;
  color_id: Nullable<string>;
  sort: number;
  active: number;
}

export interface UsersTable extends Base {
  username: Nullable<string>;
  email: Nullable<string>;
  name: string;
  phone: Nullable<string>;
  password_hash: string;
  role_id: string;
  active: number;
  last_login_at: Nullable<Ts>;
  failed_logins: Def<number>;
  locked_until: Nullable<Ts>;
  password_changed_at: Nullable<Ts>;
  prefs: string; // JSON
}

export interface RolesTable extends Base {
  key: string;
  name: string;
  system: number;
  permissions: string; // JSON Record<module, action[]>
}

export interface SessionsTable {
  id: string; // sha256(token)
  clinic_id: string;
  user_id: string;
  csrf_token: string;
  created_at: Ts;
  expires_at: Ts;
  last_seen_at: Ts;
  ip: Nullable<string>;
  user_agent: Nullable<string>;
  revoked_at: Nullable<Ts>;
}

export interface AuditLogTable {
  id: string;
  clinic_id: string;
  user_id: Nullable<string>;
  action: string;
  entity: string;
  entity_id: Nullable<string>;
  before: Nullable<string>;
  after: Nullable<string>;
  ip: Nullable<string>;
  request_id: Nullable<string>;
  created_at: Ts;
}

export interface JobsTable {
  id: string;
  clinic_id: Nullable<string>;
  type: string;
  payload: string;
  status: string; // queued | running | succeeded | failed | dead | cancelled
  priority: number;
  run_at: Ts;
  attempts: number;
  max_attempts: number;
  last_error: Nullable<string>;
  idempotency_key: Nullable<string>;
  locked_by: Nullable<string>;
  locked_at: Nullable<Ts>;
  progress: Def<number>;
  result: Nullable<string>;
  created_at: Ts;
  updated_at: Ts;
  finished_at: Nullable<Ts>;
}

export interface SchedulesTable {
  name: string;
  cron: string;
  next_run_at: Ts;
  last_run_at: Nullable<Ts>;
  locked_by: Nullable<string>;
  locked_until: Nullable<Ts>;
}

export interface CacheEntriesTable {
  key: string;
  value: string;
  expires_at: Ts;
}

export interface RateLimitsTable {
  key: string;
  hits: number;
  reset_at: Ts;
}

export interface ContactsTable extends Base {
  name: string;
  phone: string;
  alt_phone: Nullable<string>;
  email: Nullable<string>;
  gender: Nullable<string>;
  dob: Nullable<string>;
  address: Nullable<string>;
  city: Nullable<string>;
  source_id: Nullable<string>;
  owner_id: Nullable<string>;
  lifecycle: string; // lead | prospect | patient | inactive | lost
  consent: number;
  consent_at: Nullable<Ts>;
  last_contacted_at: Nullable<Ts>;
  next_follow_up_at: Nullable<Ts>;
  last_visit_at: Nullable<Ts>;
  custom: string; // JSON
  merged_into_id: Nullable<string>;
}

export interface TagsTable extends Base {
  name: string;
  color: string;
}

export interface ContactTagsTable {
  clinic_id: string;
  contact_id: string;
  tag_id: string;
  created_at: Ts;
}

export interface LookupTable extends Base {
  name: string;
  sort: number;
  active: number;
}

export interface CustomFieldsTable extends Base {
  entity: string; // contact | deal
  key: string;
  label: string;
  type: string; // text | textarea | number | date | select | checkbox
  options: string; // JSON string[]
  required: number;
  sort: number;
  active: number;
}

export interface SavedViewsTable extends Base {
  user_id: Nullable<string>;
  entity: string;
  name: string;
  definition: string; // JSON { filter, sort, columns }
  shared: number;
}

export interface FormsTable extends Base {
  key: string;
  name: string;
  fields: string; // JSON FormField[]
  settings: string; // JSON
}

export interface InquiriesTable extends Base {
  contact_id: string;
  form_id: Nullable<string>;
  form_version: Nullable<number>;
  answers: string; // JSON
  service_key: Nullable<string>;
  preferred_time: Nullable<string>;
  message: Nullable<string>;
  status: string; // unread | read | handled
  assigned_to: Nullable<string>;
  deal_id: Nullable<string>;
  fingerprint: Nullable<string>;
}

export interface PipelinesTable extends Base {
  key: string;
  name: string;
  sort: number;
  active: number;
}

export interface StagesTable extends Base {
  pipeline_id: string;
  name: string;
  color: string;
  sort: number;
  probability: number;
  rotting_days: Nullable<number>;
  outcome: string; // open | won | lost
  required_fields: string; // JSON string[]
}

export interface DealsTable extends Base {
  contact_id: string;
  pipeline_id: string;
  stage_id: string;
  title: string;
  value: number;
  currency: string;
  expected_close: Nullable<string>;
  owner_id: Nullable<string>;
  source_id: Nullable<string>;
  lost_reason_id: Nullable<string>;
  lost_note: Nullable<string>;
  status: string; // open | won | lost
  stage_entered_at: Ts;
  closed_at: Nullable<Ts>;
  rotting_notified_at: Nullable<Ts>;
  custom: string;
}

export interface DealItemsTable extends Base {
  deal_id: string;
  service_id: Nullable<string>;
  description: string;
  qty: number;
  unit_price: number;
  discount: number;
  sort: number;
}

export interface DealStageHistoryTable {
  id: string;
  clinic_id: string;
  deal_id: string;
  pipeline_id: string;
  from_stage_id: Nullable<string>;
  to_stage_id: string;
  user_id: Nullable<string>;
  changed_at: Ts;
  duration_ms: Nullable<number>;
}

export interface ActivitiesTable extends Base {
  contact_id: Nullable<string>;
  deal_id: Nullable<string>;
  user_id: Nullable<string>;
  type: string; // call | whatsapp | email | visit | note | sms | system
  direction: Nullable<string>;
  outcome: Nullable<string>;
  duration_sec: Nullable<number>;
  body: Nullable<string>;
  occurred_at: Ts;
}

export interface TasksTable extends Base {
  title: string;
  description: Nullable<string>;
  assignee_id: Nullable<string>;
  created_by: Nullable<string>;
  due_at: Nullable<Ts>;
  priority: string; // low | normal | high | urgent
  status: string; // open | done | cancelled
  reminder_at: Nullable<Ts>;
  reminded_at: Nullable<Ts>;
  recurrence: Nullable<string>; // JSON { freq, interval }
  contact_id: Nullable<string>;
  deal_id: Nullable<string>;
  completed_at: Nullable<Ts>;
  overdue_notified_at: Def<Nullable<Ts>>;
}

export interface NotificationsTable {
  id: string;
  clinic_id: string;
  user_id: string;
  type: string;
  title: string;
  body: Nullable<string>;
  link: Nullable<string>;
  entity: Nullable<string>;
  entity_id: Nullable<string>;
  read_at: Nullable<Ts>;
  created_at: Ts;
}

export interface FilesTable extends Base {
  entity: string;
  entity_id: string;
  name: string;
  mime: string;
  size: number;
  storage_key: string;
  uploaded_by: Nullable<string>;
}

export interface MessageTemplatesTable extends Base {
  name: string;
  channel: string; // whatsapp | sms | email
  subject: Nullable<string>;
  body: string;
}

export interface MessagesTable extends Base {
  contact_id: Nullable<string>;
  user_id: Nullable<string>;
  channel: string;
  recipient: string;
  subject: Nullable<string>;
  body: string;
  link: Nullable<string>;
  status: string; // draft | sent | cancelled
  sent_at: Nullable<Ts>;
  workflow_run_id: Nullable<string>;
}

export interface AppointmentEventsTable {
  id: string;
  clinic_id: string;
  google_event_id: Nullable<string>;
  booking_id: Nullable<string>;
  contact_id: Nullable<string>;
  service_key: Nullable<string>;
  type: string; // booked | cancelled | completed | no_show
  starts_at: Nullable<Ts>;
  occurred_at: Ts;
  user_id: Nullable<string>;
}

export interface WorkflowsTable extends Base {
  name: string;
  description: Nullable<string>;
  enabled: number;
  trigger_type: string;
  current_version_id: Nullable<string>;
  template_key: Nullable<string>;
}

export interface WorkflowVersionsTable {
  id: string;
  clinic_id: string;
  workflow_id: string;
  number: number;
  definition: string; // JSON WorkflowDefinition
  created_by: Nullable<string>;
  created_at: Ts;
}

export interface WorkflowRunsTable {
  id: string;
  clinic_id: string;
  workflow_id: string;
  version_id: string;
  trigger: string; // JSON event
  contact_id: Nullable<string>;
  deal_id: Nullable<string>;
  status: string; // running | waiting | completed | failed | cancelled
  current_step: Nullable<string>;
  context: string; // JSON
  depth: number;
  dry_run: number;
  dedupe_key: Nullable<string>;
  error: Nullable<string>;
  started_at: Ts;
  finished_at: Nullable<Ts>;
}

export interface WorkflowRunStepsTable {
  id: string;
  clinic_id: string;
  run_id: string;
  step_id: string;
  type: string;
  status: string; // ok | skipped | failed | waiting
  output: Nullable<string>;
  error: Nullable<string>;
  created_at: Ts;
}

export interface DailyAggregatesTable {
  clinic_id: string;
  day: string; // YYYY-MM-DD clinic-local
  metric: string;
  dimension: string;
  value: number;
}

export interface ReportsTable extends Base {
  user_id: Nullable<string>;
  name: string;
  definition: string; // JSON CustomReportDefinition
  shared_roles: string; // JSON string[]
  pinned: number;
}

export interface DashboardsTable {
  id: string;
  clinic_id: string;
  user_id: string;
  layout: string; // JSON widget keys
  updated_at: Ts;
}

export interface ReportSnapshotsTable {
  id: string;
  clinic_id: string;
  report_key: string;
  params: string;
  data: string;
  created_at: Ts;
}

export interface CountersTable {
  clinic_id: string;
  key: string;
  value: number;
}

export interface ContactsFtsTable {
  contact_id: string;
  clinic_id: string;
  body: string;
}

export interface DB {
  clinics: ClinicsTable;
  services: ServicesTable;
  users: UsersTable;
  roles: RolesTable;
  sessions: SessionsTable;
  audit_log: AuditLogTable;
  jobs: JobsTable;
  schedules: SchedulesTable;
  cache_entries: CacheEntriesTable;
  rate_limits: RateLimitsTable;
  contacts: ContactsTable;
  tags: TagsTable;
  contact_tags: ContactTagsTable;
  sources: LookupTable;
  lost_reasons: LookupTable;
  custom_fields: CustomFieldsTable;
  saved_views: SavedViewsTable;
  forms: FormsTable;
  inquiries: InquiriesTable;
  pipelines: PipelinesTable;
  stages: StagesTable;
  deals: DealsTable;
  deal_items: DealItemsTable;
  deal_stage_history: DealStageHistoryTable;
  activities: ActivitiesTable;
  tasks: TasksTable;
  notifications: NotificationsTable;
  files: FilesTable;
  message_templates: MessageTemplatesTable;
  messages: MessagesTable;
  appointment_events: AppointmentEventsTable;
  workflows: WorkflowsTable;
  workflow_versions: WorkflowVersionsTable;
  workflow_runs: WorkflowRunsTable;
  workflow_run_steps: WorkflowRunStepsTable;
  daily_aggregates: DailyAggregatesTable;
  reports: ReportsTable;
  dashboards: DashboardsTable;
  report_snapshots: ReportSnapshotsTable;
  contacts_fts: ContactsFtsTable;
  counters: CountersTable;
}

/** Tables that carry clinic_id (tenant scoped). */
export type TenantTable = Exclude<keyof DB, "clinics" | "schedules" | "cache_entries" | "rate_limits" | "jobs" | "counters">;

// Generated is re-exported so modules don't need to import kysely for row types.
export type { Generated };

/** A row as read from the database (defaults resolved). */
export type Row<T extends keyof DB> = Selectable<DB[T]>;
