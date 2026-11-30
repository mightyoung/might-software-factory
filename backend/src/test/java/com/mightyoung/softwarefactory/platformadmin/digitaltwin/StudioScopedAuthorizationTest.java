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
import java.util.List;
import java.util.UUID;

import static com.mightyoung.softwarefactory.identity.SessionSensitiveContracts.Enforcement.ENFORCING;
import static com.mightyoung.softwarefactory.identity.SessionSensitiveContracts.Enforcement.OFF;
import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPublicationPolicy.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class StudioScopedAuthorizationTest {
    private final UUID tenant = UUID.randomUUID();
    private final UUID member = UUID.randomUUID();
    private final DataSource source = mock(DataSource.class);
    private final Connection connection = mock(Connection.class);
    private final ConnectionHolder holder = new ConnectionHolder(connection);
    private final HumanSessionAuthorityTransaction callers = mock(HumanSessionAuthorityTransaction.class);
    private final CurrentHumanSessionAuthority human = mock(CurrentHumanSessionAuthority.class);
    private final CapturedHumanRequest request = mock(CapturedHumanRequest.class);
    private final CheckedHumanSessionAuthority checked = mock(CheckedHumanSessionAuthority.class);
    private final HumanSessionAuthorityTransaction.GuardedBoundary write = mock(HumanSessionAuthorityTransaction.GuardedBoundary.class);
    private final HumanSessionAuthorityTransaction.ReadBoundary read = mock(HumanSessionAuthorityTransaction.ReadBoundary.class);
    private final StudioScopedAuthorization authorization = new StudioScopedAuthorization(source, callers, human);
    private final Target floor = new Target(tenant, "floor");
    private HumanSessionAuthorityTransaction.WriteScope scope;

    @BeforeEach
    void bind() {
        when(request.context()).thenReturn(new CurrentTenantContext(UUID.randomUUID(), UUID.randomUUID(), tenant, member, 1, 2, 3));
        scope = new HumanSessionAuthorityTransaction.WriteScope(request, HumanSessionAuthorityTransaction.Guard.FINDING_COMMAND, List.of(tenant));
        holder.setSynchronizedWithTransaction(true);
        TransactionSynchronizationManager.bindResource(source, holder);
        when(human.requireGuardedCheckedCurrent(scope, write)).thenReturn(checked);
        when(human.requireReadCheckedCurrent(request, read)).thenReturn(checked);
        when(checked.enforcement()).thenReturn(ENFORCING);
        when(checked.observedAt(scope, write)).thenReturn(Instant.EPOCH);
        when(checked.observedAt(request, read)).thenReturn(Instant.EPOCH);
    }

    @AfterEach
    void unbind() {
        TransactionSynchronizationManager.unbindResourceIfPossible(source);
    }

    @Test
    void publisherProvesSessionAndTenantGrantBeforeLookingUpScreen() throws Exception {
        var grant = result(StudioScopedAuthorization.PUBLISH_SQL, true);
        var screen = result(StudioScopedAuthorization.ACTIVE_SCREEN_SQL, true);
        authorization.requirePublish(scope, write, floor);
        var sequence = inOrder(callers, human, connection);
        sequence.verify(callers).requireGuarded(scope, write, source, connection);
        sequence.verify(human).requireGuardedCheckedCurrent(scope, write);
        sequence.verify(connection).prepareStatement(StudioScopedAuthorization.PUBLISH_SQL);
        sequence.verify(connection).prepareStatement(StudioScopedAuthorization.ACTIVE_SCREEN_SQL);
        verify(grant).setObject(1, tenant);
        verify(grant).setObject(2, member);
        verify(screen).setObject(1, tenant);
        verify(screen).setObject(2, "floor");
        assertFalse(holder.isRollbackOnly());
    }

    @Test
    void deniedPublisherNeverQueriesWhetherScreenExists() throws Exception {
        result(StudioScopedAuthorization.PUBLISH_SQL, false);
        assertThrows(Forbidden.class, () -> authorization.requirePublish(scope, write, floor));
        verify(connection, never()).prepareStatement(StudioScopedAuthorization.ACTIVE_SCREEN_SQL);
        assertTrue(holder.isRollbackOnly());
    }

    @Test
    void playerRequiresExactScreenAndHasNoPublishFallback() throws Exception {
        var statement = result(StudioScopedAuthorization.READ_SQL, false);
        assertThrows(Forbidden.class, () -> authorization.requireRead(request, read, new Target(tenant, "other")));
        verify(statement).setObject(1, tenant);
        verify(statement).setObject(2, member);
        verify(statement).setObject(3, "other");
        verify(connection, never()).prepareStatement(StudioScopedAuthorization.PUBLISH_SQL);
    }

    @Test
    void playerAcceptsOnlyTheRequestedBinding() throws Exception {
        var statement = result(StudioScopedAuthorization.READ_SQL, true);
        authorization.requireRead(request, read, floor);
        verify(statement).setObject(3, "floor");
        assertFalse(holder.isRollbackOnly());
    }

    @Test
    void otherTenantAndNonEnforcingSessionNeverReadGrantTables() {
        assertThrows(Forbidden.class, () -> authorization.requireRead(request, read, new Target(UUID.randomUUID(), "floor")));
        holder.reset();
        when(checked.enforcement()).thenReturn(OFF);
        assertThrows(SessionSensitiveException.class, () -> authorization.requirePublish(scope, write, floor));
        verifyNoInteractions(connection);
    }

    @Test
    void changedConnectionCannotUseAnOtherwisePositiveGrant() throws Exception {
        var statement = result(StudioScopedAuthorization.PUBLISH_SQL, true);
        var rows = statement.executeQuery();
        when(rows.getObject(1)).thenAnswer(call -> {
            TransactionSynchronizationManager.unbindResource(source);
            TransactionSynchronizationManager.bindResource(source, new ConnectionHolder(mock(Connection.class)));
            return true;
        });
        assertThrows(SessionSensitiveException.class, () -> authorization.requirePublish(scope, write, floor));
        verify(connection, never()).prepareStatement(StudioScopedAuthorization.ACTIVE_SCREEN_SQL);
        assertTrue(holder.isRollbackOnly());
    }

    @Test
    void databaseFailurePoisonsTheCallerTransaction() throws Exception {
        when(connection.prepareStatement(StudioScopedAuthorization.READ_SQL)).thenThrow(new SQLException("private details"));
        assertThrows(SessionSensitiveException.class, () -> authorization.requireRead(request, read, floor));
        assertTrue(holder.isRollbackOnly());
    }

    private PreparedStatement result(String sql, boolean value) throws SQLException {
        var statement = mock(PreparedStatement.class);
        var rows = mock(ResultSet.class);
        when(connection.prepareStatement(sql)).thenReturn(statement);
        when(statement.executeQuery()).thenReturn(rows);
        when(rows.next()).thenReturn(true, false);
        when(rows.getObject(1)).thenReturn(value);
        return statement;
    }
}
