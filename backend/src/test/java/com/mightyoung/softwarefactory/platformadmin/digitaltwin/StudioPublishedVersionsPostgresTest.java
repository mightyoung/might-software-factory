package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.authorization.ManagedSessionSensitiveSecurityTransaction;
import com.mightyoung.softwarefactory.authorization.PostgresAuthorizationWriteGuard;
import com.mightyoung.softwarefactory.identity.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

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

    @Test void realVersionsRespectScreenGrantsVersionPinningAndAuditRollback() {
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
        assertEquals(2, jdbc.queryForObject("select count(*) from public.audit_event where tenant_id=? and action='studio.publication.append'", Integer.class, A));
        var immutable = assertThrows(org.springframework.dao.DataIntegrityViolationException.class, () -> jdbc.update(
                "update public.studio_publication set canonical_bytes=canonical_bytes where tenant_id=? and screen_key=?", A, SCREEN));
        assertEquals("23514", ((java.sql.SQLException) immutable.getMostSpecificCause()).getSQLState());
        var badDigest = assertThrows(org.springframework.dao.DataIntegrityViolationException.class, () -> jdbc.update(
                StudioPublishedVersions.INSERT_SQL, A, SCREEN, 3L, "0".repeat(64), StudioDraftDecoder.decode(second).canonicalBytes()));
        assertEquals("23514", ((java.sql.SQLException) badDigest.getMostSpecificCause()).getSQLState());
    }

    private Decision publish(CapturedHumanRequest request, Target target, long expected, byte[] payload, UUID trace) {
        var tx = new TransactionTemplate(transactions);
        tx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        return tx.execute(status -> {
            pin(request.context().tenantId());
            guard.forFindingCommand(request.context().tenantId());
            var scope = new HumanSessionAuthorityTransaction.WriteScope(request,
                    HumanSessionAuthorityTransaction.Guard.FINDING_COMMAND, List.of(request.context().tenantId()));
            return boundaries.withGuarded(scope, proof -> versions.publish(scope, proof, target, expected, payload, trace));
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
        return """
            {"snapshotVersion":1,"scene":{"schemaVersion":1,"screenId":"published-floor","devices":[]},
            "floorplan":{"walls":[{"id":1,"start":[0,0],"end":[%d,0]}],"zones":[]}}
            """.formatted(distance).getBytes(StandardCharsets.UTF_8);
    }
}
