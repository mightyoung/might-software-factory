package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.CapturedHumanRequest;
import com.mightyoung.softwarefactory.identity.CheckedHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentTenantContext;
import com.mightyoung.softwarefactory.identity.HumanSessionAuthorityTransaction;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.springframework.jdbc.datasource.ConnectionHolder;
import org.springframework.jdbc.datasource.DataSourceUtils;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Instant;
import java.util.Objects;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Supplier;

import static com.mightyoung.softwarefactory.identity.SessionSensitiveContracts.Enforcement.ENFORCING;
import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPublicationPolicy.Forbidden;
import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPublicationPolicy.Target;

/** Checks a Studio capability on the caller's pinned transaction, never creating a session or connection. */
final class StudioScopedAuthorization {
    static final String PUBLISH_SQL = """
            select exists(select 1 from public.studio_tenant_scene_admin
             where tenant_id=? and member_id=?)
            """;
    static final String ACTIVE_SCREEN_SQL = """
            select exists(select 1 from public.studio_screen
             where tenant_id=? and screen_key=? and retired_at is null)
            """;
    static final String READ_SQL = """
            select exists(select 1 from public.studio_screen_player_reader r
              join public.studio_screen s on s.tenant_id=r.tenant_id and s.screen_key=r.screen_key
             where r.tenant_id=? and r.member_id=? and r.screen_key=? and s.retired_at is null)
            """;

    private final DataSource source;
    private final HumanSessionAuthorityTransaction callers;
    private final CurrentHumanSessionAuthority human;

    StudioScopedAuthorization(DataSource source, HumanSessionAuthorityTransaction callers, CurrentHumanSessionAuthority human) {
        this.source = Objects.requireNonNull(source);
        this.callers = Objects.requireNonNull(callers);
        this.human = Objects.requireNonNull(human);
    }

    void requirePublish(HumanSessionAuthorityTransaction.WriteScope scope,
                        HumanSessionAuthorityTransaction.GuardedBoundary boundary, Target target) {
        if (scope.guard() != HumanSessionAuthorityTransaction.Guard.FINDING_COMMAND)
            throw SessionSensitiveException.unavailable();
        verify(scope.request(), target,
                connection -> callers.requireGuarded(scope, boundary, source, connection),
                () -> human.requireGuardedCheckedCurrent(scope, boundary),
                checked -> checked.observedAt(scope, boundary), true);
    }

    void requireRead(CapturedHumanRequest request, HumanSessionAuthorityTransaction.ReadBoundary boundary, Target target) {
        verify(request, target,
                connection -> callers.requireRead(request, boundary, source, connection),
                () -> human.requireReadCheckedCurrent(request, boundary),
                checked -> checked.observedAt(request, boundary), false);
    }

    private void verify(CapturedHumanRequest request, Target target, Consumer<Connection> boundary,
                        Supplier<CheckedHumanSessionAuthority> session, Function<CheckedHumanSessionAuthority, Instant> time,
                        boolean publish) {
        if (!(TransactionSynchronizationManager.getResource(source) instanceof ConnectionHolder holder)
                || !holder.isSynchronizedWithTransaction() || holder.isRollbackOnly())
            throw SessionSensitiveException.unavailable();
        try {
            CurrentTenantContext context = request.context(); // validates the captured request
            if (target == null || !context.tenantId().equals(target.tenantId())) throw new Forbidden();
            Connection connection = holder.getConnection();
            boundary.accept(connection);
            var checked = session.get();
            if (checked == null || checked.enforcement() != ENFORCING) throw SessionSensitiveException.unavailable();
            Instant observedAt = time.apply(checked);
            if (observedAt == null) throw SessionSensitiveException.unavailable();

            Runnable recheck = () -> {
                if (TransactionSynchronizationManager.getResource(source) != holder || holder.getConnection() != connection
                        || holder.isRollbackOnly() || !observedAt.equals(time.apply(checked)))
                    throw SessionSensitiveException.unavailable();
                boundary.accept(connection); // validates the physical connection and callback owner
            };
            recheck.run();
            if (publish) {
                // Do not touch the screen registry for a caller without a scoped publication grant.
                boolean granted = exists(connection, PUBLISH_SQL, context.tenantId(), context.memberId());
                recheck.run();
                if (!granted) throw new Forbidden();
                boolean active = exists(connection, ACTIVE_SCREEN_SQL, context.tenantId(), target.screenKey());
                recheck.run();
                if (!active) throw new Forbidden();
            } else {
                boolean granted = exists(connection, READ_SQL, context.tenantId(), context.memberId(), target.screenKey());
                recheck.run();
                if (!granted) throw new Forbidden();
            }
        } catch (SessionSensitiveException | Forbidden failure) {
            holder.setRollbackOnly();
            throw failure;
        } catch (RuntimeException | SQLException failure) {
            holder.setRollbackOnly();
            throw SessionSensitiveException.unavailable();
        } catch (Error failure) {
            holder.setRollbackOnly();
            throw failure;
        }
    }

    private boolean exists(Connection connection, String sql, Object... parameters) throws SQLException {
        try (var statement = connection.prepareStatement(sql)) {
            DataSourceUtils.applyTransactionTimeout(statement, source);
            for (int i = 0; i < parameters.length; i++) statement.setObject(i + 1, parameters[i]);
            try (var rows = statement.executeQuery()) {
                if (!rows.next() || !(rows.getObject(1) instanceof Boolean granted) || rows.next())
                    throw SessionSensitiveException.unavailable();
                return granted;
            }
        }
    }
}
