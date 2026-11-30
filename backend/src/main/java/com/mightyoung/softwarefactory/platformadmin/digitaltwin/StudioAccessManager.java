package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.HumanSessionAuthorityTransaction;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.springframework.jdbc.datasource.DataSourceUtils;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.Objects;

/** Requires an explicit tenant membership assignment; no fallback to publishing, Player or general roles. */
final class StudioAccessManager implements StudioAccessChanges.ManagerCheck {
    static final String MANAGER_SQL = """
            select exists(select 1 from public.studio_access_manager a
              join public.tenant_member m on m.tenant_id=a.tenant_id and m.id=a.member_id
             where a.tenant_id=? and a.member_id=? and m.status='ACTIVE')
            """;

    private final HumanSessionAuthorityTransaction boundaries;

    StudioAccessManager(HumanSessionAuthorityTransaction boundaries) {
        this.boundaries = Objects.requireNonNull(boundaries);
    }

    @Override
    public void requireManager(HumanSessionAuthorityTransaction.WriteScope scope,
                               HumanSessionAuthorityTransaction.GuardedBoundary proof, DataSource source, Connection connection) {
        var context = scope.request().context();
        if (scope.guard() != HumanSessionAuthorityTransaction.Guard.GLOBAL_SECURITY
                || !scope.declaredTenants().equals(List.of(context.tenantId()))) throw SessionSensitiveException.unavailable();
        boundaries.requireGuarded(scope, proof, source, connection);
        boolean granted;
        try (var statement = connection.prepareStatement(MANAGER_SQL)) {
            DataSourceUtils.applyTransactionTimeout(statement, source);
            statement.setObject(1, context.tenantId());
            statement.setObject(2, context.memberId());
            try (var rows = statement.executeQuery()) {
                if (!rows.next() || !(rows.getObject(1) instanceof Boolean result) || rows.next())
                    throw SessionSensitiveException.unavailable();
                granted = result;
            }
        } catch (SQLException failure) {
            throw SessionSensitiveException.unavailable();
        }
        boundaries.requireGuarded(scope, proof, source, connection);
        if (!granted) throw new StudioPublicationPolicy.Forbidden();
    }
}
