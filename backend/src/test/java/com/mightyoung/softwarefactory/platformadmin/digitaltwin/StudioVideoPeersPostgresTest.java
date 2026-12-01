package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.time.Instant;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.*;

@EnabledIfEnvironmentVariable(named = "MSF_STUDIO_WRITE_FIXTURE", matches = "1")
class StudioVideoPeersPostgresTest {
    private static final UUID A = UUID.fromString("10000000-0000-4000-8000-000000000001");
    private static final UUID B = UUID.fromString("20000000-0000-4000-8000-000000000001");

    private static DriverManagerDataSource database() {
        return new DriverManagerDataSource(
                "jdbc:postgresql://127.0.0.1:5432/msf_studio_auth_test?options=-c%20role%3Dmsf_studio_auth_fixture_peer",
                "postgres", System.getenv("PGPASSWORD"));
    }

    @Test void replacementWorkerReplaysOnlyTheMatchingOlderPeersAndKeepsTheFenceMonotonic() {
        var db = database();
        var jdbc = new JdbcTemplate(db);
        assertEquals("msf_studio_auth_fixture_peer", jdbc.queryForObject("select current_user", String.class));
        var gateway = new Gateway();
        var first = new StudioVideoPeers(db, gateway);
        var member = UUID.randomUUID();
        var scope = new StudioVideoPeers.Scope(A, member, source());
        var anotherMember = new StudioVideoPeers.Scope(A, UUID.randomUUID(), scope.sourceRef());
        var anotherSource = new StudioVideoPeers.Scope(A, member, source());
        var anotherTenant = new StudioVideoPeers.Scope(B, member, scope.sourceRef());
        var old = open(first, scope, 1);
        var newer = open(first, scope, 4);
        var unaffected = Set.of(open(first, anotherMember, 1), open(first, anotherSource, 1),
                open(first, anotherTenant, 1), newer);

        assertEquals(0, jdbc.queryForObject("select count(*) from public.studio_video_peer", Integer.class));
        var event = UUID.randomUUID();
        gateway.failClose = old;
        assertThrows(RuntimeException.class,
                () -> first.revokeOlderThan(event, A, member, scope.sourceRef(), 4));
        assertTrue(gateway.active.contains(old));

        var replacement = new StudioVideoPeers(database(), gateway);
        int before = gateway.opens;
        assertTrue(replacement.open(scope, 3, deadline(), "offer").isEmpty());
        assertEquals(before, gateway.opens, "stale offer must not reach the gateway");
        gateway.failClose = null;
        replacement.revokeOlderThan(event, A, member, scope.sourceRef(), 4);
        replacement.revokeOlderThan(UUID.randomUUID(), A, member, scope.sourceRef(), 2);
        assertTrue(replacement.open(scope, 3, deadline(), "offer").isEmpty());
        assertEquals(unaffected, gateway.active);
        assertEquals(Set.of(old), gateway.tombstones);

        replacement.close(B, newer);
        assertTrue(gateway.active.contains(newer), "close must not cross the tenant boundary");
        replacement.close(A, newer);
        replacement.close(A, newer);
        assertFalse(gateway.active.contains(newer));
        assertTrue(gateway.tombstones.contains(newer));
    }

    @Test void uncertainAllocationIsRecoveredByItsReservedHandle() {
        var gateway = new Gateway();
        var first = new StudioVideoPeers(database(), gateway);
        var scope = new StudioVideoPeers.Scope(A, UUID.randomUUID(), source());
        gateway.loseAnswer = true;
        assertThrows(RuntimeException.class, () -> open(first, scope, 1));
        assertEquals(1, gateway.active.size(), "fixture simulates an opened peer with an unknown outcome");
        var orphan = gateway.active.iterator().next();
        gateway.failClose = null;
        var replacement = new StudioVideoPeers(database(), gateway);
        assertEquals(1, replacement.expire(scope), "sweep must retry a closing allocation before its deadline");
        assertEquals(0, replacement.expire(scope));
        assertEquals(Set.of(), gateway.active);
        assertEquals(Set.of(orphan), gateway.tombstones);
    }

    @Test void revocationWhileAllocationIsInFlightDoesNotPublishTheAnswer() throws Exception {
        var reserved = new AtomicReference<UUID>();
        var stopped = new AtomicReference<UUID>();
        var entered = new CountDownLatch(1);
        var resume = new CountDownLatch(1);
        var scope = new StudioVideoPeers.Scope(A, UUID.randomUUID(), source());
        var gateway = new StudioVideoPeers.Transport() {
            @Override public String open(StudioVideoPeers.Allocation allocation, String offer) {
                assertFalse(TransactionSynchronizationManager.isActualTransactionActive());
                reserved.set(allocation.peerId());
                entered.countDown();
                try {
                    assertTrue(resume.await(8, TimeUnit.SECONDS));
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new AssertionError(interrupted);
                }
                return "late-answer";
            }

            @Override public void close(UUID tenant, UUID peerId) {
                assertFalse(TransactionSynchronizationManager.isActualTransactionActive());
                assertEquals(A, tenant);
                assertEquals(reserved.get(), peerId);
                stopped.set(peerId);
            }
        };
        var opener = new StudioVideoPeers(database(), gateway);
        var worker = new StudioVideoPeers(database(), gateway);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var pending = pool.submit(() -> opener.open(scope, 1, deadline(), "offer"));
            try {
                assertTrue(entered.await(5, TimeUnit.SECONDS));
                worker.revokeOlderThan(UUID.randomUUID(), A, scope.member(), scope.sourceRef(), 2);
                assertEquals(reserved.get(), stopped.get());
            } finally {
                resume.countDown();
            }
            assertTrue(pending.get(5, TimeUnit.SECONDS).isEmpty(), "a withdrawn in-flight offer returned an answer");
        }
    }

    @Test void durableQueueDrivesExactPeerRecoveryAfterBothWorkersAreReplaced() {
        var url = "jdbc:postgresql://127.0.0.1:5432/msf_studio_auth_test";
        var password = System.getenv("PGPASSWORD");
        var owner = new JdbcTemplate(new DriverManagerDataSource(url, "postgres", password));
        var replayDb = new DriverManagerDataSource(url + "?options=-c%20role%3Dmsf_studio_auth_fixture_replay",
                "postgres", password);
        var gateway = new Gateway();
        var peers = new StudioVideoPeers(database(), gateway);
        var scope = new StudioVideoPeers.Scope(B, UUID.randomUUID(), source());
        var other = new StudioVideoPeers.Scope(B, UUID.randomUUID(), scope.sourceRef());
        var old = open(peers, scope, 1);
        var newer = open(peers, scope, 2);
        var unrelated = open(peers, other, 1);
        var event = UUID.randomUUID();

        owner.update("""
                insert into public.studio_video_revocation(tenant_id,event_id,member_id,source_ref,revoked_epoch)
                values(?,?,?,?,?)
                """, B, event, scope.member(), scope.sourceRef(), 2L);
        gateway.failClose = old;
        assertEquals(new StudioVideoRevocations.Result(1, 0, 1),
                new StudioVideoRevocations(replayDb, peers).replayDue(B));
        assertEquals(Set.of(old, newer, unrelated), gateway.active);
        assertEquals(1, owner.update("""
                update public.studio_video_revocation set next_attempt_at=statement_timestamp()
                where tenant_id=? and event_id=?
                """, B, event));

        gateway.failClose = null;
        var replacement = new StudioVideoRevocations(replayDb, new StudioVideoPeers(database(), gateway));
        assertEquals(new StudioVideoRevocations.Result(1, 1, 0), replacement.replayDue(B));
        assertEquals(new StudioVideoRevocations.Result(0, 0, 0), replacement.replayDue(B));
        assertEquals(Set.of(old), gateway.tombstones);
        assertEquals(Set.of(newer, unrelated), gateway.active);
    }

    private static UUID open(StudioVideoPeers worker, StudioVideoPeers.Scope scope, long epoch) {
        var opened = worker.open(scope, epoch, deadline(), "offer").orElseThrow();
        assertEquals("answer", opened.answer());
        return opened.peerId();
    }

    private static Instant deadline() {
        return Instant.now().plusSeconds(20);
    }

    private static String source() {
        return "vid_" + UUID.randomUUID().toString().replace("-", "");
    }

    private static final class Gateway implements StudioVideoPeers.Transport {
        final Set<UUID> active = new HashSet<>();
        final Set<UUID> tombstones = new HashSet<>();
        UUID failClose;
        boolean loseAnswer;
        int opens;

        @Override public String open(StudioVideoPeers.Allocation allocation, String offer) {
            assertFalse(TransactionSynchronizationManager.isActualTransactionActive());
            assertEquals("offer", offer);
            assertFalse(tombstones.contains(allocation.peerId()));
            active.add(allocation.peerId());
            opens++;
            if (loseAnswer) {
                failClose = allocation.peerId();
                throw new IllegalStateException("answer lost after allocation");
            }
            return "answer";
        }

        @Override public void close(UUID tenant, UUID peerId) {
            assertFalse(TransactionSynchronizationManager.isActualTransactionActive());
            if (peerId.equals(failClose)) throw new IllegalStateException("close not confirmed");
            active.remove(peerId);
            tombstones.add(peerId);
        }
    }
}
