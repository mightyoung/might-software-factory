package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.CapturedHumanRequest;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;

import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.function.Predicate;

/** Dormant, process-local lifecycle. No endpoint, broker adapter or timer is installed here. */
final class StudioPlaybackSessions {
    private static final int MAX_LEASES = 128;
    private static final long MAX_LEASE_SECONDS = 30;

    @FunctionalInterface
    interface SourceLookup {
        // Fresh authoritative Player read, not a cached permission or client-supplied source reference.
        Optional<String> read(CapturedHumanRequest request, String screenKey, long version);
    }

    @FunctionalInterface
    interface PerViewerBroker {
        // Enforce the absolute deadline without browser cooperation, and close only this peer, not shared ingest.
        // Failure to return a handle must leave no running peer.
        Peer open(UUID tenant, String sourceRef, Instant deadline);
    }

    @FunctionalInterface
    interface Peer {
        // Idempotent for this peer, including if a previous attempt succeeded but lost its response.
        void close();
    }

    private final SourceLookup lookup;
    private final PerViewerBroker broker;
    private final Clock clock;
    private final Set<Lease> leases = new HashSet<>();

    StudioPlaybackSessions(StudioPlayerReads reads, PerViewerBroker broker, Clock clock) {
        this(reads::readSceneVideoSource, broker, clock);
    }

    StudioPlaybackSessions(SourceLookup lookup, PerViewerBroker broker, Clock clock) {
        this.lookup = Objects.requireNonNull(lookup);
        this.broker = Objects.requireNonNull(broker);
        this.clock = Objects.requireNonNull(clock);
    }

    Optional<Lease> open(CapturedHumanRequest request, String screenKey, long version) {
        request.requireCurrent();
        if (version < 1) throw new StudioPlayerPublication.InvalidVersion();
        var now = clock.instant();
        var limit = now.plusSeconds(MAX_LEASE_SECONDS);
        var sessionEnd = request.absoluteExpiresAt();
        var deadline = sessionEnd.isBefore(limit) ? sessionEnd : limit;
        if (!now.isBefore(deadline)) throw SessionSensitiveException.rejected();
        var context = request.context();
        var target = new StudioPublicationPolicy.Target(context.tenantId(), screenKey);
        var resolved = lookup.read(request, target.screenKey(), version);
        if (resolved.isEmpty()) return Optional.empty();
        var sourceRef = resolved.orElseThrow();

        expire();
        if (!clock.instant().isBefore(deadline)) return Optional.empty();
        var lease = new Lease(target, context.memberId(), context.memberAuthEpoch(), sourceRef, deadline);
        synchronized (leases) {
            if (leases.size() >= MAX_LEASES) throw SessionSensitiveException.unavailable();
            leases.add(lease);
        }

        Peer peer = null;
        boolean attached = false;
        try {
            peer = startPeer(target.tenantId(), sourceRef, deadline);
            // A newer DB transaction observes committed authorization changes during broker allocation.
            if (lookup.read(request, target.screenKey(), version).filter(sourceRef::equals).isEmpty()) return Optional.empty();
            request.requireCurrent();
            synchronized (leases) {
                if (lease.cancelled || !clock.instant().isBefore(deadline)) return Optional.empty();
                lease.peer = peer;
                attached = true;
                return Optional.of(lease);
            }
        } finally {
            if (!attached) {
                synchronized (leases) {
                    if (peer == null) leases.remove(lease);
                    else lease.peer = peer;
                }
                if (peer != null) cancel(leaseToClose -> leaseToClose == lease);
            }
        }
    }

    // Delivered only after commit. A replay must not close sessions opened after reauthorization.
    void sourceGrantRevoked(UUID tenant, UUID member, String sourceRef, long committedEpoch) {
        cancel(lease -> lease.target.tenantId().equals(tenant) && lease.member.equals(member)
                && lease.sourceRef.equals(sourceRef) && lease.memberEpoch < committedEpoch);
    }

    /** Retry failed closures as well as deadlines. False means one or more closes must be retried. */
    boolean expire() {
        var now = clock.instant();
        return cancel(lease -> lease.cancelled || !now.isBefore(lease.deadline));
    }

    private Peer startPeer(UUID tenant, String sourceRef, Instant deadline) {
        try {
            return Objects.requireNonNull(broker.open(tenant, sourceRef, deadline));
        } catch (RuntimeException failure) {
            throw SessionSensitiveException.unavailable();
        }
    }

    private boolean cancel(Predicate<Lease> matches) {
        var pending = new ArrayList<Lease>();
        synchronized (leases) {
            for (var lease : leases) {
                if (!matches.test(lease)) continue;
                lease.cancelled = true;
                pending.add(lease);
            }
        }
        for (var lease : pending) {
            Peer peer;
            synchronized (leases) {
                if (lease.peer == null || lease.closing) continue;
                lease.closing = true;
                peer = lease.peer;
            }
            boolean closed = false;
            try {
                // Do not hold the lifecycle lock across gateway I/O.
                peer.close();
                closed = true;
            } catch (RuntimeException failure) {
                // Keep the exact handle and its capacity slot for retry.
            } finally {
                synchronized (leases) {
                    lease.closing = false;
                    if (closed) {
                        leases.remove(lease);
                        lease.peer = null;
                    }
                }
            }
        }
        synchronized (leases) {
            // Pending broker allocations and concurrent closes are not yet confirmed stopped.
            return pending.stream().noneMatch(leases::contains);
        }
    }

    final class Lease implements AutoCloseable {
        private final StudioPublicationPolicy.Target target;
        private final UUID member;
        private final long memberEpoch;
        private final String sourceRef;
        private final Instant deadline;
        // Mutable state is guarded by the leases lock; only the elected closer uses the handle outside it.
        private Peer peer;
        private boolean cancelled;
        private boolean closing;

        private Lease(StudioPublicationPolicy.Target target, UUID member, long memberEpoch, String sourceRef, Instant deadline) {
            this.target = target;
            this.member = member;
            this.memberEpoch = memberEpoch;
            this.sourceRef = sourceRef;
            this.deadline = deadline;
        }

        @Override public void close() {
            if (!cancel(lease -> lease == this)) throw SessionSensitiveException.unavailable();
        }
    }
}
