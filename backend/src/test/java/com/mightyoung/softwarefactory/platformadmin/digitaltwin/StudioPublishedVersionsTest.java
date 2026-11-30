package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.*;
import org.junit.jupiter.api.*;
import org.springframework.jdbc.datasource.ConnectionHolder;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import javax.sql.DataSource;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import java.util.UUID;

import static com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPublicationPolicy.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class StudioPublishedVersionsTest {
    private final UUID tenant = UUID.randomUUID();
    private final UUID trace = UUID.randomUUID();
    private final Target target = new Target(tenant, "floor");
    private final DataSource source = mock(DataSource.class);
    private final Connection connection = mock(Connection.class);
    private final ConnectionHolder holder = new ConnectionHolder(connection);
    private final HumanSessionAuthorityTransaction boundaries = mock(HumanSessionAuthorityTransaction.class);
    private final StudioScopedAuthorization authorization = mock(StudioScopedAuthorization.class);
    private final CapturedHumanRequest request = mock(CapturedHumanRequest.class);
    private final HumanSessionAuthorityTransaction.GuardedBoundary proof = mock(HumanSessionAuthorityTransaction.GuardedBoundary.class);
    private final HumanSessionAuthorityTransaction.ReadBoundary readProof = mock(HumanSessionAuthorityTransaction.ReadBoundary.class);
    private final StudioPublishedVersions versions = new StudioPublishedVersions(source, boundaries, authorization);
    private final WriteFixture fixture = new WriteFixture();
    private HumanSessionAuthorityTransaction.WriteScope scope;

    @BeforeEach void bind() {
        when(request.context()).thenReturn(new CurrentTenantContext(UUID.randomUUID(), UUID.randomUUID(), tenant, UUID.randomUUID(), 0, 0, 1));
        scope = new HumanSessionAuthorityTransaction.WriteScope(request, HumanSessionAuthorityTransaction.Guard.FINDING_COMMAND, List.of(tenant));
        when(proof.observedAt()).thenReturn(java.time.Instant.EPOCH);
        holder.setSynchronizedWithTransaction(true);
        TransactionSynchronizationManager.bindResource(source, holder);
    }

    @AfterEach void unbind() { TransactionSynchronizationManager.unbindResourceIfPossible(source); }

    @Test void denyBeforeAnyStorageAccess() {
        doThrow(new Forbidden()).when(authorization).requirePublish(scope, proof, target);
        assertThrows(Forbidden.class, () -> versions.publish(scope, proof, target, 0, null, trace));
        verifyNoInteractions(connection);
        assertTrue(holder.isRollbackOnly());
    }

    @Test void firstAppendLocksBeforeHeadReadAndAuditsCanonicalDigest() throws SQLException {
        fixture.emptyHead();
        var insert = statement(StudioPublishedVersions.INSERT_SQL);
        var audit = statement(StudioPublishedVersions.AUDIT_SQL);
        when(insert.executeUpdate()).thenReturn(1);
        when(audit.executeUpdate()).thenReturn(1);
        var decision = versions.publish(scope, proof, target, 0, draft(), trace);
        assertEquals(1, decision.version());
        var order = inOrder(authorization, connection);
        order.verify(authorization).requirePublish(scope, proof, target);
        order.verify(connection).prepareStatement(StudioPublishedVersions.LOCK_SQL);
        order.verify(connection).prepareStatement(StudioPublishedVersions.HEAD_SQL);
        order.verify(connection).prepareStatement(StudioPublishedVersions.INSERT_SQL);
        order.verify(connection).prepareStatement(StudioPublishedVersions.AUDIT_SQL);
        verify(insert).setObject(4, decision.canonicalSha256());
        verify(audit).setObject(7, decision.canonicalSha256());
    }

    @Test void auditFailurePoisonsBorrowedTransaction() throws SQLException {
        fixture.emptyHead();
        when(statement(StudioPublishedVersions.INSERT_SQL).executeUpdate()).thenReturn(1);
        when(connection.prepareStatement(StudioPublishedVersions.AUDIT_SQL)).thenThrow(new SQLException("unavailable"));
        assertThrows(SessionSensitiveException.class, () -> versions.publish(scope, proof, target, 0, draft(), trace));
        assertTrue(holder.isRollbackOnly());
    }

    @Test void exactReadUsesStoredCanonicalBytesOnlyAfterPlayerAuthorization() throws SQLException {
        var row = mock(ResultSet.class);
        var decoded = StudioDraftDecoder.decode(draft());
        var query = statement(StudioPublishedVersions.EXACT_SQL);
        when(query.executeQuery()).thenReturn(row);
        when(row.next()).thenReturn(true, false);
        when(row.getLong(1)).thenReturn(7L);
        when(row.getString(2)).thenReturn(decoded.facts().canonicalSha256());
        when(row.getBytes(3)).thenReturn(decoded.canonicalBytes());
        var publication = versions.read(request, readProof, target, 7L).orElseThrow();
        assertEquals(7L, publication.version());
        assertArrayEquals(decoded.canonicalBytes(), publication.canonicalBytes());
        verify(query).setObject(3, 7L);
        var order = inOrder(authorization, connection);
        order.verify(authorization).requireRead(request, readProof, target);
        order.verify(connection).prepareStatement(StudioPublishedVersions.EXACT_SQL);
    }

    private static byte[] draft() {
        return """
                {"snapshotVersion":1,"scene":{"schemaVersion":1,"screenId":"floor","devices":[]},
                "floorplan":{"walls":[],"zones":[]}}
                """.getBytes(StandardCharsets.UTF_8);
    }

    private PreparedStatement statement(String text) throws SQLException {
        var prepared = mock(PreparedStatement.class);
        when(connection.prepareStatement(text)).thenReturn(prepared);
        return prepared;
    }

    private final class WriteFixture {
        void emptyHead() throws SQLException {
            var lock = mock(ResultSet.class);
            var head = mock(ResultSet.class);
            when(statement(StudioPublishedVersions.LOCK_SQL).executeQuery()).thenReturn(lock);
            when(lock.next()).thenReturn(true, false);
            when(statement(StudioPublishedVersions.HEAD_SQL).executeQuery()).thenReturn(head);
        }
    }
}
