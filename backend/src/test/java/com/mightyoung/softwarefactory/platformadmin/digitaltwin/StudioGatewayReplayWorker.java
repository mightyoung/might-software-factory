package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

/** Separate test JVM: discovers a reserved peer through PostgreSQL and reopens its private WHEP mapping. */
public final class StudioGatewayReplayWorker {
    static final int HALT_AFTER_CLOSE = 72;
    private static final String FIXTURE_DB = "jdbc:postgresql://127.0.0.1:5432/msf_studio_auth_test";

    public static void main(String[] args) {
        try {
            if (!"1".equals(System.getenv("MSF_STUDIO_GATEWAY_FIXTURE")) || args.length != 3
                    || !java.util.Set.of("defer", "close-then-halt", "ack-absent").contains(args[0]))
                throw new IllegalArgumentException();
            replay(args[0], Path.of(args[1]), UUID.fromString(args[2]));
        } catch (Exception | AssertionError failure) {
            System.err.println("Studio replay worker failed: " + failure.getClass().getSimpleName());
            System.exit(1);
        }
    }

    private static void replay(String operation, Path directory, UUID onlyTenant) throws Exception {
        var mapping = new StudioGatewayMapping(directory);
        var calls = new AtomicInteger();
        try (var http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(2)).followRedirects(HttpClient.Redirect.NEVER).build()) {
            var gateway = new StudioVideoPeers(database("peer"), new StudioVideoPeers.Transport() {
                @Override public String open(StudioVideoPeers.Allocation allocation, String offer) {
                    throw new IllegalStateException("Recovery worker does not negotiate");
                }

                @Override public void close(UUID tenant, UUID peer) {
                    if (!onlyTenant.equals(tenant)) throw new IllegalStateException("Unexpected tenant");
                    URI resource;
                    try {
                        resource = mapping.read(tenant, peer);
                    } catch (java.io.IOException unavailable) {
                        throw new IllegalStateException("Gateway mapping unavailable");
                    }
                    calls.incrementAndGet();
                    if ("defer".equals(operation)) throw new IllegalStateException("Simulated pre-delete transport failure");
                    int status = delete(http, resource);
                    if ("close-then-halt".equals(operation)) {
                        if (status != 200 || delete(http, resource) != 404)
                            throw new IllegalStateException("Exact gateway close not witnessed");
                        // The transport has succeeded, but neither the peer row nor queue item can be acknowledged.
                        Runtime.getRuntime().halt(HALT_AFTER_CLOSE);
                    }
                    if (status != 404) throw new IllegalStateException("Already absent gateway peer not witnessed");
                }
            });
            var result = new StudioVideoRevocations(database("replay"), gateway).replayDue(onlyTenant);
            var expected = "defer".equals(operation) ? new StudioVideoRevocations.Result(1, 0, 1)
                    : new StudioVideoRevocations.Result(1, 1, 0);
            if (!expected.equals(result) || calls.get() != 1) throw new IllegalStateException("Recovery did not reach expected state");
        }
    }

    static DriverManagerDataSource database(String fixtureRole) {
        if (!"peer".equals(fixtureRole) && !"replay".equals(fixtureRole)) throw new IllegalArgumentException("Invalid role");
        return new DriverManagerDataSource(FIXTURE_DB + "?options=-c%20role%3Dmsf_studio_auth_fixture_" + fixtureRole,
                "postgres", System.getenv("PGPASSWORD"));
    }

    private static int delete(HttpClient client, URI uri) {
        try {
            return client.send(HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(3)).DELETE().build(),
                    HttpResponse.BodyHandlers.discarding()).statusCode();
        } catch (java.io.IOException failure) {
            throw new IllegalStateException("Gateway transport unavailable");
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Gateway transport interrupted");
        }
    }

    private StudioGatewayReplayWorker() {}
}
