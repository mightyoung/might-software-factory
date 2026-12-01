package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.authorization.ManagedSessionSensitiveSecurityTransaction;
import com.mightyoung.softwarefactory.authorization.PostgresAuthorizationWriteGuard;
import com.mightyoung.softwarefactory.identity.CapturedHumanRequest;
import com.mightyoung.softwarefactory.identity.CheckedHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.CurrentTenantContext;
import com.mightyoung.softwarefactory.identity.HumanSessionAuthorityTransaction;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.nio.file.Files;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static com.mightyoung.softwarefactory.identity.SessionSensitiveContracts.Enforcement.ENFORCING;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/** Hosted test transport only. No application controller or credentials for real devices. */
class StudioGatewayRevocationPostgresTest {
    private static final UUID TENANT = UUID.fromString("10000000-0000-4000-8000-000000000001");
    private static final UUID MANAGER = UUID.fromString("10000000-0000-4000-8000-000000000004");
    private static final UUID A = UUID.fromString("10000000-0000-4000-8000-000000000018");
    private static final UUID B = UUID.fromString("10000000-0000-4000-8000-000000000019");
    private static final String SCREEN = "gateway-transaction-floor";
    private static final String SOURCE = "vid_" + "e".repeat(32);
    private static final long VERSION = 9007199254740993L;
    private static final int MAX_SDP = 65536;
    private static final URI MEDIA = URI.create("http://127.0.0.1:18889");
    private static final String DELETE_PATH = "/index/api/delete_webrtc";

    @Test
    @EnabledIfEnvironmentVariable(named = "MSF_STUDIO_GATEWAY_FIXTURE", matches = "1")
    void recoversLostAcknowledgementAfterTargetedGatewayClose(@TempDir Path scratch) throws Exception {
        String url = "jdbc:postgresql://127.0.0.1:5432/msf_studio_auth_test";
        String password = System.getenv("PGPASSWORD");
        var seed = new JdbcTemplate(new DriverManagerDataSource(url, "postgres", password));
        assertEquals("msf-studio-write-pg18-fixture-v1",
                seed.queryForObject("select id from public.studio_write_fixture", String.class));
        seed(seed);
        var source = new DriverManagerDataSource(url + "?options=-c%20role%3Dmsf_studio_auth_fixture_writer", "postgres", password);
        var jdbc = new JdbcTemplate(source);
        assertEquals("msf_studio_auth_fixture_writer", jdbc.queryForObject("select current_user", String.class));
        var transactions = new DataSourceTransactionManager(source);
        var guard = new PostgresAuthorizationWriteGuard(source);
        var boundaries = new ManagedSessionSensitiveSecurityTransaction(source, transactions, guard);
        var human = mock(CurrentHumanSessionAuthority.class);
        when(human.requireGuardedCheckedCurrent(any(), any())).thenAnswer(call -> {
            HumanSessionAuthorityTransaction.WriteScope scope = call.getArgument(0);
            HumanSessionAuthorityTransaction.GuardedBoundary proof = call.getArgument(1);
            var checked = mock(CheckedHumanSessionAuthority.class);
            when(checked.enforcement()).thenReturn(ENFORCING);
            var observed = proof.observedAt();
            when(checked.observedAt(scope, proof)).thenReturn(observed);
            return checked;
        });
        when(human.requireReadCheckedCurrent(any(), any())).thenAnswer(call -> {
            CapturedHumanRequest request = call.getArgument(0);
            HumanSessionAuthorityTransaction.ReadBoundary proof = call.getArgument(1);
            var checked = mock(CheckedHumanSessionAuthority.class);
            when(checked.enforcement()).thenReturn(ENFORCING);
            var observed = proof.observedAt();
            when(checked.observedAt(request, proof)).thenReturn(observed);
            return checked;
        });

        var clip = Path.of(Objects.requireNonNull(System.getenv("MSF_STUDIO_STAGE_CLIP"))).toRealPath();
        var engine = Path.of("..", "frontend", "engine3d").toRealPath();
        byte[] nonce = new byte[32];
        new SecureRandom().nextBytes(nonce);
        String bearer = "Bearer " + HexFormat.of().formatHex(nonce);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 4);
        var transport = Executors.newSingleThreadExecutor();
        var directory = Files.createDirectory(scratch.resolve("peer-map"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        var bridge = new Bridge(bearer, new StudioPlayerReads(source, boundaries, human), directory);
        // No in-process player handles. This acceptance must be delivered via the outbox and a fresh JVM.
        var local = new StudioPlaybackSessions((ignored, screen, version) -> java.util.Optional.empty(),
                (tenant, ref, deadline) -> { throw new AssertionError("local fast path must not allocate"); }, Clock.systemUTC());
        var changes = new StudioAccessChanges(source, boundaries, human, new StudioAccessManager(boundaries));
        var transaction = new TransactionTemplate(transactions);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        bridge.revoke = rollback -> {
            var manager = identity(MANAGER, 0);
            assertTrue(Instant.now().plusSeconds(12).isBefore(bridge.viewers.get(A).deadline),
                    "insufficient lease time to distinguish revocation from expiry");
            transaction.executeWithoutResult(status -> {
                jdbc.queryForObject("select set_config('app.tenant_id',?,true)", String.class, TENANT.toString());
                guard.forGlobalSecurityChange(List.of(TENANT));
                var scope = new HumanSessionAuthorityTransaction.WriteScope(manager,
                        HumanSessionAuthorityTransaction.Guard.GLOBAL_SECURITY, List.of(TENANT));
                boolean changed = boundaries.withGuarded(scope,
                        proof -> changes.revokeVideoSource(scope, proof, A, SOURCE, UUID.randomUUID(), local));
                assertTrue(changed);
                if (rollback) status.setRollbackOnly();
            });
            long epoch = seed.queryForObject("select auth_epoch from public.tenant_member where tenant_id=? and id=?",
                    Long.class, TENANT, A);
            assertEquals(rollback ? 0 : 1, epoch);
            if (rollback) {
                assertEquals(0, queued(seed), "rollback must not leave a replay item");
            } else {
                assertEquals(1, queued(seed), "commit must enqueue one revocation");
                bridge.firstWorker = bridge.runWorker("defer");
                assertEquals(1, queued(seed), "failed first delivery must retain the item");
            }
        };
        bridge.confirmInterrupted = () -> {
            assertEquals(1, queued(seed), "the interrupted worker must not acknowledge the event");
            assertEquals(List.of(true), closingState(seed, bridge.viewers.get(A).peerId()));
            assertEquals(List.of(false), closingState(seed, bridge.viewers.get(B).peerId()));
        };
        bridge.confirmAcknowledged = () -> {
            assertEquals(0, queued(seed), "already-absent peer must acknowledge the original event");
            assertTrue(closingState(seed, bridge.viewers.get(A).peerId()).isEmpty(), "closed peer row was not removed");
            assertEquals(List.of(false), closingState(seed, bridge.viewers.get(B).peerId()));
        };
        server.setExecutor(transport);
        server.createContext("/stage/", bridge::handle);
        server.start();
        Process child = null;
        try {
            var cmd = new ProcessBuilder("node", "tools/rtsp-staging.mjs", "--gowvp", clip.toString())
                    .directory(engine.toFile()).redirectErrorStream(true);
            cmd.environment().put("MSF_STUDIO_STAGE_ORIGIN", "http://127.0.0.1:" + server.getAddress().getPort());
            cmd.environment().put("MSF_STUDIO_STAGE_KEY", bearer.substring("Bearer ".length()));
            cmd.environment().remove("PGPASSWORD");
            child = cmd.start();
            var running = child;
            var output = Thread.ofVirtual().start(() -> {
                try (var lines = running.inputReader(StandardCharsets.UTF_8)) {
                    lines.lines().forEach(System.out::println);
                } catch (IOException failure) {
                    System.err.println("Studio test receipt unavailable");
                }
            });
            assertTrue(child.waitFor(180, TimeUnit.SECONDS), "gateway/browser fixture timed out");
            output.join(Duration.ofSeconds(5));
            assertEquals(0, child.exitValue(), "gateway/browser did not complete acceptance");
            assertTrue(bridge.committed && bridge.replayed && bridge.acknowledged && bridge.denied,
                    "missing replay, acknowledgement or application denial");
        } finally {
            if (child != null && child.isAlive()) {
                child.destroy();
                if (!child.waitFor(12, TimeUnit.SECONDS)) child.destroyForcibly();
            }
            server.stop(0);
            transport.shutdownNow();
        }
    }

    @Test void gatewayDeleteResourceStaysAtThePinnedLoopbackEndpoint() {
        var accepted = StudioGatewayMapping.canonical(DELETE_PATH + "?token=one%2Btwo&id=peer-1");
        assertEquals(MEDIA + DELETE_PATH + "?id=peer-1&token=one%2Btwo", accepted.toString());
        for (String bad : List.of("http://127.0.0.1:18890" + DELETE_PATH + "?id=x&token=y",
                "//example.invalid" + DELETE_PATH + "?id=x&token=y",
                DELETE_PATH + "?id=x&id=y&token=z", DELETE_PATH + "?id=x&token=y&unknown=z",
                DELETE_PATH + "?id=x&token=y#fragment", DELETE_PATH + "?id=x&token=%0Ay"))
            assertThrows(IllegalArgumentException.class, () -> StudioGatewayMapping.canonical(bad));
    }

    private static void seed(JdbcTemplate jdbc) {
        for (var member : List.of(A, B)) {
            jdbc.update("insert into public.tenant_member(tenant_id,id,status,auth_epoch) values (?,?,'ACTIVE',0)",
                    TENANT, member);
        }
        jdbc.update("insert into public.studio_screen(tenant_id,screen_key) values (?,?)", TENANT, SCREEN);
        jdbc.update("insert into public.studio_video_source(tenant_id,source_ref) values (?,?)", TENANT, SOURCE);
        for (var member : List.of(A, B)) {
            jdbc.update("insert into public.studio_screen_player_reader(tenant_id,screen_key,member_id) values (?,?,?)",
                    TENANT, SCREEN, member);
            jdbc.update("insert into public.studio_video_source_reader(tenant_id,source_ref,member_id) values (?,?,?)",
                    TENANT, SOURCE, member);
        }
        var snapshot = StudioDraftDecoder.decode("""
                {"snapshotVersion":1,"scene":{"schemaVersion":1,"screenId":"gateway-transaction-floor","devices":[]},
                "floorplan":{"walls":[{"id":1,"start":[0,0],"end":[2,0]}],"zones":[]},
                "sceneVideoPlacement":{"mode":"floor","x":0,"y":0,"z":0,"width":2,"height":1,"yaw":0}}
                """.getBytes(StandardCharsets.UTF_8));
        jdbc.update(StudioPublishedVersions.INSERT_SQL, TENANT, SCREEN, VERSION,
                snapshot.facts().canonicalSha256(), snapshot.canonicalBytes());
        jdbc.update("insert into public.studio_scene_video_binding(tenant_id,screen_key,version,source_ref) values (?,?,?,?)",
                TENANT, SCREEN, VERSION, SOURCE);
    }

    private static CapturedHumanRequest identity(UUID member, long epoch) {
        var request = mock(CapturedHumanRequest.class);
        when(request.context()).thenReturn(new CurrentTenantContext(member, member, TENANT, member, 0, epoch, 1));
        when(request.absoluteExpiresAt()).thenReturn(Instant.now().plusSeconds(40));
        return request;
    }

    private static int queued(JdbcTemplate owner) {
        return owner.queryForObject("""
                select count(*) from public.studio_video_revocation
                where tenant_id=? and member_id=? and source_ref=?
                """, Integer.class, TENANT, A, SOURCE);
    }

    private static List<Boolean> closingState(JdbcTemplate owner, UUID peer) {
        return owner.queryForList("select closing from public.studio_video_peer where tenant_id=? and peer_id=?",
                Boolean.class, TENANT, peer);
    }

    private static final class Bridge {
        private final byte[] bearer;
        private final StudioPlayerReads reads;
        private final StudioVideoPeers peers;
        private final Path directory;
        private final StudioGatewayMapping mapping;
        private final HttpClient media = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(3)).followRedirects(HttpClient.Redirect.NEVER).build();
        private final Map<UUID, Viewer> viewers = new HashMap<>();
        private final HashSet<String> gatewayIds = new HashSet<>();
        private URI offerTarget;
        private java.util.function.Consumer<Boolean> revoke;
        private Runnable confirmInterrupted, confirmAcknowledged;
        private long firstWorker, secondWorker;
        private boolean rolledBack;
        // All requests execute serially; volatile flags publish completion back to the JUnit thread.
        private volatile boolean committed, replayed, acknowledged, denied;

        private Bridge(String bearer, StudioPlayerReads reads, Path directory) throws IOException {
            this.bearer = bearer.getBytes(StandardCharsets.US_ASCII);
            this.reads = reads;
            this.directory = directory;
            this.mapping = new StudioGatewayMapping(directory);
            peers = new StudioVideoPeers(StudioGatewayReplayWorker.database("peer"), new StudioVideoPeers.Transport() {
                @Override public String open(StudioVideoPeers.Allocation allocation, String offer) {
                    return negotiate(allocation, offer);
                }

                @Override public void close(UUID tenant, UUID peer) {
                    try {
                        int code = delete(mapping.read(tenant, peer));
                        if (code != 200 && code != 404) throw new IllegalStateException("Gateway close unavailable");
                    } catch (IOException failure) {
                        throw new IllegalStateException("Gateway mapping unavailable");
                    }
                }
            });
        }

        private long runWorker(String operation) {
            Process child = null;
            try {
                String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
                child = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                        "-cp", classpath, StudioGatewayReplayWorker.class.getName(), operation, directory.toString(), TENANT.toString())
                        .redirectErrorStream(true).start();
                assertTrue(child.waitFor(10, TimeUnit.SECONDS), "replay process did not exit");
                int expectedExit = "close-then-halt".equals(operation) ? StudioGatewayReplayWorker.HALT_AFTER_CLOSE : 0;
                if (child.exitValue() != expectedExit) {
                    var diagnostic = new String(child.getInputStream().readNBytes(1024), StandardCharsets.US_ASCII).strip();
                    if (diagnostic.matches("Studio replay worker failed: [a-zA-Z0-9]+")) System.err.println(diagnostic);
                }
                assertEquals(expectedExit, child.exitValue(), "replay process did not confirm the expected state");
                return child.pid();
            } catch (IOException failure) {
                throw new IllegalStateException("Replay process unavailable");
            } catch (InterruptedException failure) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Replay process interrupted");
            } finally {
                if (child != null && child.isAlive()) child.destroyForcibly();
            }
        }

        private void handle(HttpExchange tx) throws IOException {
            try (tx) {
                var auth = tx.getRequestHeaders().getFirst("Authorization");
                if (!tx.getRemoteAddress().getAddress().isLoopbackAddress() || auth == null
                        || !MessageDigest.isEqual(bearer, auth.getBytes(StandardCharsets.US_ASCII))) {
                    send(tx, 403);
                    return;
                }
                var path = tx.getRequestURI().toString();
                if (!"POST".equals(tx.getRequestMethod())) { send(tx, 405); return; }
                try {
                    switch (path) {
                        case "/stage/config" -> {
                            var stream = new String(tx.getRequestBody().readNBytes(129), StandardCharsets.US_ASCII);
                            assertNull(offerTarget);
                            assertTrue(stream.matches("pull/[a-zA-Z0-9_-]{1,80}"));
                            offerTarget = MEDIA.resolve("/index/api/whep?app=pull&stream=" + stream.substring(5));
                            send(tx, 204);
                        }
                        case "/stage/a/offer" -> offer(tx, A);
                        case "/stage/b/offer" -> offer(tx, B);
                        case "/stage/rollback", "/stage/commit" -> {
                            assertEquals(2, viewers.size());
                            assertEquals(-1, tx.getRequestBody().read());
                            assertFalse(committed);
                            boolean rollback = path.equals("/stage/rollback");
                            assertEquals(!rollback, rolledBack);
                            revoke.accept(rollback);
                            rolledBack = true;
                            committed = !rollback;
                            send(tx, 204);
                        }
                        case "/stage/replay" -> {
                            assertEquals(-1, tx.getRequestBody().read());
                            assertTrue(committed && !replayed && firstWorker > 0);
                            assertTrue(Instant.now().plusSeconds(8).isBefore(viewers.get(A).deadline),
                                    "replay must complete before any lease cutoff");
                            secondWorker = runWorker("close-then-halt");
                            assertNotEquals(firstWorker, secondWorker, "the first process must have been replaced");
                            confirmInterrupted.run();
                            assertTrue(Instant.now().isBefore(viewers.get(A).deadline));
                            replayed = true;
                            send(tx, 204);
                        }
                        case "/stage/ack" -> {
                            assertEquals(-1, tx.getRequestBody().read());
                            assertTrue(replayed && !acknowledged);
                            long thirdWorker = runWorker("ack-absent");
                            assertNotEquals(firstWorker, thirdWorker);
                            assertNotEquals(secondWorker, thirdWorker);
                            confirmAcknowledged.run();
                            acknowledged = true;
                            send(tx, 204);
                        }
                        default -> send(tx, 404);
                    }
                } catch (Exception | AssertionError failure) {
                    // Do not print exception payloads, URL parameters, SDP or credentials.
                    System.err.println("Studio test bridge stage failed: " + failure.getClass().getSimpleName());
                    send(tx, 500);
                }
            }
        }

        private void offer(HttpExchange tx, UUID member) throws IOException {
            assertNotNull(offerTarget);
            assertEquals("application/sdp", tx.getRequestHeaders().getFirst("Content-Type"));
            var offer = tx.getRequestBody().readNBytes(MAX_SDP + 1);
            assertTrue(offer.length > 0 && offer.length <= MAX_SDP);
            boolean retry = member.equals(A) && committed;
            assertEquals(retry, viewers.containsKey(member));
            var request = identity(member, retry ? 1 : 0);
            var ref = reads.readSceneVideoSource(request, SCREEN, VERSION);
            if (retry && ref.isEmpty()) {
                assertTrue(acknowledged);
                denied = true;
                send(tx, 403);
                return;
            }
            assertFalse(retry);
            assertEquals(SOURCE, ref.orElseThrow());
            var scope = new StudioVideoPeers.Scope(TENANT, member, ref.orElseThrow());
            var deadline = Instant.now().plusSeconds(29);
            var peer = peers.open(scope, request.context().memberAuthEpoch(), deadline,
                    new String(offer, StandardCharsets.UTF_8)).orElseThrow();
            if (!reads.readSceneVideoSource(request, SCREEN, VERSION).equals(ref)) {
                peers.close(TENANT, peer.peerId());
                throw new IllegalStateException("Playback permission changed");
            }
            viewers.put(member, new Viewer(peer.peerId(), deadline));
            var answer = peer.answer().getBytes(StandardCharsets.UTF_8);
            tx.getResponseHeaders().set("Content-Type", "application/sdp");
            tx.sendResponseHeaders(201, answer.length);
            tx.getResponseBody().write(answer);
        }

        private String negotiate(StudioVideoPeers.Allocation allocation, String offer) {
            assertEquals(TENANT, allocation.scope().tenant());
            assertEquals(SOURCE, allocation.scope().sourceRef());
            var reply = request(HttpRequest.newBuilder(offerTarget).header("Content-Type", "application/sdp")
                    .POST(HttpRequest.BodyPublishers.ofString(offer)));
            try (var body = reply.body()) {
                assertEquals(201, reply.statusCode());
                var resource = StudioGatewayMapping.canonical(reply.headers().firstValue("Location").orElseThrow());
                assertTrue(gatewayIds.add(resource.getRawQuery().split("&", 2)[0]), "gateway reused a viewer identifier");
                // Do not publish SDP until the exact handle is in the owner-only map.
                try {
                    mapping.write(TENANT, allocation.peerId(), resource);
                } catch (IOException missingMapping) {
                    try { delete(resource); } catch (RuntimeException cleanupUnconfirmed) { /* fixture shuts down */ }
                    throw missingMapping;
                }
                return new String(body.readNBytes(MAX_SDP + 1), StandardCharsets.UTF_8);
            } catch (IOException failure) {
                throw new IllegalStateException("Gateway response unavailable");
            }
        }

        private int delete(URI resource) {
            var reply = request(HttpRequest.newBuilder(resource).DELETE());
            try (var body = reply.body()) { return reply.statusCode(); }
            catch (IOException failure) { throw new IllegalStateException("Gateway response unavailable"); }
        }

        private HttpResponse<java.io.InputStream> request(HttpRequest.Builder builder) {
            try {
                return media.send(builder.timeout(Duration.ofSeconds(5)).build(), HttpResponse.BodyHandlers.ofInputStream());
            } catch (IOException failure) {
                throw new IllegalStateException("Gateway transport unavailable");
            } catch (InterruptedException failure) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Gateway transport interrupted");
            }
        }

        private static void send(HttpExchange tx, int status) throws IOException {
            tx.sendResponseHeaders(status, -1);
        }
    }

    private record Viewer(UUID peerId, Instant deadline) {}

}
