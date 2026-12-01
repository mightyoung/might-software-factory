package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.CapturedHumanRequest;
import com.mightyoung.softwarefactory.identity.HumanSessionAuthorityTransaction;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.springframework.jdbc.datasource.ConnectionHolder;
import org.springframework.jdbc.datasource.DataSourceUtils;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.ZoneOffset;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.function.Function;

import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPublicationPolicy.*;

/** Dormant JDBC adapter. A trusted caller owns the enclosing transaction, guard and commit. */
final class StudioPublishedVersions {
    // Separate two-int advisory namespace from authorization locks. Hash collisions only serialize unrelated screens.
    private static final int STUDIO_LOCK_NAMESPACE = 0x4D535450;
    static final String LOCK_SQL = "select pg_catalog.pg_advisory_xact_lock(?, pg_catalog.hashtext(?))";
    static final String HEAD_SQL = """
            select version, canonical_sha256 from public.studio_publication
             where tenant_id=? and screen_key=? order by version desc limit 1
            """;
    static final String INSERT_SQL = """
            insert into public.studio_publication(tenant_id,screen_key,version,canonical_sha256,canonical_bytes)
             values(?,?,?,?,?)
            """;
    static final String AUDIT_SQL = """
            insert into public.audit_event(tenant_id,id,actor_id,action,resource_type,resource_id,result,
                  diff_redacted,trace_id,policy_version,occurred_at)
             values(?,?,?,'studio.publication.append','studio_screen',?,'SUCCESS',
                  jsonb_build_object('screenKey',cast(? as text),'version',cast(? as bigint),'sha256',cast(? as text)),
                  ?,'studio-publication-v1',?)
            """;
    static final String LATEST_SQL = """
            select version, canonical_sha256, canonical_bytes from public.studio_publication
             where tenant_id=? and screen_key=? order by version desc limit 1
            """;
    static final String EXACT_SQL = """
            select version, canonical_sha256, canonical_bytes from public.studio_publication
             where tenant_id=? and screen_key=? and version=?
            """;

    private static final String SCENE_VIDEO_SQL = """
            select b.source_ref, p.canonical_sha256, p.canonical_bytes
            from public.studio_scene_video_binding b
            join public.studio_publication p
              on p.tenant_id=b.tenant_id and p.screen_key=b.screen_key and p.version=b.version
            join public.studio_video_source s on s.tenant_id=b.tenant_id and s.source_ref=b.source_ref
            join public.studio_video_source_reader r on r.tenant_id=s.tenant_id and r.source_ref=s.source_ref
            where b.tenant_id=? and b.screen_key=? and b.version=? and r.member_id=? and s.retired_at is null
            """;

    private final DataSource source;
    private final HumanSessionAuthorityTransaction boundaries;
    private final StudioScopedAuthorization authorization;

    StudioPublishedVersions(DataSource source, HumanSessionAuthorityTransaction boundaries, StudioScopedAuthorization authorization) {
        this.source = Objects.requireNonNull(source);
        this.boundaries = Objects.requireNonNull(boundaries);
        this.authorization = Objects.requireNonNull(authorization);
    }

    /** Returns a staged decision to the enclosing transaction, not a durable success receipt. */
    Decision publish(HumanSessionAuthorityTransaction.WriteScope scope, HumanSessionAuthorityTransaction.GuardedBoundary proof,
                     Target target, long expectedVersion, byte[] payload, UUID trace) {
        return inBoundary(connection -> boundaries.requireGuarded(scope, proof, source, connection), lease -> {
            authorization.requirePublish(scope, proof, target);
            lease.verify();
            var context = scope.request().context();
            var time = proof.observedAt();
            if (time == null) throw SessionSensitiveException.unavailable();
            Objects.requireNonNull(trace);
            var caller = new Caller(context.tenantId(), context.actorId(), context.memberId(), true, Set.of());
            var draft = StudioPublicationService.prepare(caller, target, expectedVersion, payload);

            return StudioPublicationService.stage(caller, target, expectedVersion, draft, new StudioPublicationService.PublicationUnit() {
                @Override public Head lockHead(Target requested) {
                    if (!target.equals(requested)) throw new Forbidden();
                    return sql(() -> {
                        // Lock and head read are deliberately separate statements under READ COMMITTED.
                        try (var statement = prepare(lease, LOCK_SQL, STUDIO_LOCK_NAMESPACE, target.tenantId() + ":" + target.screenKey())) {
                            int current = statement.getQueryTimeout();
                            if (current == 0 || current > 5) statement.setQueryTimeout(5);
                            try (var rows = statement.executeQuery()) {
                                if (!rows.next() || rows.next()) throw SessionSensitiveException.unavailable();
                            }
                        }
                        try (var statement = prepare(lease, HEAD_SQL, target.tenantId(), target.screenKey());
                             var rows = statement.executeQuery()) {
                            if (!rows.next()) return null;
                            var head = new Head(target, rows.getLong(1), rows.getString(2));
                            if (rows.next()) throw SessionSensitiveException.unavailable();
                            return head;
                        }
                    });
                }

                @Override public void append(StudioPublicationService.Snapshot snapshot) {
                    if (!target.equals(snapshot.target())) throw new Forbidden();
                    update(lease, INSERT_SQL, target.tenantId(), target.screenKey(), snapshot.version(),
                            snapshot.canonicalSha256(), snapshot.canonicalBytes());
                }

                @Override public void audit(Caller author, StudioPublicationService.Snapshot snapshot) {
                    if (caller != author || !target.equals(snapshot.target())) throw new Forbidden();
                    update(lease, AUDIT_SQL, target.tenantId(), UUID.randomUUID(), author.actorId(),
                            StudioAccessChanges.screenAuditId(target.tenantId(), target.screenKey()), target.screenKey(),
                            snapshot.version(), snapshot.canonicalSha256(), trace.toString(), time.atOffset(ZoneOffset.UTC));
                }
            });
        });
    }

    Optional<StudioPlayerPublication.Published> read(CapturedHumanRequest request, HumanSessionAuthorityTransaction.ReadBoundary proof,
                                                      Target target, Long version) {
        return inBoundary(connection -> boundaries.requireRead(request, proof, source, connection), lease -> {
            authorization.requireRead(request, proof, target);
            lease.verify();
            var context = request.context();
            var caller = new Caller(context.tenantId(), context.actorId(), context.memberId(), false, Set.of(target.screenKey()));
            return new StudioPlayerPublication((requested, pinned) -> sql(() -> {
                if (!target.equals(requested)) throw new Forbidden();
                try (var statement = pinned == null ? prepare(lease, LATEST_SQL, target.tenantId(), target.screenKey())
                        : prepare(lease, EXACT_SQL, target.tenantId(), target.screenKey(), pinned);
                     var rows = statement.executeQuery()) {
                    if (!rows.next()) return Optional.empty();
                    var published = new StudioPlayerPublication.Published(target, rows.getLong(1), rows.getString(2), rows.getBytes(3));
                    if (rows.next()) throw SessionSensitiveException.unavailable();
                    return Optional.of(published);
                }
            })).read(caller, target, version);
        });
    }

    Optional<String> sceneVideoSource(CapturedHumanRequest request, HumanSessionAuthorityTransaction.ReadBoundary proof,
                                      Target target, long version) {
        return inBoundary(connection -> boundaries.requireRead(request, proof, source, connection), lease -> {
            authorization.requireRead(request, proof, target);
            if (version < 1) throw new StudioPlayerPublication.InvalidVersion();
            return sql(() -> {
                try (var statement = prepare(lease, SCENE_VIDEO_SQL, target.tenantId(), target.screenKey(),
                        version, request.context().memberId()); var rows = statement.executeQuery()) {
                    if (!rows.next()) return Optional.empty();
                    var reference = rows.getString(1);
                    var publication = new StudioPlayerPublication.Published(target, version, rows.getString(2), rows.getBytes(3));
                    if (rows.next()) throw SessionSensitiveException.unavailable();
                    var draft = StudioPlayerPublication.verifiedDraft(target, version, publication);
                    return draft.hasSceneVideoPlacement() ? Optional.of(reference) : Optional.empty();
                }
            });
        });
    }

    private <T> T inBoundary(Consumer<Connection> boundary, Function<Lease, T> work) {
        if (!(TransactionSynchronizationManager.getResource(source) instanceof ConnectionHolder holder)
                || !holder.isSynchronizedWithTransaction() || holder.isRollbackOnly()) throw SessionSensitiveException.unavailable();
        try {
            var lease = new Lease(source, holder, holder.getConnection(), boundary);
            lease.verify();
            var result = work.apply(lease);
            lease.verify();
            return result;
        } catch (Forbidden | VersionConflict | SessionSensitiveException | IllegalArgumentException failure) {
            holder.setRollbackOnly();
            throw failure;
        } catch (RuntimeException failure) {
            holder.setRollbackOnly();
            throw SessionSensitiveException.unavailable();
        } catch (Error failure) {
            holder.setRollbackOnly();
            throw failure;
        }
    }

    private record Lease(DataSource source, ConnectionHolder holder, Connection connection, Consumer<Connection> check) {
        void verify() {
            if (TransactionSynchronizationManager.getResource(source) != holder || holder.isRollbackOnly()
                    || holder.getConnection() != connection) throw SessionSensitiveException.unavailable();
            check.accept(connection);
        }
    }

    @FunctionalInterface private interface Sql<T> { T run() throws SQLException; }

    private <T> T sql(Sql<T> work) {
        try { return work.run(); }
        catch (SQLException failure) { throw SessionSensitiveException.unavailable(); }
    }

    private void update(Lease lease, String query, Object... args) {
        sql(() -> {
            try (var statement = prepare(lease, query, args)) {
                if (statement.executeUpdate() != 1) throw SessionSensitiveException.unavailable();
                return null;
            }
        });
    }

    private PreparedStatement prepare(Lease lease, String query, Object... args) throws SQLException {
        lease.verify();
        var statement = lease.connection().prepareStatement(query);
        try {
            DataSourceUtils.applyTransactionTimeout(statement, source);
            for (int i = 0; i < args.length; i++) statement.setObject(i + 1, args[i]);
            return statement;
        } catch (SQLException | RuntimeException | Error failure) {
            try { statement.close(); } catch (SQLException closeFailure) { failure.addSuppressed(closeFailure); }
            throw failure;
        }
    }
}
