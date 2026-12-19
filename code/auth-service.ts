/**
 * Authentication (sessions in the DB, revocable), users and roles.
 * Login lockout: 5 failed attempts lock the account for 15 minutes (plus the IP rate limit on the route).
 */
import { DEFAULT_ROLES, PERMISSION_MODULES, permissionKeys, type PermissionMatrix } from "../../../../shared/permissions";
import type { Me, RoleItem, SessionItem, UserItem, UserPrefs } from "../../../../shared/modules/auth";
import { env } from "../../config/env";
import { clinicId, currentUserId, runWithContext } from "../../core/context";
import { hashPassword, randomToken, sha256, verifyPassword } from "../../core/crypto";
import { nowIso } from "../../core/db/ids";
import { parseJson } from "../../core/db/repo";
import type { EventBus } from "../../core/events";
import { assertCan, type AuthResolver, type AuthState } from "../../core/http/auth";
import { HttpError, forbidden, notFound } from "../../core/http/errors";
import type { Cache } from "../../core/infra/cache";
import type { ClinicService } from "../clinics/service";
import type { RolesRepository, SessionsRepository, UsersRepository } from "./repository";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // sliding 8h
const TOUCH_EVERY_MS = 5 * 60 * 1000;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

const ALL_ACTIONS = ["view", "create", "edit", "delete", "export", "manage"] as const;
const OWNER_PERMISSIONS = Object.fromEntries(PERMISSION_MODULES.map((m) => [m, [...ALL_ACTIONS]])) as PermissionMatrix;

export class AuthService implements AuthResolver {
  constructor(
    private users: UsersRepository,
    private roles: RolesRepository,
    private sessions: SessionsRepository,
    private clinics: ClinicService,
    private cache: Cache,
    private bus: EventBus,
  ) {}

  // ---------- bootstrap ----------

  /** Create default roles and the Owner (from ADMIN_PASSWORD) for a clinic that has no users yet. */
  async ensureOwner(): Promise<void> {
    for (const r of DEFAULT_ROLES) {
      if (!(await this.roles.byKey(r.key))) {
        await this.roles.insert({ key: r.key, name: r.name, system: 1, permissions: JSON.stringify(r.permissions) });
      }
    }
    const { n } = await this.users.count();
    if (Number(n) > 0) return;
    const owner = await this.roles.byKey("owner");
    await this.users.insert({
      username: env.ADMIN_USERNAME.toLowerCase(),
      email: null,
      name: "Owner",
      phone: null,
      password_hash: await hashPassword(env.ADMIN_PASSWORD),
      role_id: owner!.id,
      active: 1,
      prefs: "{}",
      password_changed_at: nowIso(),
    });
  }

  // ---------- sessions ----------

  async login(input: { username?: string; password: string }, meta: { ip?: string; userAgent?: string }) {
    const identifier = input.username?.trim() || env.ADMIN_USERNAME;
    const user = await this.users.byLogin(identifier);
    const fail = async (reason: string) => {
      await this.bus.emit("record.changed", { entity: "session", entityId: user?.id ?? null, action: "login_failed", after: { reason } });
      return new HttpError(401, "Incorrect username or password", undefined, "invalid_credentials");
    };
    if (!user || !user.active) throw await fail("unknown_or_inactive");
    if (user.locked_until && user.locked_until > nowIso()) {
      throw new HttpError(423, "Too many failed attempts. This account is locked for 15 minutes.", undefined, "locked");
    }
    if (!(await verifyPassword(input.password, user.password_hash))) {
      await this.users.recordFailedLogin(user.id, LOCK_MINUTES, MAX_FAILED);
      throw await fail("bad_password");
    }
    await this.users.recordLogin(user.id);

    const token = randomToken(32);
    const csrf = randomToken(24);
    await this.sessions.insert({
      id: sha256(token),
      user_id: user.id,
      csrf_token: csrf,
      expires_at: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
      ip: meta.ip ?? null,
      user_agent: meta.userAgent?.slice(0, 300) ?? null,
    });
    await this.bus.emit("record.changed", { entity: "session", entityId: user.id, action: "login" }, { userId: user.id });
    return { token, maxAgeMs: SESSION_TTL_MS };
  }

  private sessionKey = (id: string) => `sess:${id}`;

  /** AuthResolver: token → auth state (cached briefly; revocation clears the cache). */
  async resolve(token: string): Promise<AuthState | null> {
    const id = sha256(token);
    const state = await this.cache.wrap<AuthState | null>(this.sessionKey(id), 30_000, async () => {
      const s = await this.sessions.byIdUnscoped(id);
      if (!s || s.revoked_at || s.expires_at < nowIso()) return null;
      return runWithContext({ requestId: "auth", clinicId: s.clinic_id, system: true }, async () => {
        const u = await this.users.byId(s.user_id);
        if (!u || !u.active) return null;
        const matrix = u.role_key === "owner" ? OWNER_PERMISSIONS : parseJson<PermissionMatrix>(u.role_permissions, {});
        return {
          sessionId: s.id,
          userId: u.id,
          clinicId: s.clinic_id,
          csrfToken: s.csrf_token,
          permissions: permissionKeys(matrix),
          roleKey: u.role_key,
          lastSeenAt: s.last_seen_at,
        } as AuthState & { lastSeenAt: string };
      });
    });
    if (!state) return null;
    // Sliding expiry, written at most every few minutes.
    const last = (state as AuthState & { lastSeenAt?: string }).lastSeenAt;
    if (!last || Date.now() - Date.parse(last) > TOUCH_EVERY_MS) {
      (state as AuthState & { lastSeenAt?: string }).lastSeenAt = nowIso();
      await this.sessions.touch(id, new Date(Date.now() + SESSION_TTL_MS).toISOString());
      await this.cache.del(this.sessionKey(id));
    }
    return state;
  }

  async logout(sessionId: string) {
    await this.sessions.revoke(sessionId);
    await this.cache.del(this.sessionKey(sessionId));
  }

  async logoutAll(userId: string, exceptSessionId?: string) {
    const ids = await this.sessions.revokeAllForUser(userId, exceptSessionId);
    for (const id of ids) await this.cache.del(this.sessionKey(id));
    return ids.length;
  }

  async listSessions(userId: string, currentSessionId?: string): Promise<SessionItem[]> {
    if (userId !== currentUserId()) assertCan("users.manage");
    return (await this.sessions.forUser(userId)).map((s) => ({
      id: s.id,
      createdAt: s.created_at,
      lastSeenAt: s.last_seen_at,
      expiresAt: s.expires_at,
      ip: s.ip,
      userAgent: s.user_agent,
      current: s.id === currentSessionId,
    }));
  }

  async revokeSession(sessionId: string, userId: string) {
    if (userId !== currentUserId()) assertCan("users.manage");
    if (!(await this.sessions.revoke(sessionId, userId))) throw notFound("Session");
    await this.cache.del(this.sessionKey(sessionId));
  }

  async me(auth: AuthState): Promise<Me> {
    const u = await this.users.byId(auth.userId);
    if (!u) throw new HttpError(401, "Please log in");
    const clinic = await this.clinics.getRow(clinicId());
    return {
      user: { id: u.id, name: u.name, username: u.username, email: u.email, roleKey: u.role_key, roleName: u.role_name },
      permissions: auth.permissions,
      csrfToken: auth.csrfToken,
      clinic: { id: clinic.id, name: clinic.name, timezone: clinic.timezone, currency: clinic.currency },
      prefs: parseJson<UserPrefs>(u.prefs, {}),
    };
  }

  async updatePrefs(userId: string, prefs: UserPrefs) {
    const u = await this.users.byId(userId);
    if (!u) throw notFound("User");
    const merged = { ...parseJson<UserPrefs>(u.prefs, {}), ...prefs };
    await this.users.setPrefs(userId, JSON.stringify(merged));
    return merged;
  }

  async getPrefs(userId: string): Promise<UserPrefs> {
    const u = await this.users.byId(userId);
    return parseJson<UserPrefs>(u?.prefs, {});
  }

  async changePassword(auth: AuthState, currentPassword: string, newPassword: string) {
    const u = await this.users.byId(auth.userId);
    if (!u || !(await verifyPassword(currentPassword, u.password_hash))) {
      throw new HttpError(400, "Current password is incorrect", "currentPassword");
    }
    await this.users.update(u.id, undefined, { password_hash: await hashPassword(newPassword), password_changed_at: nowIso() });
    await this.logoutAll(u.id, auth.sessionId);
    await this.bus.emit("record.changed", { entity: "user", entityId: u.id, action: "password_changed" });
  }

  // ---------- users ----------

  private toUser(u: Awaited<ReturnType<UsersRepository["list"]>>[number]): UserItem {
    return {
      id: u.id,
      name: u.name,
      username: u.username,
      email: u.email,
      phone: u.phone,
      roleId: u.role_id,
      roleName: u.role_name,
      active: !!u.active,
      lastLoginAt: u.last_login_at,
      lockedUntil: u.locked_until && u.locked_until > nowIso() ? u.locked_until : null,
      version: u.version,
    };
  }

  async listUsers(): Promise<UserItem[]> {
    return (await this.users.list()).map((u) => this.toUser(u));
  }

  /** Lightweight list for pickers (assignee, owner); any logged-in user. */
  async listUserOptions() {
    return (await this.users.activeUsers()).map((u) => ({ id: u.id, name: u.name }));
  }

  async createUser(input: { name: string; username?: string; email?: string; phone?: string; roleId: string; password: string }) {
    assertCan("users.manage");
    if (!input.username && !input.email) throw new HttpError(400, "Enter a username or an email", "username");
    if (!(await this.roles.byId(input.roleId))) throw new HttpError(400, "Unknown role", "roleId");
    if (input.username && (await this.users.byLogin(input.username))) throw new HttpError(409, "That username is taken", "username");
    if (input.email && (await this.users.byLogin(input.email))) throw new HttpError(409, "That email is already used", "email");
    const id = await this.users.insert({
      name: input.name,
      username: input.username?.toLowerCase() ?? null,
      email: input.email?.toLowerCase() ?? null,
      phone: input.phone ?? null,
      role_id: input.roleId,
      password_hash: await hashPassword(input.password),
      active: 1,
      prefs: "{}",
      password_changed_at: nowIso(),
    });
    await this.bus.emit("record.changed", { entity: "user", entityId: id, action: "create", after: { name: input.name, roleId: input.roleId } });
    return id;
  }

  async updateUser(id: string, input: { name: string; email?: string; phone?: string; roleId: string; active: boolean; version: number }) {
    assertCan("users.manage");
    const before = await this.users.byId(id);
    if (!before) throw notFound("User");
    const newRole = await this.roles.byId(input.roleId);
    if (!newRole) throw new HttpError(400, "Unknown role", "roleId");
    // Never remove the last active Owner.
    const losingOwner = before.role_key === "owner" && (newRole.key !== "owner" || !input.active);
    if (losingOwner && (await this.users.activeOwners()).length <= 1) {
      throw new HttpError(400, "There must be at least one active Owner.");
    }
    if (input.email && input.email.toLowerCase() !== before.email) {
      const other = await this.users.byLogin(input.email);
      if (other && other.id !== id) throw new HttpError(409, "That email is already used", "email");
    }
    await this.users.update(id, input.version, {
      name: input.name,
      email: input.email?.toLowerCase() ?? null,
      phone: input.phone ?? null,
      role_id: input.roleId,
      active: input.active ? 1 : 0,
    });
    if (!input.active || before.role_id !== input.roleId) await this.logoutAll(id);
    await this.bus.emit("record.changed", {
      entity: "user",
      entityId: id,
      action: "update",
      before: { name: before.name, roleId: before.role_id, active: !!before.active },
      after: { name: input.name, roleId: input.roleId, active: input.active },
    });
  }

  async resetPassword(id: string, password: string) {
    assertCan("users.manage");
    const u = await this.users.byId(id);
    if (!u) throw notFound("User");
    await this.users.update(id, undefined, { password_hash: await hashPassword(password), failed_logins: 0, locked_until: null, password_changed_at: nowIso() });
    await this.logoutAll(id);
    await this.bus.emit("record.changed", { entity: "user", entityId: id, action: "password_reset" });
  }

  // ---------- roles ----------

  async listRoles(): Promise<RoleItem[]> {
    return (await this.roles.list()).map((r) => ({
      id: r.id,
      key: r.key,
      name: r.name,
      system: !!r.system,
      permissions: r.key === "owner" ? OWNER_PERMISSIONS : parseJson<PermissionMatrix>(r.permissions, {}),
      userCount: Number(r.user_count ?? 0),
      version: r.version,
    }));
  }

  async createRole(input: { name: string; permissions: PermissionMatrix }) {
    assertCan("users.manage");
    const key = `custom-${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30)}-${Date.now().toString(36)}`;
    const id = await this.roles.insert({ key, name: input.name, system: 0, permissions: JSON.stringify(input.permissions) });
    await this.bus.emit("record.changed", { entity: "role", entityId: id, action: "create", after: input });
    return id;
  }

  async updateRole(id: string, input: { name: string; permissions: PermissionMatrix; version?: number }) {
    assertCan("users.manage");
    const before = await this.roles.byId(id);
    if (!before) throw notFound("Role");
    if (before.key === "owner") throw forbidden("The Owner role always has every permission.");
    await this.roles.update(id, input.version, { name: input.name, permissions: JSON.stringify(input.permissions) });
    await this.cache.delPrefix("sess:");
    await this.bus.emit("record.changed", {
      entity: "role",
      entityId: id,
      action: "update",
      before: { name: before.name, permissions: parseJson(before.permissions, {}) },
      after: input,
    });
  }

  async deleteRole(id: string) {
    assertCan("users.manage");
    const role = (await this.listRoles()).find((r) => r.id === id);
    if (!role) throw notFound("Role");
    if (role.system) throw new HttpError(400, "Built-in roles can't be deleted.");
    if (role.userCount > 0) throw new HttpError(400, "Move this role's users to another role first.");
    await this.roles.remove(id);
    await this.bus.emit("record.changed", { entity: "role", entityId: id, action: "delete", before: role });
  }
}
