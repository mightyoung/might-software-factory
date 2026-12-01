package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.CapturedHumanRequest;
import com.mightyoung.softwarefactory.identity.CurrentHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.HumanSessionAuthorityTransaction;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.springframework.jdbc.datasource.ConnectionHolder;
import org.springframework.jdbc.datasource.DataSourceUtils;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.TransactionException;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;
import java.sql.SQLException;
import java.util.Objects;
import java.util.Optional;
import java.util.function.BiFunction;

/** Owns the read-only transaction for a published Player snapshot. No HTTP wiring. */
public final class StudioPlayerReads {
    private final DataSource source;
    private final HumanSessionAuthorityTransaction boundaries;
    private final StudioPublishedVersions versions;
    private final TransactionTemplate transaction;

    StudioPlayerReads(DataSource source, HumanSessionAuthorityTransaction boundaries, CurrentHumanSessionAuthority human) {
        this.source = Objects.requireNonNull(source);
        this.boundaries = Objects.requireNonNull(boundaries);
        versions = new StudioPublishedVersions(source, boundaries, new StudioScopedAuthorization(source, boundaries, human));
        transaction = new TransactionTemplate(new JdbcTransactionManager(source));
        transaction.setReadOnly(true);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        transaction.setTimeout(10);
    }

    public Optional<StudioPlayerPublication.Published> read(CapturedHumanRequest request, String screenKey, Long version) {
        return inRead(request, screenKey, (target, proof) -> versions.read(request, proof, target, version));
    }

    // Dormant until the media-session boundary is wired. Never resolves "latest" or returns a locator.
    Optional<String> readSceneVideoSource(CapturedHumanRequest request, String screenKey, long version) {
        return inRead(request, screenKey, (target, proof) -> versions.sceneVideoSource(request, proof, target, version));
    }

    private <T> T inRead(CapturedHumanRequest request, String screenKey,
                         BiFunction<StudioPublicationPolicy.Target, HumanSessionAuthorityTransaction.ReadBoundary, T> work) {
        if (TransactionSynchronizationManager.isActualTransactionActive()
                || TransactionSynchronizationManager.isSynchronizationActive()
                || TransactionSynchronizationManager.hasResource(source)) throw SessionSensitiveException.unavailable();
        Objects.requireNonNull(request).requireCurrent();
        var tenant = request.context().tenantId();
        var target = new StudioPublicationPolicy.Target(tenant, screenKey);
        try {
            return Objects.requireNonNull(transaction.execute(status -> {
                bindTenant(tenant.toString());
                // The existing same-connection proof rechecks RLS, isolation, read-only mode and current session.
                return boundaries.withRead(request, proof -> work.apply(target, proof));
            }));
        } catch (TransactionException failure) {
            throw SessionSensitiveException.unavailable();
        }
    }

    private void bindTenant(String tenant) {
        if (!(TransactionSynchronizationManager.getResource(source) instanceof ConnectionHolder holder)
                || !holder.isSynchronizedWithTransaction() || holder.isRollbackOnly()) throw SessionSensitiveException.unavailable();
        String sql = "select pg_catalog.set_config('app.tenant_id', ?, true)";
        try (var statement = holder.getConnection().prepareStatement(sql)) {
            DataSourceUtils.applyTransactionTimeout(statement, source);
            statement.setString(1, tenant);
            try (var rows = statement.executeQuery()) {
                if (!rows.next() || !tenant.equals(rows.getString(1)) || rows.next()) throw SessionSensitiveException.unavailable();
            }
        } catch (SQLException failure) {
            throw SessionSensitiveException.unavailable();
        }
    }
}
