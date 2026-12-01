package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.authorization.ManagedSessionSensitiveSecurityTransaction;
import com.mightyoung.softwarefactory.authorization.PostgresAuthorizationWriteGuard;
import com.mightyoung.softwarefactory.identity.*;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

import static com.mightyoung.softwarefactory.identity.SessionSensitiveContracts.Enforcement.ENFORCING;
import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPublicationPolicy.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

@EnabledIfEnvironmentVariable(named = "MSF_STUDIO_WRITE_FIXTURE", matches = "1")
class StudioPublishedVersionsPostgresTest {
    private static final UUID A = UUID.fromString("10000000-0000-4000-8000-000000000001");
    private static final UUID B = UUID.fromString("20000000-0000-4000-8000-000000000001");
    private static final String SCREEN = "published-floor";
    private static final UUID REJECT_AUDIT = UUID.fromString("ffffffff-ffff-4fff-8fff-ffffffffffff");

    private final DriverManagerDataSource source = new DriverManagerDataSource(
            "jdbc:postgresql://127.0.0.1:5432/msf_studio_auth_test", "postgres", System.getenv("PGPASSWORD"));
    private final JdbcTemplate jdbc = new JdbcTemplate(source);
    private final DataSourceTransactionManager transactions = new DataSourceTransactionManager(source);
    private final PostgresAuthorizationWriteGuard guard = new PostgresAuthorizationWriteGuard(source);
    private final HumanSessionAuthorityTransaction boundaries = new ManagedSessionSensitiveSecurityTransaction(source, transactions, guard);
    private final CurrentHumanSessionAuthority human = mock(CurrentHumanSessionAuthority.class);
    private final StudioPublishedVersions versions = new StudioPublishedVersions(source, boundaries,
            new StudioScopedAuthorization(source, boundaries, human));

    @BeforeEach void checkFixtureAndStubCheckedSession() {
        assertEquals("msf-studio-write-pg18-fixture-v1", jdbc.queryForObject("select id from public.studio_write_fixture", String.class));
        when(human.requireGuardedCheckedCurrent(any(), any())).thenAnswer(invocation -> {
            var scope = invocation.getArgument(0, HumanSessionAuthorityTransaction.WriteScope.class);
            var proof = invocation.getArgument(1, HumanSessionAuthorityTransaction.GuardedBoundary.class);
            var time = proof.observedAt();
            var authority = mock(CheckedHumanSessionAuthority.class);
            when(authority.enforcement()).thenReturn(ENFORCING);
            when(authority.observedAt(scope, proof)).thenReturn(time);
            return authority;
        });
        when(human.requireReadCheckedCurrent(any(), any())).thenAnswer(invocation -> {
            var request = invocation.getArgument(0, CapturedHumanRequest.class);
            var proof = invocation.getArgument(1, HumanSessionAuthorityTransaction.ReadBoundary.class);
            var time = proof.observedAt();
            var authority = mock(CheckedHumanSessionAuthority.class);
            when(authority.enforcement()).thenReturn(ENFORCING);
            when(authority.observedAt(request, proof)).thenReturn(time);
            return authority;
        });
    }

    @Test void realVersionsRespectScreenGrantsVersionPinningAndAuditRollback() {
        var publisherA = request(A, 4);
        var playerA = request(A, 5);
        var publisherB = request(B, 4);
        var playerB = request(B, 2);
        var targetA = new Target(A, SCREEN);
        var targetB = new Target(B, SCREEN);
        var first = draft(2);
        var second = draft(3);
        var other = draft(4);

        assertTrue(read(playerA, targetA, null).isEmpty());
        assertThrows(Forbidden.class, () -> publish(playerA, targetA, 0, first, UUID.randomUUID()));
        assertEquals(Outcome.APPEND, publish(publisherA, targetA, 0, first, UUID.randomUUID()).outcome());
        assertEquals(Outcome.UNCHANGED, publish(publisherA, targetA, 1, first, UUID.randomUUID()).outcome());
        assertThrows(VersionConflict.class, () -> publish(publisherA, targetA, 0, first, UUID.randomUUID()));
        assertThrows(SessionSensitiveException.class, () -> publish(publisherA, targetA, 1, second, REJECT_AUDIT));
        assertEquals(1L, read(playerA, targetA, null).orElseThrow().version());
        assertTrue(read(playerA, targetA, 2L).isEmpty());
        assertEquals(2, publish(publisherA, targetA, 1, second, UUID.randomUUID()).version());
        assertEquals(1, publish(publisherB, targetB, 0, other, UUID.randomUUID()).version());
        assertArrayEquals(StudioDraftDecoder.decode(first).canonicalBytes(), read(playerA, targetA, 1L).orElseThrow().canonicalBytes());
        assertArrayEquals(StudioDraftDecoder.decode(second).canonicalBytes(), read(playerA, targetA, null).orElseThrow().canonicalBytes());
        assertArrayEquals(StudioDraftDecoder.decode(other).canonicalBytes(), read(playerB, targetB, 1L).orElseThrow().canonicalBytes());
        assertThrows(Forbidden.class, () -> read(playerA, targetB, 1L));
        assertThrows(Forbidden.class, () -> read(publisherA, targetA, 1L));
        // Exercise the application entry point on a restricted connection, not on the fixture owner.
        var restricted = new DriverManagerDataSource(source.getUrl() + "?options=-c%20role%3Dmsf_studio_auth_fixture_writer",
                "postgres", System.getenv("PGPASSWORD"));
        var restrictedTransactions = new DataSourceTransactionManager(restricted);
        var restrictedBoundaries = new ManagedSessionSensitiveSecurityTransaction(restricted, restrictedTransactions,
                new PostgresAuthorizationWriteGuard(restricted));
        var reads = new StudioPlayerReads(restricted, restrictedBoundaries, human);
        assertEquals("msf_studio_auth_fixture_writer", new JdbcTemplate(restricted)
                .queryForObject("select current_user", String.class));
        assertArrayEquals(StudioDraftDecoder.decode(first).canonicalBytes(),
                reads.read(playerA, SCREEN, 1L).orElseThrow().canonicalBytes());
        assertEquals(2, reads.read(playerA, SCREEN, null).orElseThrow().version());
        assertTrue(reads.read(playerA, SCREEN, 3L).isEmpty());
        assertArrayEquals(StudioDraftDecoder.decode(other).canonicalBytes(),
                reads.read(playerB, SCREEN, 1L).orElseThrow().canonicalBytes());
        assertThrows(Forbidden.class, () -> reads.read(publisherA, SCREEN, 1L));
        assertThrows(Forbidden.class, () -> reads.read(publisherA, SCREEN, 0L));
        assertThrows(StudioPlayerPublication.InvalidVersion.class, () -> reads.read(playerA, SCREEN, 0L));
        var ambient = new TransactionTemplate(restrictedTransactions);
        ambient.executeWithoutResult(status ->
                assertThrows(SessionSensitiveException.class, () -> reads.read(playerA, SCREEN, 1L)));

        assertEquals(2, jdbc.queryForObject("""
                select count(*) from public.audit_event
                 where tenant_id=? and action='studio.publication.append' and diff_redacted->>'screenKey'=?
                """, Integer.class, A, SCREEN));
        var immutable = assertThrows(org.springframework.dao.DataIntegrityViolationException.class, () -> jdbc.update(
                "update public.studio_publication set canonical_bytes=canonical_bytes where tenant_id=? and screen_key=?", A, SCREEN));
        assertEquals("23514", ((java.sql.SQLException) immutable.getMostSpecificCause()).getSQLState());
        var badDigest = assertThrows(org.springframework.dao.DataIntegrityViolationException.class, () -> jdbc.update(
                StudioPublishedVersions.INSERT_SQL, A, SCREEN, 3L, "0".repeat(64), StudioDraftDecoder.decode(second).canonicalBytes()));
        assertEquals("23514", ((java.sql.SQLException) badDigest.getMostSpecificCause()).getSQLState());
    }

    @Test void standaloneVideoRequiresExactGeometryAndBothGrantsOnRestrictedConnection() {
        String screen = "scene-video-floor";
        var playerA = request(A, 8);
        var playerB = request(B, 2);
        var memberA = playerA.context().memberId();
        var memberB = playerB.context().memberId();
        var sourceA = "vid_" + "a".repeat(32);
        var sourceV2 = "vid_" + "c".repeat(32);
        var sourceB = "vid_" + "b".repeat(32);

        // This case advances the player's epoch; do not share that mutable member with other fixtures.
        jdbc.update("insert into public.tenant_member(tenant_id,id,status,auth_epoch) values (?,?,'ACTIVE',0)", A, memberA);
        for (var tenant : List.of(A, B)) {
            jdbc.update("insert into public.studio_screen(tenant_id,screen_key) values (?,?)", tenant, screen);
        }
        jdbc.update("insert into public.studio_screen_player_reader(tenant_id,screen_key,member_id) values (?,?,?)", A, screen, memberA);
        jdbc.update("insert into public.studio_screen_player_reader(tenant_id,screen_key,member_id) values (?,?,?)", B, screen, memberB);
        seedVideoVersion(A, screen, 1L, "floor");
        seedVideoVersion(A, screen, 2L, "upright");
        seedVideoVersion(A, screen, 3L, "floor");
        seedVideoVersion(A, screen, 4L, null);
        seedVideoVersion(B, screen, 1L, "floor");

        String register = "insert into public.studio_video_source(tenant_id,source_ref) values (?,?)";
        jdbc.update(register, A, sourceA);
        jdbc.update(register, A, sourceV2);
        jdbc.update(register, B, sourceB);
        String grant = "insert into public.studio_video_source_reader(tenant_id,source_ref,member_id) values (?,?,?)";
        jdbc.update(grant, A, sourceA, memberA);
        jdbc.update(grant, B, sourceB, memberB);
        jdbc.update(grant, A, sourceA, request(A, 4).context().memberId()); // Source alone is insufficient.
        String bind = "insert into public.studio_scene_video_binding(tenant_id,screen_key,version,source_ref) values (?,?,?,?)";
        jdbc.update(bind, A, screen, 1L, sourceA);
        jdbc.update(bind, A, screen, 2L, sourceV2);
        jdbc.update(bind, A, screen, 4L, sourceA);
        jdbc.update(bind, B, screen, 1L, sourceB);
        assertThrows(org.springframework.dao.DataIntegrityViolationException.class,
                () -> jdbc.update(bind, A, screen, 3L, sourceB)); // B-only source cannot be bound by A.
        assertThrows(org.springframework.dao.DataIntegrityViolationException.class,
                () -> jdbc.update(bind, A, screen, 5L, sourceA)); // No exact publication.
        assertThrows(org.springframework.dao.DataIntegrityViolationException.class,
                () -> jdbc.update("update public.studio_scene_video_binding set source_ref=? where tenant_id=? and screen_key=? and version=1",
                        sourceV2, A, screen)); // Never rewrite a published binding.

        var restricted = new DriverManagerDataSource(source.getUrl() + "?options=-c%20role%3Dmsf_studio_auth_fixture_writer",
                "postgres", System.getenv("PGPASSWORD"));
        var restrictedJdbc = new JdbcTemplate(restricted);
        var restrictedTransactions = new DataSourceTransactionManager(restricted);
        var restrictedGuard = new PostgresAuthorizationWriteGuard(restricted);
        var restrictedBoundaries = new ManagedSessionSensitiveSecurityTransaction(restricted, restrictedTransactions, restrictedGuard);
        var reads = new StudioPlayerReads(restricted, restrictedBoundaries, human);
        assertEquals("msf_studio_auth_fixture_writer", restrictedJdbc.queryForObject("select current_user", String.class));
        assertEquals(0, restrictedJdbc.queryForObject("select count(*) from public.studio_scene_video_binding", Integer.class));
        new TransactionTemplate(restrictedTransactions).executeWithoutResult(status -> {
            restrictedJdbc.queryForObject("select set_config('app.tenant_id',?,true)", String.class, A.toString());
            assertEquals(0, restrictedJdbc.queryForObject("select count(*) from public.studio_video_source where tenant_id=?", Integer.class, B));
            assertEquals(0, restrictedJdbc.queryForObject("select count(*) from public.studio_video_source_reader where tenant_id=?", Integer.class, B));
            assertEquals(0, restrictedJdbc.queryForObject("select count(*) from public.studio_scene_video_binding where tenant_id=?", Integer.class, B));
            assertThrows(SessionSensitiveException.class, () -> reads.readSceneVideoSource(playerA, screen, 1L));
        });

        assertEquals(Optional.of(sourceA), reads.readSceneVideoSource(playerA, screen, 1L));
        assertEquals(Optional.of(sourceB), reads.readSceneVideoSource(playerB, screen, 1L));
        var now = Instant.parse("2030-01-01T00:00:00Z");
        when(playerA.absoluteExpiresAt()).thenReturn(now.plusSeconds(60));
        when(playerB.absoluteExpiresAt()).thenReturn(now.plusSeconds(60));
        var stoppedPeers = new ArrayList<String>();
        var sessions = new StudioPlaybackSessions(reads, (tenant, ref, deadline) -> () -> stoppedPeers.add(ref),
                Clock.fixed(now, ZoneOffset.UTC));
        sessions.open(playerA, screen, 1L).orElseThrow();
        var peerB = sessions.open(playerB, screen, 1L).orElseThrow();
        assertEquals(Optional.empty(), reads.readSceneVideoSource(playerA, screen, 2L)); // Missing source grant.
        assertEquals(Optional.empty(), reads.readSceneVideoSource(playerA, screen, 3L)); // Missing binding.
        assertEquals(Optional.empty(), reads.readSceneVideoSource(playerA, screen, 4L)); // Missing geometry.
        assertEquals(Optional.empty(), reads.readSceneVideoSource(playerA, screen, 5L)); // Missing publication.
        assertThrows(Forbidden.class, () -> reads.readSceneVideoSource(request(A, 4), screen, 1L));
        assertThrows(StudioPlayerPublication.InvalidVersion.class, () -> reads.readSceneVideoSource(playerA, screen, 0L));

        jdbc.update(grant, A, sourceV2, memberA);
        assertEquals(Optional.of(sourceV2), reads.readSceneVideoSource(playerA, screen, 2L));
        jdbc.update("update public.studio_video_source set retired_at=now() where tenant_id=? and source_ref=?", A, sourceV2);
        assertEquals(Optional.empty(), reads.readSceneVideoSource(playerA, screen, 2L));
        var changes = new StudioAccessChanges(restricted, restrictedBoundaries, human, new StudioAccessManager(restrictedBoundaries));
        var manager = request(A, 4);
        var beforeEpoch = jdbc.queryForObject("select auth_epoch from public.tenant_member where tenant_id=? and id=?",
                Long.class, A, memberA);
        var write = new TransactionTemplate(restrictedTransactions);
        write.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        java.util.function.BiFunction<UUID, Boolean, Boolean> revoke = (trace, rollback) -> write.execute(status -> {
            restrictedJdbc.queryForObject("select set_config('app.tenant_id',?,true)", String.class, A.toString());
            restrictedGuard.forGlobalSecurityChange(List.of(A));
            var scope = new HumanSessionAuthorityTransaction.WriteScope(manager,
                    HumanSessionAuthorityTransaction.Guard.GLOBAL_SECURITY, List.of(A));
            boolean changed = restrictedBoundaries.withGuarded(scope,
                    proof -> changes.revokeVideoSource(scope, proof, memberA, sourceA, trace, sessions));
            if (changed) assertTrue(stoppedPeers.isEmpty(), "must not disconnect before the database commits");
            if (rollback) status.setRollbackOnly();
            return changed;
        });
        assertThrows(SessionSensitiveException.class, () -> revoke.apply(REJECT_AUDIT, false));
        assertTrue(revoke.apply(UUID.randomUUID(), true));
        assertEquals(Optional.of(sourceA), reads.readSceneVideoSource(playerA, screen, 1L));
        assertTrue(stoppedPeers.isEmpty());
        assertEquals(beforeEpoch, jdbc.queryForObject("select auth_epoch from public.tenant_member where tenant_id=? and id=?",
                Long.class, A, memberA));
        assertEquals(0, queuedRevocations(A, memberA), "audit failure and rollback must not enqueue recovery");
        var trace = UUID.randomUUID();
        assertTrue(revoke.apply(trace, false));
        assertFalse(revoke.apply(UUID.randomUUID(), false));
        assertEquals(beforeEpoch + 1, jdbc.queryForObject("""
                select (diff_redacted->>'memberEpoch')::bigint from public.audit_event
                where tenant_id=? and action='studio.access.revoke_video_source' and resource_id=? and trace_id=?
                  and diff_redacted->>'sourceRef'=?
                """, Long.class, A, memberA, trace.toString(), sourceA));
        assertEquals(1, jdbc.queryForObject("""
                select count(*) from public.audit_event where tenant_id=? and action='studio.access.revoke_video_source'
                    and resource_id=? and diff_redacted->>'sourceRef'=?
                """, Integer.class, A, memberA, sourceA));
        assertEquals(1, queuedRevocations(A, memberA), "duplicate withdrawal must not add a second event");
        assertEquals(Optional.empty(), reads.readSceneVideoSource(playerA, screen, 1L));
        assertEquals(List.of(sourceA), stoppedPeers);
        assertTrue(sessions.open(playerA, screen, 1L).isEmpty());
        assertEquals(Optional.of(sourceB), reads.readSceneVideoSource(playerB, screen, 1L));
        peerB.close();
        assertEquals(List.of(sourceA, sourceB), stoppedPeers);
        verifyRestartedReplay(restricted, reads, screen, trace, sourceA, sourceV2, memberA, beforeEpoch + 1);

        jdbc.update("update public.studio_screen set retired_at=now() where tenant_id=? and screen_key=?", B, screen);
        assertThrows(Forbidden.class, () -> reads.readSceneVideoSource(playerB, screen, 1L));
    }

    private int queuedRevocations(UUID tenant, UUID member) {
        return jdbc.queryForObject("""
                select count(*) from public.studio_video_revocation where tenant_id=? and member_id=?
                """, Integer.class, tenant, member);
    }

    private void verifyRestartedReplay(DriverManagerDataSource writer, StudioPlayerReads reads, String screen,
                                       UUID trace, String sourceRef, String otherSource, UUID member, long epoch) {
        var eventId = jdbc.queryForObject("select id from public.audit_event where tenant_id=? and trace_id=?",
                UUID.class, A, trace.toString());
        assertEquals(eventId, jdbc.queryForObject("""
                select event_id from public.studio_video_revocation where tenant_id=? and member_id=?
                """, UUID.class, A, member));
        String replayUrl = source.getUrl() + "?options=-c%20role%3Dmsf_studio_auth_fixture_replay";
        var replaySource = new DriverManagerDataSource(replayUrl, "postgres", System.getenv("PGPASSWORD"));
        var replayJdbc = new JdbcTemplate(replaySource);
        assertEquals("msf_studio_auth_fixture_replay", replayJdbc.queryForObject("select current_user", String.class));
        assertEquals(0, replayJdbc.queryForObject("select count(*) from public.studio_video_revocation", Integer.class));

        var first = new StudioVideoRevocations(replaySource, (event, tenant, viewer, ref, cutoff) -> {
            assertFalse(TransactionSynchronizationManager.isActualTransactionActive());
            assertEquals(eventId, event);
            assertEquals(A, tenant);
            throw new IllegalStateException("temporarily disconnected gateway");
        });
        assertEquals(new StudioVideoRevocations.Result(0, 0, 0), first.replayDue(B));
        var failureStart = jdbc.queryForObject("select clock_timestamp()", OffsetDateTime.class);
        assertEquals(new StudioVideoRevocations.Result(1, 0, 1), first.replayDue(A));
        var retryAt = jdbc.queryForObject("select next_attempt_at from public.studio_video_revocation where tenant_id=? and event_id=?",
                OffsetDateTime.class, A, eventId);
        assertFalse(retryAt.isBefore(failureStart.plusSeconds(1)));
        assertEquals(1, jdbc.queryForObject("select attempts from public.studio_video_revocation where tenant_id=? and event_id=?",
                Integer.class, A, eventId));
        jdbc.update("update public.studio_video_revocation set next_attempt_at=statement_timestamp() where tenant_id=? and event_id=?",
                A, eventId);

        // This fake gateway keeps its per-viewer inventory independently of reconstructed MSF replay objects.
        record Peer(UUID tenant, UUID member, String sourceRef, long epoch) {}
        var old = new Peer(A, member, sourceRef, epoch - 1);
        var otherMember = new Peer(A, request(A, 4).context().memberId(), sourceRef, 0);
        var otherTenant = new Peer(B, member, sourceRef, 0);
        var otherCamera = new Peer(A, member, otherSource, epoch - 1);
        var peers = new ArrayList<>(List.of(old, otherMember, otherTenant, otherCamera));
        var deliveries = new ArrayList<UUID>();
        var removed = new ArrayList<Peer>();
        StudioVideoRevocations.RecoverableBroker gateway = (event, tenant, viewer, ref, cutoff) -> {
            assertFalse(TransactionSynchronizationManager.isActualTransactionActive());
            assertEquals(eventId, event);
            assertEquals(A, tenant);
            assertEquals(member, viewer);
            assertEquals(sourceRef, ref);
            assertEquals(epoch, cutoff);
            deliveries.add(event);
            var affected = peers.stream().filter(peer -> peer.tenant().equals(tenant) && peer.member().equals(viewer)
                    && peer.sourceRef().equals(ref) && peer.epoch() < cutoff).toList();
            removed.addAll(affected);
            peers.removeAll(affected);
        };

        // Deliberately insufficient DB permissions: gateway success occurred, but the ack cannot commit.
        assertThrows(SessionSensitiveException.class, () -> new StudioVideoRevocations(writer, gateway).replayDue(A));
        assertEquals(1, queuedRevocations(A, member));
        assertEquals(List.of(old), removed);

        jdbc.update("insert into public.studio_video_source_reader(tenant_id,source_ref,member_id) values (?,?,?)",
                A, sourceRef, member);
        jdbc.update("update public.tenant_member set auth_epoch=auth_epoch+1 where tenant_id=? and id=?", A, member);
        var fresh = request(A, 8);
        when(fresh.context()).thenReturn(new CurrentTenantContext(member, UUID.randomUUID(), A, member, 0, epoch + 1, 1));
        assertEquals(Optional.of(sourceRef), reads.readSceneVideoSource(fresh, screen, 1L));
        var newer = new Peer(A, member, sourceRef, epoch + 1);
        peers.add(newer);

        var afterRestart = new StudioVideoRevocations(
                new DriverManagerDataSource(replayUrl, "postgres", System.getenv("PGPASSWORD")), gateway);
        assertEquals(new StudioVideoRevocations.Result(1, 1, 0), afterRestart.replayDue(A));
        assertEquals(new StudioVideoRevocations.Result(0, 0, 0), afterRestart.replayDue(A));
        assertEquals(0, queuedRevocations(A, member));
        assertEquals(List.of(eventId, eventId), deliveries);
        assertEquals(List.of(old), removed);
        assertEquals(List.of(otherMember, otherTenant, otherCamera, newer), peers);
    }

    private void seedVideoVersion(UUID tenant, String screen, long version, String mode) {
        var json = new String(draft(screen, 2), StandardCharsets.UTF_8).stripTrailing();
        if (mode != null) {
            json = json.substring(0, json.length() - 1) + """
                    ,"sceneVideoPlacement":{"mode":"%s","x":0,"y":%d,"z":0,"width":2,"height":1,"yaw":0}}
                    """.formatted(mode, "floor".equals(mode) ? 0 : 1);
        }
        var decoded = StudioDraftDecoder.decode(json.getBytes(StandardCharsets.UTF_8));
        jdbc.update(StudioPublishedVersions.INSERT_SQL, tenant, screen, version,
                decoded.facts().canonicalSha256(), decoded.canonicalBytes());
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void concurrentFirstPublishUsesOnlyCommittedHead(boolean commitFirst) throws Exception {
        var target = new Target(A, commitFirst ? "race-commit" : "race-rollback");
        var firstTrace = UUID.randomUUID();
        var secondTrace = UUID.randomUUID();
        var firstPayload = draft(target.screenKey(), 2);
        var secondPayload = draft(target.screenKey(), 3);
        var firstPublisher = request(A, 4);
        var secondPublisher = request(A, 7);
        var staged = new CompletableFuture<Integer>();
        var competing = new CompletableFuture<Integer>();
        var finishFirst = new CountDownLatch(1);
        try (var workers = Executors.newFixedThreadPool(2)) {
            var first = workers.submit(() -> publish(firstPublisher, target, 0, firstPayload, firstTrace,
                    pid -> {}, decision -> {
                        assertEquals(Outcome.APPEND, decision.outcome());
                        staged.complete(backendPid());
                        awaitRelease(finishFirst);
                    }, !commitFirst));
            try {
                int firstPid = staged.get(5, TimeUnit.SECONDS);
                var second = workers.submit(() -> publish(secondPublisher, target, 0, secondPayload, secondTrace,
                        competing::complete, decision -> {}, false));
                int secondPid = competing.get(3, TimeUnit.SECONDS);
                assertNotEquals(firstPid, secondPid);
                awaitDatabaseBlock(firstPid, secondPid);
                finishFirst.countDown();

                assertEquals(1, first.get(6, TimeUnit.SECONDS).version());
                if (commitFirst) {
                    var conflict = assertThrows(ExecutionException.class, () -> second.get(6, TimeUnit.SECONDS));
                    assertInstanceOf(VersionConflict.class, conflict.getCause());
                } else {
                    var decision = second.get(6, TimeUnit.SECONDS);
                    assertEquals(Outcome.APPEND, decision.outcome());
                    assertEquals(1, decision.version());
                }
            } finally {
                finishFirst.countDown();
            }
        }
        var player = request(A, 5);
        var persisted = read(player, target, null).orElseThrow();
        assertEquals(1, persisted.version());
        assertArrayEquals(StudioDraftDecoder.decode(commitFirst ? firstPayload : secondPayload).canonicalBytes(),
                persisted.canonicalBytes());
        assertEquals(1, jdbc.queryForObject("select count(*) from public.studio_publication where tenant_id=? and screen_key=?",
                Integer.class, A, target.screenKey()));
        assertEquals(List.of((commitFirst ? firstTrace : secondTrace).toString()), jdbc.queryForList("""
                select trace_id from public.audit_event
                 where tenant_id=? and action='studio.publication.append' and resource_id=?
                """, String.class, A, StudioAccessChanges.screenAuditId(A, target.screenKey())));
    }

    @Test void retirementDeniesNewPlayerReadsWithoutRewritingPinnedSnapshotOrOtherTenant() throws Exception {
        var targetA = new Target(A, "retire-with-publication");
        var targetB = new Target(B, targetA.screenKey());
        var publisherA = request(A, 4);
        var playerA = request(A, 5);
        var playerB = request(B, 2);
        var payloadA = draft(targetA.screenKey(), 4);
        var payloadB = draft(targetB.screenKey(), 5);
        assertEquals(1, publish(publisherA, targetA, 0, payloadA, UUID.randomUUID()).version());
        assertEquals(1, publish(request(B, 4), targetB, 0, payloadB, UUID.randomUUID()).version());

        try (var worker = Executors.newSingleThreadExecutor()) {
            var readTx = new TransactionTemplate(transactions);
            readTx.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
            readTx.setReadOnly(true);
            readTx.executeWithoutResult(status -> {
                pin(A);
                int readPid = backendPid();
                boundaries.withRead(playerA, proof -> {
                    assertEquals(1, versions.read(playerA, proof, targetA, null).orElseThrow().version());
                    var retired = worker.submit(() -> retire(publisherA, targetA, readPid));
                    try {
                        assertTrue(retired.get(6, TimeUnit.SECONDS));
                    } catch (InterruptedException failure) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError("Interrupted waiting for retirement", failure);
                    } catch (java.util.concurrent.TimeoutException | ExecutionException failure) {
                        throw new AssertionError("Retirement did not commit independently", failure);
                    }
                    assertArrayEquals(StudioDraftDecoder.decode(payloadA).canonicalBytes(),
                            versions.read(playerA, proof, targetA, 1L).orElseThrow().canonicalBytes());
                    return null;
                });
            });
        }
        assertThrows(Forbidden.class, () -> read(playerA, targetA, null));
        assertThrows(Forbidden.class, () -> read(playerA, targetA, 1L));
        assertArrayEquals(StudioDraftDecoder.decode(payloadB).canonicalBytes(),
                read(playerB, targetB, 1L).orElseThrow().canonicalBytes());
        assertEquals(1, jdbc.queryForObject("select count(*) from public.studio_publication where tenant_id=? and screen_key=?",
                Integer.class, A, targetA.screenKey()));
        assertEquals(1, jdbc.queryForObject("select count(*) from public.studio_screen_player_reader where tenant_id=? and screen_key=?",
                Integer.class, A, targetA.screenKey()));
    }

    private int backendPid() {
        return jdbc.queryForObject("select pg_backend_pid()", Integer.class);
    }

    private void awaitDatabaseBlock(int firstPid, int secondPid) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        do {
            if (Boolean.TRUE.equals(jdbc.queryForObject("""
                    select ? = any(pg_blocking_pids(?))
                       and exists (select from pg_locks where pid=? and locktype='advisory' and not granted)
                    """, Boolean.class, firstPid, secondPid, secondPid))) return;
            Thread.sleep(15);
        } while (System.nanoTime() < deadline);
        fail("PostgreSQL did not report the second publisher waiting on the first publisher's advisory lock");
    }

    private static void awaitRelease(CountDownLatch latch) {
        try {
            assertTrue(latch.await(10, TimeUnit.SECONDS), "Timed out holding staged publication");
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw new AssertionError("Interrupted holding staged publication", failure);
        }
    }

    private boolean retire(CapturedHumanRequest manager, Target target, int readPid) {
        var tx = new TransactionTemplate(transactions);
        tx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        var changes = new StudioAccessChanges(source, boundaries, human, new StudioAccessManager(boundaries));
        return Boolean.TRUE.equals(tx.execute(status -> {
            pin(target.tenantId());
            jdbc.execute("set local lock_timeout='3s'");
            assertNotEquals(readPid, backendPid());
            guard.forGlobalSecurityChange(List.of(target.tenantId()));
            var scope = new HumanSessionAuthorityTransaction.WriteScope(manager,
                    HumanSessionAuthorityTransaction.Guard.GLOBAL_SECURITY, List.of(target.tenantId()));
            return boundaries.withGuarded(scope, proof -> changes.changeScreen(scope, proof, target.screenKey(),
                    StudioAccessChanges.ScreenAction.RETIRE, UUID.randomUUID()));
        }));
    }

    private Decision publish(CapturedHumanRequest request, Target target, long expected, byte[] payload, UUID trace) {
        return publish(request, target, expected, payload, trace, pid -> {}, decision -> {}, false);
    }

    private Decision publish(CapturedHumanRequest request, Target target, long expected, byte[] payload, UUID trace,
                             Consumer<Integer> beforePublish, Consumer<Decision> afterStage, boolean rollback) {
        var tx = new TransactionTemplate(transactions);
        tx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        return tx.execute(status -> {
            pin(request.context().tenantId());
            guard.forFindingCommand(request.context().tenantId());
            var scope = new HumanSessionAuthorityTransaction.WriteScope(request,
                    HumanSessionAuthorityTransaction.Guard.FINDING_COMMAND, List.of(request.context().tenantId()));
            beforePublish.accept(backendPid());
            var decision = boundaries.withGuarded(scope, proof -> versions.publish(scope, proof, target, expected, payload, trace));
            afterStage.accept(decision);
            if (rollback) status.setRollbackOnly();
            return decision;
        });
    }

    private Optional<StudioPlayerPublication.Published> read(CapturedHumanRequest request, Target target, Long version) {
        var tx = new TransactionTemplate(transactions);
        tx.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        tx.setReadOnly(true);
        return tx.execute(status -> {
            pin(request.context().tenantId());
            return boundaries.withRead(request, proof -> versions.read(request, proof, target, version));
        });
    }

    private void pin(UUID tenant) {
        jdbc.execute("set local role msf_studio_auth_fixture_writer");
        jdbc.queryForObject("select set_config('app.tenant_id',?,true)", String.class, tenant.toString());
    }

    private static CapturedHumanRequest request(UUID tenant, int memberSuffix) {
        var request = mock(CapturedHumanRequest.class);
        var member = UUID.fromString(tenant.toString().substring(0,35) + memberSuffix);
        when(request.context()).thenReturn(new CurrentTenantContext(member, UUID.randomUUID(), tenant, member, 0, 0, 1));
        return request;
    }

    private static byte[] draft(int distance) {
        return draft(SCREEN, distance);
    }

    private static byte[] draft(String screen, int distance) {
        return """
            {"snapshotVersion":1,"scene":{"schemaVersion":1,"screenId":"%s","devices":[]},
            "floorplan":{"walls":[{"id":1,"start":[0,0],"end":[%d,0]}],"zones":[]}}
            """.formatted(screen, distance).getBytes(StandardCharsets.UTF_8);
    }
}
