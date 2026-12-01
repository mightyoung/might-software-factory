package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Supplier;

/** Dormant broker-owned inventory. No network adapter, runtime credentials, route or sweep is installed. */
final class StudioVideoPeers implements StudioVideoRevocations.RecoverableBroker {
    private static final int MAX_SCOPE_PEERS = 16;
    private static final int MAX_SDP_BYTES = 65536;
    private static final String ENSURE_SCOPE = """
            insert into public.studio_video_peer_fence(tenant_id,member_id,source_ref) values(?,?,?)
            on conflict (tenant_id,member_id,source_ref) do nothing
            """;
    private static final String READ_LOCKED_FENCE = """
            select cutoff_epoch from public.studio_video_peer_fence
            where tenant_id=? and member_id=? and source_ref=? for update
            """;
    private static final String COUNT_SCOPE = """
            select count(*) from public.studio_video_peer where tenant_id=? and member_id=? and source_ref=?
            """;
    private static final String RESERVE = """
            insert into public.studio_video_peer(tenant_id,peer_id,member_id,source_ref,member_epoch,expires_at)
            select ?,?,?,?,?, deadline from (select cast(? as timestamptz) deadline) input
            where deadline > statement_timestamp()
              and deadline <= statement_timestamp() + interval '30 seconds'
            """;
    private static final String USABLE = """
            select exists(select 1 from public.studio_video_peer
                where tenant_id=? and peer_id=? and not closing and expires_at > statement_timestamp())
            """;
    private static final String ADVANCE_FENCE = """
            insert into public.studio_video_peer_fence as fence(tenant_id,member_id,source_ref,cutoff_epoch)
            values(?,?,?,?) on conflict (tenant_id,member_id,source_ref) do update
            set cutoff_epoch=greatest(fence.cutoff_epoch,excluded.cutoff_epoch) returning cutoff_epoch
            """;
    private static final String MARK_OLDER = """
            update public.studio_video_peer set closing=true
            where tenant_id=? and member_id=? and source_ref=? and member_epoch<? returning peer_id
            """;
    private static final String MARK_EXPIRED_OR_CLOSING = """
            update public.studio_video_peer set closing=true
            where tenant_id=? and member_id=? and source_ref=? and (closing or expires_at <= statement_timestamp())
            returning peer_id
            """;
    private static final String MARK_ONE = """
            update public.studio_video_peer set closing=true where tenant_id=? and peer_id=? returning peer_id
            """;
    private static final String FORGET_CLOSED = """
            delete from public.studio_video_peer where tenant_id=? and peer_id=? and closing
            """;

    record Scope(UUID tenant, UUID member, String sourceRef) {
        Scope {
            Objects.requireNonNull(tenant);
            Objects.requireNonNull(member);
            if (sourceRef == null || !sourceRef.matches("vid_[0-9a-f]{32}"))
                throw new IllegalArgumentException("Invalid Studio video source reference");
        }
    }

    record Allocation(UUID peerId, Scope scope, long epoch, Instant deadline) {}
    record Opened(UUID peerId, String answer) {
        @Override public String toString() { return "StudioVideoPeer[REDACTED]"; }
    }

    interface Transport {
        /** Gateway owns the idempotent key and enforces the absolute deadline without this process.
         * Never create or return a playable session for a key durably closed earlier, even with a late
         * in-flight negotiation. Unknown outcomes must remain reachable by the original key. */
        String open(Allocation allocation, String offer);

        /** Idempotent per key. Success includes persisting rejection of a later open for this exact key,
         * and closing it or confirming it absent. Must not close shared ingest. */
        void close(UUID tenant, UUID peerId);
    }

    private final DataSource source;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final Transport transport;

    StudioVideoPeers(DataSource source, Transport transport) {
        this.source = Objects.requireNonNull(source);
        this.transport = Objects.requireNonNull(transport);
        jdbc = new JdbcTemplate(source);
        transaction = new TransactionTemplate(new JdbcTransactionManager(source));
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        transaction.setTimeout(5);
    }

    /** Internal only. Scope, epoch and deadline must come from a fresh, verified Player authorization. */
    Optional<Opened> open(Scope scope, long epoch, Instant deadline, String offer) {
        Objects.requireNonNull(scope);
        if (epoch < 0 || deadline == null || !validSdp(offer)) throw new IllegalArgumentException("Invalid video allocation");
        var allocation = new Allocation(UUID.randomUUID(), scope, epoch, deadline);
        boolean reserved = inTenant(scope.tenant(), () -> {
            jdbc.update(ENSURE_SCOPE, scope.tenant(), scope.member(), scope.sourceRef());
            var cutoff = jdbc.queryForObject(READ_LOCKED_FENCE, Long.class, scope.tenant(), scope.member(), scope.sourceRef());
            if (cutoff == null || epoch < cutoff) return false;
            var count = jdbc.queryForObject(COUNT_SCOPE, Long.class, scope.tenant(), scope.member(), scope.sourceRef());
            if (count == null || count >= MAX_SCOPE_PEERS) throw SessionSensitiveException.unavailable();
            return jdbc.update(RESERVE, scope.tenant(), allocation.peerId(), scope.member(), scope.sourceRef(),
                    epoch, deadline.atOffset(ZoneOffset.UTC)) == 1;
        });
        if (!reserved) return Optional.empty();
        String answer;
        boolean usable;
        try {
            answer = transport.open(allocation, offer);
            if (!validSdp(answer)) throw SessionSensitiveException.unavailable();
            usable = inTenant(scope.tenant(), () -> Boolean.TRUE.equals(jdbc.queryForObject(
                    USABLE, Boolean.class, scope.tenant(), allocation.peerId())));
        } catch (RuntimeException uncertain) {
            try {
                close(scope.tenant(), allocation.peerId());
            } catch (RuntimeException retryLater) {
                // Reservation remains recoverable. Never expose a possibly orphaned answer.
            }
            throw SessionSensitiveException.unavailable();
        }
        if (usable) return Optional.of(new Opened(allocation.peerId(), answer));
        close(scope.tenant(), allocation.peerId());
        return Optional.empty();
    }

    @Override public void revokeOlderThan(UUID eventId, UUID tenant, UUID member, String sourceRef, long cutoff) {
        Objects.requireNonNull(eventId);
        if (cutoff < 1) throw new IllegalArgumentException("Invalid revocation cutoff");
        var scope = new Scope(tenant, member, sourceRef);
        var marked = inTenant(tenant, () -> {
            var effective = Objects.requireNonNull(jdbc.queryForObject(ADVANCE_FENCE, Long.class,
                    scope.tenant(), scope.member(), scope.sourceRef(), cutoff));
            return jdbc.queryForList(MARK_OLDER, UUID.class, scope.tenant(), scope.member(), scope.sourceRef(), effective);
        });
        closeMarked(tenant, marked);
    }

    int expire(Scope scope) {
        Objects.requireNonNull(scope);
        var marked = inTenant(scope.tenant(), () -> jdbc.queryForList(MARK_EXPIRED_OR_CLOSING, UUID.class,
                scope.tenant(), scope.member(), scope.sourceRef()));
        return closeMarked(scope.tenant(), marked);
    }

    void close(UUID tenant, UUID peerId) {
        Objects.requireNonNull(tenant);
        Objects.requireNonNull(peerId);
        closeMarked(tenant, inTenant(tenant, () -> jdbc.queryForList(MARK_ONE, UUID.class, tenant, peerId)));
    }

    private int closeMarked(UUID tenant, List<UUID> marked) {
        boolean failed = false;
        int acknowledged = 0;
        for (var peerId : marked) {
            try {
                transport.close(tenant, peerId);
                acknowledged += inTenant(tenant, () -> jdbc.update(FORGET_CLOSED, tenant, peerId));
            } catch (RuntimeException retryLater) {
                failed = true; // Preserve unconfirmed IDs and attempt the rest of this bounded scope.
            }
        }
        if (failed) throw SessionSensitiveException.unavailable();
        return acknowledged;
    }

    private static boolean validSdp(String value) {
        return value != null && !value.isBlank() && value.length() <= MAX_SDP_BYTES
                && value.getBytes(StandardCharsets.UTF_8).length <= MAX_SDP_BYTES;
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
