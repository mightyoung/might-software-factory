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
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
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
    void actualGatewayObservesCommittedGrantWithdrawalForOnlyOneViewer() throws Exception {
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
        var expiry = Executors.newSingleThreadScheduledExecutor();
        var transport = Executors.newSingleThreadExecutor();
        var bridge = new Bridge(bearer, new StudioPlayerReads(source, boundaries, human), expiry);
        var changes = new StudioAccessChanges(source, boundaries, human, new StudioAccessManager(boundaries));
        var transaction = new TransactionTemplate(transactions);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        bridge.revoke = rollback -> {
            var manager = identity(MANAGER, 0);
            assertTrue(Instant.now().plusSeconds(6).isBefore(bridge.viewers.get(A).deadline),
                    "insufficient lease time to distinguish revocation from expiry");
            transaction.executeWithoutResult(status -> {
                jdbc.queryForObject("select set_config('app.tenant_id',?,true)", String.class, TENANT.toString());
                guard.forGlobalSecurityChange(List.of(TENANT));
                var scope = new HumanSessionAuthorityTransaction.WriteScope(manager,
                        HumanSessionAuthorityTransaction.Guard.GLOBAL_SECURITY, List.of(TENANT));
                boolean changed = boundaries.withGuarded(scope,
                        proof -> changes.revokeVideoSource(scope, proof, A, SOURCE, UUID.randomUUID(), bridge.sessions));
                assertTrue(changed);
                assertEquals(0, bridge.viewers.get(A).deleteStatus, "no WHEP DELETE before commit");
                if (rollback) status.setRollbackOnly();
            });
            long epoch = seed.queryForObject("select auth_epoch from public.tenant_member where tenant_id=? and id=?",
                    Long.class, TENANT, A);
            assertEquals(rollback ? 0 : 1, epoch);
            if (rollback) assertEquals(0, bridge.viewers.get(A).deleteStatus, "no WHEP DELETE after rollback");
            else bridge.confirmRemoved();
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
            assertTrue(bridge.committed && bridge.denied, "missing committed application denial");
        } finally {
            if (child != null && child.isAlive()) {
                child.destroy();
                if (!child.waitFor(12, TimeUnit.SECONDS)) child.destroyForcibly();
            }
            server.stop(0);
            transport.shutdownNow();
            expiry.shutdownNow();
        }
    }

    @Test void gatewayDeleteResourceStaysAtThePinnedLoopbackEndpoint() {
        var accepted = resource(DELETE_PATH + "?token=one%2Btwo&id=peer-1");
        assertEquals("peer-1", accepted.id());
        assertEquals(MEDIA + DELETE_PATH + "?id=peer-1&token=one%2Btwo", accepted.url().toString());
        for (String bad : List.of("http://127.0.0.1:18890" + DELETE_PATH + "?id=x&token=y",
                "//example.invalid" + DELETE_PATH + "?id=x&token=y",
                DELETE_PATH + "?id=x&id=y&token=z", DELETE_PATH + "?id=x&token=y&unknown=z",
                DELETE_PATH + "?id=x&token=y#fragment", DELETE_PATH + "?id=x&token=%0Ay"))
            assertThrows(IllegalArgumentException.class, () -> resource(bad));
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

    private static final class Bridge {
        private final byte[] bearer;
        private final StudioPlaybackSessions sessions;
        private final HttpClient media = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3))
                .followRedirects(HttpClient.Redirect.NEVER).build();
        private final Map<UUID, Viewer> viewers = new HashMap<>();
        private URI offerTarget;
        // All requests execute serially; volatile flags publish completion back to the JUnit thread.
        private Viewer pending;
        private java.util.function.Consumer<Boolean> revoke;
        private boolean rolledBack;
        private volatile boolean committed, denied;

        private Bridge(String bearer, StudioPlayerReads reads, ScheduledExecutorService expiry) {
            this.bearer = bearer.getBytes(StandardCharsets.US_ASCII);
            sessions = new StudioPlaybackSessions(reads, this::negotiate, Clock.systemUTC());
            expiry.scheduleWithFixedDelay(sessions::expire, 250, 250, TimeUnit.MILLISECONDS);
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
            pending = new Viewer(offer);
            try {
                // The retry uses the current member epoch; denial proves the grant is gone,
                // rather than merely testing an outdated authentication proof.
                var lease = sessions.open(identity(member, retry ? 1 : 0), SCREEN, VERSION);
                if (retry && lease.isEmpty() && pending.resource == null) {
                    denied = true;
                    send(tx, 403);
                    return;
                }
                assertFalse(retry, "renewed authorization unexpectedly produced a gateway peer");
                assertTrue(lease.isPresent());
                viewers.put(member, pending);
                tx.getResponseHeaders().set("Content-Type", "application/sdp");
                tx.sendResponseHeaders(201, pending.answer.length);
                tx.getResponseBody().write(pending.answer);
            } finally {
                pending = null;
            }
        }

        private StudioPlaybackSessions.Peer negotiate(UUID tenant, String source, Instant deadline) {
            var viewer = pending;
            assertEquals(TENANT, tenant);
            assertEquals(SOURCE, source);
            var reply = request(HttpRequest.newBuilder(offerTarget).header("Content-Type", "application/sdp")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(viewer.offer)));
            try (var body = reply.body()) {
                assertEquals(201, reply.statusCode());
                var resource = resource(reply.headers().firstValue("Location").orElseThrow());
                assertFalse(viewers.values().stream().anyMatch(other -> other.resource.id().equals(resource.id())));
                viewer.resource = resource;
                viewer.answer = body.readNBytes(MAX_SDP + 1);
                assertTrue(viewer.answer.length > 0 && viewer.answer.length <= MAX_SDP);
                assertTrue(Instant.now().isBefore(deadline));
                viewer.deadline = deadline;
                return () -> close(viewer);
            } catch (IOException | RuntimeException | AssertionError failure) {
                if (viewer.resource != null) close(viewer);
                throw new IllegalStateException("Gateway response unavailable");
            }
        }

        private synchronized void close(Viewer viewer) {
            if (viewer.deleteStatus != 0) return;
            int status = delete(viewer.resource.url());
            if (status != 200 && status != 404) throw new IllegalStateException("Gateway close unavailable");
            viewer.closeThread = Thread.currentThread();
            viewer.deleteStatus = status;
        }

        private void confirmRemoved() {
            var a = viewers.get(A);
            assertEquals(200, a.deleteStatus, "commit must delete the actual A gateway resource");
            assertSame(Thread.currentThread(), a.closeThread, "expiry sweep, not the commit, deleted A");
            assertEquals(404, delete(a.resource.url()), "A gateway resource still exists");
            assertEquals(0, viewers.get(B).deleteStatus, "B close was called");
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

    private static class Viewer {
        final byte[] offer;
        byte[] answer;
        Resource resource;
        Instant deadline;
        Thread closeThread;
        volatile int deleteStatus;
        Viewer(byte[] offer) { this.offer = offer; }
    }

    private record Resource(String id, URI url) {}

    private static Resource resource(String location) {
        if (location.length() > 1024 || location.chars().anyMatch(c -> c <= 32 || c == 127))
            throw new IllegalArgumentException("Invalid WHEP resource");
        var parsed = MEDIA.resolve(location);
        if (!Objects.equals(MEDIA.getScheme(), parsed.getScheme()) || !Objects.equals(MEDIA.getRawAuthority(), parsed.getRawAuthority())
                || !DELETE_PATH.equals(parsed.getRawPath()) || parsed.getRawFragment() != null || parsed.getRawQuery() == null)
            throw new IllegalArgumentException("Invalid WHEP resource");
        var fields = new HashMap<String, String>();
        for (var pair : parsed.getRawQuery().split("&", -1)) {
            var parts = pair.split("=", 2);
            if (parts.length != 2 || !List.of("id", "token").contains(parts[0]))
                throw new IllegalArgumentException("Invalid WHEP resource");
            var value = URLDecoder.decode(parts[1], StandardCharsets.UTF_8);
            if (!value.matches("[A-Za-z0-9_.:+/=-]{1,128}") || fields.putIfAbsent(parts[0], value) != null)
                throw new IllegalArgumentException("Invalid WHEP resource");
        }
        var id = fields.get("id");
        var token = fields.get("token");
        if (id == null || token == null) throw new IllegalArgumentException("Invalid WHEP resource");
        return new Resource(id, MEDIA.resolve(DELETE_PATH + "?id=" + URLEncoder.encode(id, StandardCharsets.UTF_8)
                + "&token=" + URLEncoder.encode(token, StandardCharsets.UTF_8)));
    }
}
