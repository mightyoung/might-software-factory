package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.authorization.ManagedSessionSensitiveSecurityTransaction;
import com.mightyoung.softwarefactory.authorization.PostgresAuthorizationWriteGuard;
import com.mightyoung.softwarefactory.identity.CapturedHumanRequest;
import com.mightyoung.softwarefactory.identity.CheckedHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentTenantContext;
import com.mightyoung.softwarefactory.identity.HumanSessionAuthorityTransaction;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

import static com.mightyoung.softwarefactory.identity.SessionSensitiveContracts.Enforcement.ENFORCING;
import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioAccessChanges.Action.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

@EnabledIfEnvironmentVariable(named = "MSF_STUDIO_WRITE_FIXTURE", matches = "1")
class StudioAccessChangesPostgresTest {
    private static final UUID TENANT = UUID.fromString("10000000-0000-4000-8000-000000000001");
    private static final UUID MEMBER = UUID.fromString("10000000-0000-4000-8000-000000000002");
    private static final UUID OTHER = UUID.fromString("20000000-0000-4000-8000-000000000002");
    private static final UUID ACTOR = UUID.fromString("30000000-0000-4000-8000-000000000002");
    private static final UUID REJECT_AUDIT = UUID.fromString("ffffffff-ffff-4fff-8fff-ffffffffffff");

    @Test
    void databaseCommitsEpochAndAuditTogetherAndRollsBackOnFailedAudit() {
        var source = new DriverManagerDataSource("jdbc:postgresql://127.0.0.1:5432/msf_studio_auth_test", "postgres", System.getenv("PGPASSWORD"));
        var jdbc = new JdbcTemplate(source);
        assertEquals(18, jdbc.queryForObject("select current_setting('server_version_num')::int/10000", Integer.class));
        assertEquals("msf-studio-write-pg18-fixture-v1", jdbc.queryForObject("select id from public.studio_write_fixture", String.class));

        var transactions = new DataSourceTransactionManager(source);
        var tx = new TransactionTemplate(transactions);
        tx.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        var guard = new PostgresAuthorizationWriteGuard(source);
        var boundaries = new ManagedSessionSensitiveSecurityTransaction(source, transactions, guard);
        var request = mock(CapturedHumanRequest.class);
        when(request.context()).thenReturn(new CurrentTenantContext(ACTOR, UUID.randomUUID(), TENANT, UUID.randomUUID(), 0, 0, 1));
        var human = mock(CurrentHumanSessionAuthority.class);
        when(human.requireGuardedCheckedCurrent(any(), any())).thenAnswer(call -> {
            var checked = mock(CheckedHumanSessionAuthority.class);
            when(checked.enforcement()).thenReturn(ENFORCING);
            var scope = call.getArgument(0, HumanSessionAuthorityTransaction.WriteScope.class);
            var proof = call.getArgument(1, HumanSessionAuthorityTransaction.GuardedBoundary.class);
            when(checked.observedAt(scope, proof)).thenReturn(Instant.EPOCH);
            return checked;
        });
        // This isolates database write/rollback proof. No real management entitlement is supplied or proven.
        var changes = new StudioAccessChanges(source, boundaries, human, mock(StudioAccessChanges.ManagerCheck.class));

        assertTrue(apply(tx, jdbc, guard, boundaries, request, changes, new StudioAccessChanges.Change(MEMBER, "floor", GRANT_READ, UUID.randomUUID())));
        assertFalse(apply(tx, jdbc, guard, boundaries, request, changes, new StudioAccessChanges.Change(MEMBER, "floor", GRANT_READ, UUID.randomUUID())));
        assertThrows(StudioPublicationPolicy.Forbidden.class, () -> apply(tx, jdbc, guard, boundaries, request, changes,
                new StudioAccessChanges.Change(OTHER, "floor", GRANT_READ, UUID.randomUUID())));
        assertThrows(SessionSensitiveException.class, () -> apply(tx, jdbc, guard, boundaries, request, changes,
                new StudioAccessChanges.Change(MEMBER, "floor", REVOKE_READ, REJECT_AUDIT)));

        assertEquals(1, jdbc.queryForObject("select count(*) from public.studio_screen_player_reader", Integer.class));
        assertEquals(1L, jdbc.queryForObject("select auth_epoch from public.tenant_member where tenant_id=? and id=?", Long.class, TENANT, MEMBER));
        assertEquals(1, jdbc.queryForObject("select count(*) from public.audit_event where actor_id=? and action='studio.access.grant_read'", Integer.class, ACTOR));

        assertTrue(apply(tx, jdbc, guard, boundaries, request, changes,
                new StudioAccessChanges.Change(MEMBER, "floor", REVOKE_READ, UUID.randomUUID())));
        assertEquals(0, jdbc.queryForObject("select count(*) from public.studio_screen_player_reader", Integer.class));
        assertEquals(2L, jdbc.queryForObject("select auth_epoch from public.tenant_member where tenant_id=? and id=?", Long.class, TENANT, MEMBER));
        assertEquals(2, jdbc.queryForObject("select count(*) from public.audit_event where actor_id=?", Integer.class, ACTOR));
    }

    private static boolean apply(TransactionTemplate tx, JdbcTemplate jdbc, PostgresAuthorizationWriteGuard guard,
                                 HumanSessionAuthorityTransaction boundaries, CapturedHumanRequest request,
                                 StudioAccessChanges changes, StudioAccessChanges.Change change) {
        return Boolean.TRUE.equals(tx.execute(status -> {
            jdbc.execute("set local role msf_studio_auth_fixture_writer");
            jdbc.queryForObject("select set_config('app.tenant_id',?,true)", String.class, TENANT.toString());
            guard.forGlobalSecurityChange(List.of(TENANT));
            var scope = new HumanSessionAuthorityTransaction.WriteScope(request,
                    HumanSessionAuthorityTransaction.Guard.GLOBAL_SECURITY, List.of(TENANT));
            return boundaries.withGuarded(scope, proof -> changes.apply(scope, proof, change));
        }));
    }
}
