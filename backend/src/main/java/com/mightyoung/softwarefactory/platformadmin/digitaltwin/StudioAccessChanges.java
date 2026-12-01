package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.CurrentHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentTenantContext;
import com.mightyoung.softwarefactory.identity.HumanSessionAuthorityTransaction;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.springframework.jdbc.datasource.ConnectionHolder;
import org.springframework.jdbc.datasource.DataSourceUtils;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

import static com.mightyoung.softwarefactory.identity.SessionSensitiveContracts.Enforcement.ENFORCING;
import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPublicationPolicy.Forbidden;

/** Dormant: no production manager enrollment, bean registration or transport entry point. */
final class StudioAccessChanges {
    static final String ACTIVE_MEMBER_SQL = """
            select exists(select 1 from public.tenant_member where tenant_id=? and id=? and status='ACTIVE')
            """;
    static final String GRANT_PUBLISH_SQL = """
            insert into public.studio_tenant_scene_admin(tenant_id,member_id) values(?,?)
            on conflict (tenant_id,member_id) do nothing
            """;
    static final String REVOKE_PUBLISH_SQL = """
            delete from public.studio_tenant_scene_admin where tenant_id=? and member_id=?
            """;
    static final String GRANT_READ_SQL = """
            insert into public.studio_screen_player_reader(tenant_id,screen_key,member_id) values(?,?,?)
            on conflict (tenant_id,screen_key,member_id) do nothing
            """;
    static final String REVOKE_READ_SQL = """
            delete from public.studio_screen_player_reader where tenant_id=? and screen_key=? and member_id=?
            """;
    static final String ADVANCE_EPOCH_SQL = """
            update public.tenant_member set auth_epoch=auth_epoch+1 where tenant_id=? and id=?
            """;
    private static final String REVOKE_SOURCE_SQL = """
            delete from public.studio_video_source_reader where tenant_id=? and source_ref=? and member_id=?
            """;
    private static final String ADVANCE_SOURCE_REVOKE_EPOCH_SQL = ADVANCE_EPOCH_SQL.stripTrailing() + " returning auth_epoch";
    private static final String QUEUE_SOURCE_REVOCATION_SQL = """
            insert into public.studio_video_revocation(tenant_id,event_id,member_id,source_ref,revoked_epoch)
                values(?,?,?,?,?)
            """;
    private static final String SOURCE_REVOKED_AUDIT_SQL = """
            insert into public.audit_event(tenant_id,id,actor_id,action,resource_type,resource_id,result,
                  diff_redacted,trace_id,policy_version,occurred_at)
             values(?,?,?,'studio.access.revoke_video_source','studio_access',?,'SUCCESS',
                  jsonb_build_object('sourceRef',cast(? as text),'memberEpoch',cast(? as bigint)),?,'studio-access-v1',?)
            """;
    static final String AUDIT_SQL = """
            insert into public.audit_event(tenant_id,id,actor_id,action,resource_type,resource_id,result,
                  diff_redacted,trace_id,policy_version,occurred_at)
             values(?,?,?,?,'studio_access',?,'SUCCESS',
                  jsonb_strip_nulls(jsonb_build_object('screenKey',cast(? as text))),?,'studio-access-v1',?)
            """;

    static final String REGISTER_SCREEN_SQL = """
            insert into public.studio_screen(tenant_id,screen_key) values(?,?)
            on conflict (tenant_id,screen_key) do nothing
            """;
    static final String RETIRE_SCREEN_SQL = """
            update public.studio_screen set retired_at=? where tenant_id=? and screen_key=? and retired_at is null
            """;
    static final String KNOWN_SCREEN_SQL = """
            select exists(select 1 from public.studio_screen where tenant_id=? and screen_key=?)
            """;
    static final String SCREEN_AUDIT_SQL = """
            insert into public.audit_event(tenant_id,id,actor_id,action,resource_type,resource_id,result,
                  diff_redacted,trace_id,policy_version,occurred_at)
             values(?,?,?,?,'studio_screen',?,'SUCCESS',
                  jsonb_build_object('screenKey',cast(? as text)),?,'studio-access-v1',?)
            """;

    enum ScreenAction {
        REGISTER("studio.screen.register"), RETIRE("studio.screen.retire");
        private final String auditCode;
        ScreenAction(String auditCode) { this.auditCode = auditCode; }
    }

    enum Action {
        GRANT_PUBLISH(true, false, GRANT_PUBLISH_SQL, "studio.access.grant_publish"),
        REVOKE_PUBLISH(false, false, REVOKE_PUBLISH_SQL, "studio.access.revoke_publish"),
        GRANT_READ(true, true, GRANT_READ_SQL, "studio.access.grant_read"),
        REVOKE_READ(false, true, REVOKE_READ_SQL, "studio.access.revoke_read");

        private final boolean grant;
        private final boolean screenScoped;
        private final String sql;
        private final String auditCode;

        Action(boolean grant, boolean screenScoped, String sql, String auditCode) {
            this.grant = grant;
            this.screenScoped = screenScoped;
            this.sql = sql;
            this.auditCode = auditCode;
        }
    }

    record Change(UUID memberId, String screenKey, Action action, UUID traceId) {
        Change {
            Objects.requireNonNull(memberId);
            Objects.requireNonNull(action);
            Objects.requireNonNull(traceId);
            if (action.screenScoped != (screenKey != null)) throw new IllegalArgumentException("Invalid Studio access target");
        }
    }

    /** Must assert the separate access-management capability in this same callback and connection.
     * This port has no default, no caller-provided flag and no use of the publish/read grants.
     */
    interface ManagerCheck {
        void requireManager(HumanSessionAuthorityTransaction.WriteScope scope,
                            HumanSessionAuthorityTransaction.GuardedBoundary boundary, DataSource source, Connection connection);
    }

    private final DataSource source;
    private final HumanSessionAuthorityTransaction boundaries;
    private final CurrentHumanSessionAuthority human;
    private final ManagerCheck manager;

    StudioAccessChanges(DataSource source, HumanSessionAuthorityTransaction boundaries,
                        CurrentHumanSessionAuthority human, ManagerCheck manager) {
        this.source = Objects.requireNonNull(source);
        this.boundaries = Objects.requireNonNull(boundaries);
        this.human = Objects.requireNonNull(human);
        this.manager = Objects.requireNonNull(manager);
    }

    /** A change, the target member's epoch and its success audit always commit or roll back together. */
    boolean apply(HumanSessionAuthorityTransaction.WriteScope scope,
                  HumanSessionAuthorityTransaction.GuardedBoundary proof, Change change) {
        return managed(scope, proof, (context, connection, time, sameBoundary) -> {
            var tenant = context.tenantId();
            var action = change.action();
            var member = change.memberId();
            var key = change.screenKey();
            if (action.screenScoped) new StudioPublicationPolicy.Target(tenant, key);
            if (action.grant) {
                boolean activeMember = exists(connection, ACTIVE_MEMBER_SQL, tenant, member);
                sameBoundary.run();
                if (!activeMember) throw new Forbidden();
                if (action.screenScoped) {
                    boolean activeScreen = exists(connection, StudioScopedAuthorization.ACTIVE_SCREEN_SQL, tenant, key);
                    sameBoundary.run();
                    if (!activeScreen) throw new Forbidden();
                }
            }

            int rows = action.screenScoped ? update(connection, action.sql, tenant, key, member)
                    : update(connection, action.sql, tenant, member);
            sameBoundary.run();
            if (rows == 0) return false; // Only an actual mutation advances the epoch and writes a success audit.
            requireOne(rows);
            requireOne(update(connection, ADVANCE_EPOCH_SQL, tenant, member));
            sameBoundary.run();
            requireOne(update(connection, AUDIT_SQL, tenant, UUID.randomUUID(), context.actorId(), action.auditCode,
                    member, key, change.traceId().toString(), time.atOffset(ZoneOffset.UTC)));
            sameBoundary.run();
            return true;
        });
    }

    /** Internal and manager-only. Grant, epoch, audit and pending replay commit together. */
    boolean revokeVideoSource(HumanSessionAuthorityTransaction.WriteScope scope,
                              HumanSessionAuthorityTransaction.GuardedBoundary proof,
                              UUID member, String sourceRef, UUID traceId, StudioPlaybackSessions playback) {
        return managed(scope, proof, (context, connection, time, sameBoundary) -> {
            Objects.requireNonNull(member);
            Objects.requireNonNull(traceId);
            Objects.requireNonNull(playback);
            if (sourceRef == null || !sourceRef.matches("vid_[0-9a-f]{32}"))
                throw new IllegalArgumentException("Invalid Studio video source reference");
            if (!TransactionSynchronizationManager.isSynchronizationActive()) throw SessionSensitiveException.unavailable();
            var tenant = context.tenantId();
            int rows = update(connection, REVOKE_SOURCE_SQL, tenant, sourceRef, member);
            sameBoundary.run();
            if (rows == 0) return false;
            requireOne(rows);
            long epoch = advanceSourceRevocationEpoch(connection, tenant, member);
            sameBoundary.run();
            var eventId = UUID.randomUUID();
            requireOne(update(connection, SOURCE_REVOKED_AUDIT_SQL, tenant, eventId, context.actorId(),
                    member, sourceRef, epoch, traceId.toString(), time.atOffset(ZoneOffset.UTC)));
            sameBoundary.run();
            requireOne(update(connection, QUEUE_SOURCE_REVOCATION_SQL, tenant, eventId, member, sourceRef, epoch));
            sameBoundary.run();
            // This local fast path cannot acknowledge recovery of surviving gateway peers.
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override public void afterCommit() {
                    playback.sourceGrantRevoked(tenant, member, sourceRef, epoch);
                }
            });
            return true;
        });
    }

    private long advanceSourceRevocationEpoch(Connection connection, UUID tenant, UUID member) throws SQLException {
        try (var statement = prepare(connection, ADVANCE_SOURCE_REVOKE_EPOCH_SQL, tenant, member);
             var rows = statement.executeQuery()) {
            if (!rows.next()) throw SessionSensitiveException.unavailable();
            long epoch = rows.getLong(1);
            if (rows.wasNull() || epoch < 1 || rows.next()) throw SessionSensitiveException.unavailable();
            return epoch;
        }
    }

    /** Retirement keeps the key and historical grants; fresh Player and publication checks deny the inactive screen. */
    boolean changeScreen(HumanSessionAuthorityTransaction.WriteScope scope,
                         HumanSessionAuthorityTransaction.GuardedBoundary proof,
                         String screenKey, ScreenAction action, UUID traceId) {
        return managed(scope, proof, (context, connection, time, sameBoundary) -> {
            Objects.requireNonNull(action);
            Objects.requireNonNull(traceId);
            var tenant = context.tenantId();
            new StudioPublicationPolicy.Target(tenant, screenKey);
            var timestamp = time.atOffset(ZoneOffset.UTC);
            int rows = action == ScreenAction.REGISTER ? update(connection, REGISTER_SCREEN_SQL, tenant, screenKey)
                    : update(connection, RETIRE_SCREEN_SQL, timestamp, tenant, screenKey);
            sameBoundary.run();
            if (rows == 0) {
                // Active duplicate registration or already retired: no-op. A retired key never becomes active again.
                String expected = action == ScreenAction.REGISTER ? StudioScopedAuthorization.ACTIVE_SCREEN_SQL : KNOWN_SCREEN_SQL;
                boolean idempotent = exists(connection, expected, tenant, screenKey);
                sameBoundary.run();
                if (!idempotent) throw new Forbidden();
                return false;
            }
            requireOne(rows);
            // Stable audit identity only. The authoritative identity remains the tenant + screen key.
            UUID auditResource = screenAuditId(tenant, screenKey);
            requireOne(update(connection, SCREEN_AUDIT_SQL, tenant, UUID.randomUUID(), context.actorId(), action.auditCode,
                    auditResource, screenKey, traceId.toString(), timestamp));
            sameBoundary.run();
            return true;
        });
    }

    static UUID screenAuditId(UUID tenant, String screenKey) {
        return UUID.nameUUIDFromBytes(("studio-screen:" + tenant + ":" + screenKey).getBytes(StandardCharsets.UTF_8));
    }

    @FunctionalInterface
    private interface ManagedWork {
        boolean run(CurrentTenantContext context, Connection connection, Instant time, Runnable sameBoundary) throws SQLException;
    }

    private boolean managed(HumanSessionAuthorityTransaction.WriteScope scope,
                            HumanSessionAuthorityTransaction.GuardedBoundary proof, ManagedWork work) {
        if (!(TransactionSynchronizationManager.getResource(source) instanceof ConnectionHolder holder)
                || !holder.isSynchronizedWithTransaction() || holder.isRollbackOnly()) throw SessionSensitiveException.unavailable();
        try {
            var context = scope.request().context();
            var tenant = context.tenantId();
            if (scope.guard() != HumanSessionAuthorityTransaction.Guard.GLOBAL_SECURITY
                    || !scope.declaredTenants().equals(List.of(tenant))) throw SessionSensitiveException.unavailable();
            var connection = holder.getConnection();
            boundaries.requireGuarded(scope, proof, source, connection);
            var checked = human.requireGuardedCheckedCurrent(scope, proof);
            if (checked == null || checked.enforcement() != ENFORCING) throw SessionSensitiveException.unavailable();
            var time = checked.observedAt(scope, proof);
            if (time == null) throw SessionSensitiveException.unavailable();

            Runnable sameBoundary = () -> {
                if (TransactionSynchronizationManager.getResource(source) != holder || holder.getConnection() != connection
                        || holder.isRollbackOnly() || !time.equals(checked.observedAt(scope, proof)))
                    throw SessionSensitiveException.unavailable();
                boundaries.requireGuarded(scope, proof, source, connection);
            };
            sameBoundary.run();
            manager.requireManager(scope, proof, source, connection);
            sameBoundary.run();

            return work.run(context, connection, time, sameBoundary);
        } catch (Forbidden | SessionSensitiveException | IllegalArgumentException failure) {
            holder.setRollbackOnly();
            throw failure;
        } catch (SQLException | RuntimeException failure) {
            holder.setRollbackOnly();
            throw SessionSensitiveException.unavailable();
        } catch (Error failure) {
            holder.setRollbackOnly();
            throw failure;
        }
    }

    private static void requireOne(int rows) {
        if (rows != 1) throw SessionSensitiveException.unavailable();
    }

    private boolean exists(Connection connection, String sql, Object... inputs) throws SQLException {
        try (var statement = prepare(connection, sql, inputs); var rows = statement.executeQuery()) {
            if (!rows.next() || !(rows.getObject(1) instanceof Boolean exists) || rows.next())
                throw SessionSensitiveException.unavailable();
            return exists;
        }
    }

    private int update(Connection connection, String sql, Object... inputs) throws SQLException {
        try (var statement = prepare(connection, sql, inputs)) {
            return statement.executeUpdate();
        }
    }

    private PreparedStatement prepare(Connection connection, String sql, Object... inputs) throws SQLException {
        var statement = connection.prepareStatement(sql);
        try {
            DataSourceUtils.applyTransactionTimeout(statement, source);
            for (int i = 0; i < inputs.length; i++) statement.setObject(i + 1, inputs[i]);
            return statement;
        } catch (SQLException | RuntimeException | Error failure) {
            try { statement.close(); } catch (SQLException closeFailure) { failure.addSuppressed(closeFailure); }
            throw failure;
        }
    }
}
