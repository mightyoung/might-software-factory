package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.CapturedHumanRequest;
import com.mightyoung.softwarefactory.identity.CurrentTenantContext;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class StudioPlaybackSessionsTest {
    private static final UUID TENANT = UUID.randomUUID();
    private static final UUID A = UUID.randomUUID();
    private static final UUID B = UUID.randomUUID();
    private static final Instant NOW = Instant.parse("2026-12-01T00:00:00Z");
    private static final String SCREEN = "plant";
    private static final String ONE = "vid_" + "1".repeat(32);
    private static final String TWO = "vid_" + "2".repeat(32);
    private final CapturedHumanRequest a = request(TENANT, A);
    private final CapturedHumanRequest b = request(TENANT, B);
    private final List<String> opened = new ArrayList<>();
    private final List<String> closed = new ArrayList<>();
    private boolean allowed = true;
    private Runnable duringOpen = () -> {};
    private final StudioPlaybackSessions sessions = new StudioPlaybackSessions(
            (request, screen, version) -> {
                assertEquals(SCREEN, screen);
                if (version == 1 && (request != a || allowed)) return Optional.of(ONE);
                if (version == 2) return Optional.of(TWO);
                return Optional.empty();
            },
            (tenant, ref, deadline) -> {
                assertEquals(TENANT, tenant);
                assertTrue(deadline.isAfter(NOW));
                assertFalse(deadline.isAfter(NOW.plusSeconds(20)));
                var label = ref + ":" + opened.size();
                opened.add(label);
                duringOpen.run();
                return () -> closed.add(label);
            }, Clock.fixed(NOW, ZoneOffset.UTC));

    @Test void exactVersionNeverFallsBackAndEachViewerOwnsOnePeer() {
        assertTrue(sessions.open(a, SCREEN, 3).isEmpty());
        var a1 = sessions.open(a, SCREEN, 1).orElseThrow();
        var b1 = sessions.open(b, SCREEN, 1).orElseThrow();
        a1.close();
        var a2 = sessions.open(a, SCREEN, 2).orElseThrow();
        a1.close();
        assertEquals(List.of(ONE + ":0", ONE + ":1", TWO + ":2"), opened);
        assertEquals(List.of(ONE + ":0"), closed);
        sessions.sourceGrantRevoked(TENANT, B, ONE);
        assertEquals(List.of(ONE + ":0", ONE + ":1"), closed);
        b1.close();
        a2.close();
        assertEquals(opened, closed);
    }

    @Test void retirementOfOneGrantStopsOnlyThatMembersPeerAndDeniesReopen() {
        sessions.open(a, SCREEN, 1).orElseThrow();
        sessions.open(b, SCREEN, 1).orElseThrow();
        allowed = false;
        sessions.sourceGrantRevoked(UUID.randomUUID(), A, ONE);
        assertTrue(closed.isEmpty());
        sessions.sourceGrantRevoked(TENANT, A, ONE);
        sessions.sourceGrantRevoked(TENANT, A, ONE);
        assertEquals(List.of(ONE + ":0"), closed);
        assertTrue(sessions.open(a, SCREEN, 1).isEmpty());
        assertEquals(2, opened.size());
    }

    @Test void revocationWhilePeerIsOpeningClosesItBeforeUse() {
        duringOpen = () -> sessions.sourceGrantRevoked(TENANT, A, ONE);
        assertTrue(sessions.open(a, SCREEN, 1).isEmpty());
        assertEquals(opened, closed);
    }

    @Test void lostAuthoritativeGrantAfterOpeningClosesPeerEvenWithoutNotification() {
        duringOpen = () -> allowed = false;
        assertTrue(sessions.open(a, SCREEN, 1).isEmpty());
        assertEquals(opened, closed);
    }

    @Test void bindingIsRecheckedOnLiveRequestAndPeerLifetimeIsCappedBySession() {
        when(a.absoluteExpiresAt()).thenReturn(NOW);
        assertThrows(SessionSensitiveException.class, () -> sessions.open(a, SCREEN, 1));
        assertTrue(opened.isEmpty());
        doThrow(SessionSensitiveException.rejected()).when(b).requireCurrent();
        assertThrows(SessionSensitiveException.class, () -> sessions.open(b, SCREEN, 1));
        assertTrue(opened.isEmpty());
    }

    private static CapturedHumanRequest request(UUID tenant, UUID member) {
        var request = mock(CapturedHumanRequest.class);
        when(request.context()).thenReturn(new CurrentTenantContext(member, member, tenant, member, 0, 0, 1));
        when(request.absoluteExpiresAt()).thenReturn(NOW.plusSeconds(20));
        return request;
    }
}
