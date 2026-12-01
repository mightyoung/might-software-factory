package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Supplier;

/** Dormant, tenant-scoped recovery. No scheduler, runtime grant or gateway adapter is installed. */
final class StudioVideoRevocations {
    private static final int LIMIT = 16;
    private static final String DUE_SQL = """
            select event_id, member_id, source_ref, revoked_epoch, attempts
            from public.studio_video_revocation
            where tenant_id=? and next_attempt_at <= statement_timestamp()
            order by next_attempt_at,event_id limit ?
            """;
    private static final String ACK_SQL = """
            delete from public.studio_video_revocation where tenant_id=? and event_id=?
            """;
    private static final String DEFER_SQL = """
            update public.studio_video_revocation
            set attempts = least(attempts::bigint + 1, 2147483647)::integer,
                next_attempt_at = statement_timestamp()
                    + least(60, 1 << least(attempts, 6)) * interval '1 second'
            where tenant_id=? and event_id=? and attempts=?
            """;

    @FunctionalInterface
    interface RecoverableBroker {
        /**
         * A normal return acknowledges that the gateway has durably fenced this exact tenant/member/source
         * at the given exclusive epoch cutoff and removed (or confirmed absent) all its older peers.
         * Includes work and peer handles surviving app restart. Keep fence monotonic across replay, reject
         * late old allocations, and leave newer epochs and shared ingest untouched. Must be bounded and
         * idempotent; timeout or unknown outcome must throw, not acknowledge. A process-local scan is insufficient.
         */
        void revokeOlderThan(UUID eventId, UUID tenant, UUID member, String sourceRef, long epoch);
    }

    record Result(int seen, int acknowledged, int deferred) {}

    private record Pending(UUID eventId, UUID member, String sourceRef, long epoch, int attempts) {}

    private final DataSource source;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final RecoverableBroker broker;

    StudioVideoRevocations(DataSource source, RecoverableBroker broker) {
        this.source = Objects.requireNonNull(source);
        this.broker = Objects.requireNonNull(broker);
        jdbc = new JdbcTemplate(source);
        transaction = new TransactionTemplate(new JdbcTransactionManager(source));
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        transaction.setTimeout(5);
    }

    // Only for a trusted tenant-scoped worker. At-least-once; concurrent/restarted workers may deliver duplicates.
    Result replayDue(UUID tenant) {
        Objects.requireNonNull(tenant);
        var due = inTenant(tenant, () -> jdbc.query(DUE_SQL, (row, number) -> new Pending(
                row.getObject("event_id", UUID.class), row.getObject("member_id", UUID.class),
                row.getString("source_ref"), row.getLong("revoked_epoch"), row.getInt("attempts")), tenant, LIMIT));

        int acknowledged = 0, deferred = 0;
        for (var event : due) {
            try {
                // No database transaction crosses gateway I/O.
                broker.revokeOlderThan(event.eventId(), tenant, event.member(), event.sourceRef(), event.epoch());
            } catch (RuntimeException unavailable) {
                deferred += inTenant(tenant, () -> jdbc.update(DEFER_SQL, tenant, event.eventId(), event.attempts()));
                continue;
            }
            acknowledged += inTenant(tenant, () -> jdbc.update(ACK_SQL, tenant, event.eventId()));
        }
        return new Result(due.size(), acknowledged, deferred);
    }

    private <T> T inTenant(UUID tenant, Supplier<T> work) {
        if (TransactionSynchronizationManager.isActualTransactionActive()
                || TransactionSynchronizationManager.isSynchronizationActive()
                || TransactionSynchronizationManager.hasResource(source)) throw SessionSensitiveException.unavailable();
        try {
            return Objects.requireNonNull(transaction.execute(status -> {
                var context = tenant.toString();
                if (!context.equals(jdbc.queryForObject("select pg_catalog.set_config('app.tenant_id',?,true)",
                        String.class, context))) throw SessionSensitiveException.unavailable();
                return work.get();
            }));
        } catch (RuntimeException unavailable) {
            throw SessionSensitiveException.unavailable();
        }
    }
}
