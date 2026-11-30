package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.CapturedHumanRequest;
import com.mightyoung.softwarefactory.identity.CheckedHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentTenantContext;
import com.mightyoung.softwarefactory.identity.HumanSessionAuthorityTransaction;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.ConnectionHolder;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;

import static com.mightyoung.softwarefactory.identity.SessionSensitiveContracts.Enforcement.ENFORCING;
import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioAccessChanges.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class StudioAccessChangesTest {
    private final UUID tenant = UUID.randomUUID();
    private final UUID actor = UUID.randomUUID();
    private final UUID caller = UUID.randomUUID();
    private final UUID member = UUID.randomUUID();
    private final UUID trace = UUID.randomUUID();
    private final DataSource source = mock(DataSource.class);
    private final Connection connection = mock(Connection.class);
    private final ConnectionHolder holder = new ConnectionHolder(connection);
    private final HumanSessionAuthorityTransaction boundaries = mock(HumanSessionAuthorityTransaction.class);
    private final CurrentHumanSessionAuthority human = mock(CurrentHumanSessionAuthority.class);
    private final ManagerCheck manager = mock(ManagerCheck.class);
    private final CapturedHumanRequest request = mock(CapturedHumanRequest.class);
    private final CheckedHumanSessionAuthority checked = mock(CheckedHumanSessionAuthority.class);
    private final HumanSessionAuthorityTransaction.GuardedBoundary proof = mock(HumanSessionAuthorityTransaction.GuardedBoundary.class);
    private final StudioAccessChanges command = new StudioAccessChanges(source, boundaries, human, manager);
    private HumanSessionAuthorityTransaction.WriteScope scope;

    @BeforeEach
    void bind() {
        when(request.context()).thenReturn(new CurrentTenantContext(actor, UUID.randomUUID(), tenant, caller, 1, 2, 3));
        scope = new HumanSessionAuthorityTransaction.WriteScope(request, HumanSessionAuthorityTransaction.Guard.GLOBAL_SECURITY, List.of(tenant));
        holder.setSynchronizedWithTransaction(true);
        TransactionSynchronizationManager.bindResource(source, holder);
        when(human.requireGuardedCheckedCurrent(scope, proof)).thenReturn(checked);
        when(checked.enforcement()).thenReturn(ENFORCING);
        when(checked.observedAt(scope, proof)).thenReturn(Instant.EPOCH);
    }

    @AfterEach
    void unbind() {
        TransactionSynchronizationManager.unbindResourceIfPossible(source);
    }

    @Test
    void singleScreenGrantUsesSessionTenantThenChangesEpochAndAudits() throws SQLException {
        query(ACTIVE_MEMBER_SQL, true);
        query(StudioScopedAuthorization.ACTIVE_SCREEN_SQL, true);
        var mutation = update(GRANT_READ_SQL, 1);
        var epoch = update(ADVANCE_EPOCH_SQL, 1);
        var audit = update(AUDIT_SQL, 1);
        assertTrue(command.apply(scope, proof, new Change(member, "floor", Action.GRANT_READ, trace)));
        var order = inOrder(boundaries, human, manager, connection);
        order.verify(boundaries).requireGuarded(scope, proof, source, connection);
        order.verify(human).requireGuardedCheckedCurrent(scope, proof);
        order.verify(manager).requireManager(scope, proof, source, connection);
        order.verify(connection).prepareStatement(ACTIVE_MEMBER_SQL);
        order.verify(connection).prepareStatement(StudioScopedAuthorization.ACTIVE_SCREEN_SQL);
        order.verify(connection).prepareStatement(GRANT_READ_SQL);
        order.verify(connection).prepareStatement(ADVANCE_EPOCH_SQL);
        order.verify(connection).prepareStatement(AUDIT_SQL);
        verify(mutation).setObject(1, tenant);
        verify(mutation).setObject(2, "floor");
        verify(mutation).setObject(3, member);
        verify(epoch).setObject(1, tenant);
        verify(epoch).setObject(2, member);
        verify(audit).setObject(3, actor);
        verify(audit).setObject(4, "studio.access.grant_read");
        verify(audit).setObject(5, member);
        verify(audit).setObject(6, "floor");
        verify(audit).setObject(7, trace.toString());
        verify(audit).setObject(8, Instant.EPOCH.atOffset(ZoneOffset.UTC));
    }

    @Test
    void deniedManagerQueryNeverTouchesMembershipOrAssignments() {
        doThrow(new StudioPublicationPolicy.Forbidden()).when(manager).requireManager(scope, proof, source, connection);
        assertThrows(StudioPublicationPolicy.Forbidden.class,
                () -> command.apply(scope, proof, new Change(member, null, Action.REVOKE_PUBLISH, trace)));
        verifyNoInteractions(connection);
        assertTrue(holder.isRollbackOnly());
    }

    @Test
    void repeatRevokeDoesNotAdvanceEpochOrLeaveSuccessAudit() throws SQLException {
        update(REVOKE_READ_SQL, 0);
        assertFalse(command.apply(scope, proof, new Change(member, "floor", Action.REVOKE_READ, trace)));
        verify(connection, never()).prepareStatement(ADVANCE_EPOCH_SQL);
        verify(connection, never()).prepareStatement(AUDIT_SQL);
        verify(connection, never()).prepareStatement(StudioScopedAuthorization.ACTIVE_SCREEN_SQL);
    }

    @Test
    void auditFailureMarksEntireMutationForRollback() throws SQLException {
        update(REVOKE_PUBLISH_SQL, 1);
        update(ADVANCE_EPOCH_SQL, 1);
        when(connection.prepareStatement(AUDIT_SQL)).thenThrow(new SQLException("internal"));
        var error = assertThrows(SessionSensitiveException.class,
                () -> command.apply(scope, proof, new Change(member, null, Action.REVOKE_PUBLISH, trace)));
        assertEquals(SessionSensitiveException.Reason.UNAVAILABLE, error.reason());
        assertTrue(holder.isRollbackOnly());
    }

    @Test
    void inactiveSubjectOrRetiredScreenCannotReceiveGrant() throws SQLException {
        query(ACTIVE_MEMBER_SQL, true);
        query(StudioScopedAuthorization.ACTIVE_SCREEN_SQL, false);
        assertThrows(StudioPublicationPolicy.Forbidden.class,
                () -> command.apply(scope, proof, new Change(member, "floor", Action.GRANT_READ, trace)));
        verify(connection, never()).prepareStatement(GRANT_READ_SQL);
    }

    @Test
    void commandGuardIsNotAManagementGuard() {
        var wrong = new HumanSessionAuthorityTransaction.WriteScope(request,
                HumanSessionAuthorityTransaction.Guard.FINDING_COMMAND, List.of(tenant));
        assertThrows(SessionSensitiveException.class,
                () -> command.apply(wrong, proof, new Change(member, null, Action.GRANT_PUBLISH, trace)));
        verifyNoInteractions(manager, connection);
        assertTrue(holder.isRollbackOnly());
    }

    @Test
    void registerAndRetireUseSameScreenAuditIdentityAndDoNotAdvanceMemberEpoch() throws SQLException {
        var register = update(REGISTER_SCREEN_SQL, 1);
        var retire = update(RETIRE_SCREEN_SQL, 1);
        var firstAudit = mock(PreparedStatement.class);
        var secondAudit = mock(PreparedStatement.class);
        when(connection.prepareStatement(SCREEN_AUDIT_SQL)).thenReturn(firstAudit, secondAudit);
        when(firstAudit.executeUpdate()).thenReturn(1);
        when(secondAudit.executeUpdate()).thenReturn(1);
        assertTrue(command.changeScreen(scope, proof, "floor", ScreenAction.REGISTER, trace));
        assertTrue(command.changeScreen(scope, proof, "floor", ScreenAction.RETIRE, trace));
        verify(register).setObject(1, tenant);
        verify(retire).setObject(2, tenant);
        verify(firstAudit).setObject(4, "studio.screen.register");
        verify(secondAudit).setObject(4, "studio.screen.retire");
        var auditId = org.mockito.ArgumentCaptor.forClass(UUID.class);
        verify(firstAudit).setObject(eq(5), auditId.capture());
        verify(secondAudit).setObject(5, auditId.getValue());
        verify(connection, never()).prepareStatement(ADVANCE_EPOCH_SQL);
    }

    @Test
    void retiredKeyCannotBeRegisteredAgainAndRepeatedRetireDoesNotAudit() throws SQLException {
        update(RETIRE_SCREEN_SQL, 0);
        query(KNOWN_SCREEN_SQL, true);
        assertFalse(command.changeScreen(scope, proof, "floor", ScreenAction.RETIRE, trace));
        update(REGISTER_SCREEN_SQL, 0);
        query(StudioScopedAuthorization.ACTIVE_SCREEN_SQL, false);
        assertThrows(StudioPublicationPolicy.Forbidden.class,
                () -> command.changeScreen(scope, proof, "floor", ScreenAction.REGISTER, trace));
        verify(connection, never()).prepareStatement(SCREEN_AUDIT_SQL);
        assertTrue(holder.isRollbackOnly());
    }

    @Test
    void dedicatedManagerAuthorizationBindsTheVerifiedMemberAndDeniesBeforeScreenAccess() throws SQLException {
        var sql = mock(PreparedStatement.class);
        var rows = mock(ResultSet.class);
        when(connection.prepareStatement(StudioAccessManager.MANAGER_SQL)).thenReturn(sql);
        when(sql.executeQuery()).thenReturn(rows);
        when(rows.next()).thenReturn(true, false);
        when(rows.getObject(1)).thenReturn(false);
        var secured = new StudioAccessChanges(source, boundaries, human, new StudioAccessManager(boundaries));
        assertThrows(StudioPublicationPolicy.Forbidden.class,
                () -> secured.changeScreen(scope, proof, "floor", ScreenAction.REGISTER, trace));
        verify(sql).setObject(1, tenant);
        verify(sql).setObject(2, caller);
        verify(connection, never()).prepareStatement(REGISTER_SCREEN_SQL);
        assertTrue(holder.isRollbackOnly());
    }

    private PreparedStatement update(String sql, int changes) throws SQLException {
        var prepared = mock(PreparedStatement.class);
        when(connection.prepareStatement(sql)).thenReturn(prepared);
        when(prepared.executeUpdate()).thenReturn(changes);
        return prepared;
    }

    private void query(String sql, boolean grant) throws SQLException {
        var prepared = mock(PreparedStatement.class);
        var rows = mock(ResultSet.class);
        when(connection.prepareStatement(sql)).thenReturn(prepared);
        when(prepared.executeQuery()).thenReturn(rows);
        when(rows.next()).thenReturn(true, false);
        when(rows.getObject(1)).thenReturn(grant);
    }
}
