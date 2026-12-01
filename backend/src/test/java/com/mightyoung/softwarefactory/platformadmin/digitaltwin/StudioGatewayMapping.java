package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import java.io.IOException;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFileAttributes;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

/** Private capability registry for the owned loopback gateway fixture; never used by production. */
final class StudioGatewayMapping {
    private static final URI ORIGIN = URI.create("http://127.0.0.1:18889");
    private static final String DELETE_PATH = "/index/api/delete_webrtc";
    private static final int MAX_BYTES = 1024;
    private static final Set<PosixFilePermission> DIRECTORY_MODE = PosixFilePermissions.fromString("rwx------");
    private static final Set<PosixFilePermission> FILE_MODE = PosixFilePermissions.fromString("rw-------");
    private final Path directory;

    StudioGatewayMapping(Path privateDirectory) throws IOException {
        directory = privateDirectory.toAbsolutePath().normalize();
        try {
            directoryAttributes();
        } catch (IOException | RuntimeException failure) {
            throw unavailable();
        }
    }

    void write(UUID tenant, UUID peer, URI ownedResource) throws IOException {
        Path staged = null;
        try {
            directoryAttributes();
            var target = path(tenant, peer);
            byte[] payload = canonical(ownedResource.toASCIIString()).toASCIIString().getBytes(StandardCharsets.US_ASCII);
            staged = Files.createTempFile(directory, ".pending-", ".mapping",
                    PosixFilePermissions.asFileAttribute(FILE_MODE));
            try (var channel = FileChannel.open(staged, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)) {
                var bytes = ByteBuffer.wrap(payload);
                while (bytes.hasRemaining()) channel.write(bytes);
                channel.force(true);
            }
            // Publish atomically without overwriting an existing mapping, even if another JVM raced.
            Files.createLink(target, staged);
        } catch (IOException | RuntimeException failure) {
            throw unavailable();
        } finally {
            if (staged != null) {
                try {
                    Files.deleteIfExists(staged);
                } catch (IOException | RuntimeException failure) {
                    throw unavailable();
                }
            }
        }
    }

    URI read(UUID tenant, UUID peer) throws IOException {
        try {
            var parent = directoryAttributes();
            var target = path(tenant, peer);
            var attrs = Files.readAttributes(target, PosixFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (!attrs.isRegularFile() || !FILE_MODE.equals(attrs.permissions())
                    || !parent.owner().equals(attrs.owner()) || attrs.size() < 1 || attrs.size() > MAX_BYTES)
                throw unavailable();
            var bytes = ByteBuffer.allocate(MAX_BYTES + 1);
            try (var channel = FileChannel.open(target, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
                while (bytes.hasRemaining() && channel.read(bytes) >= 0) { /* bounded content */ }
            }
            if (bytes.position() > MAX_BYTES) throw unavailable();
            var stored = new String(bytes.array(), 0, bytes.position(), StandardCharsets.US_ASCII);
            var resource = canonical(stored);
            if (!stored.equals(resource.toASCIIString())) throw unavailable();
            return resource;
        } catch (IOException | RuntimeException failure) {
            throw unavailable();
        }
    }

    private PosixFileAttributes directoryAttributes() throws IOException {
        var attrs = Files.readAttributes(directory, PosixFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        if (!attrs.isDirectory() || !DIRECTORY_MODE.equals(attrs.permissions())) throw unavailable();
        return attrs;
    }

    private Path path(UUID tenant, UUID peer) {
        return directory.resolve(Objects.requireNonNull(tenant) + "-" + Objects.requireNonNull(peer) + ".mapping");
    }

    /** Accepts gateway-relative Location values but always returns the exact pinned absolute endpoint. */
    static URI canonical(String location) {
        try {
            if (location.isEmpty() || location.length() > MAX_BYTES
                    || location.chars().anyMatch(c -> c <= 32 || c >= 127)) throw invalid();
            var uri = ORIGIN.resolve(location);
            if (!ORIGIN.getScheme().equals(uri.getScheme())
                    || !ORIGIN.getRawAuthority().equals(uri.getRawAuthority())
                    || !DELETE_PATH.equals(uri.getRawPath()) || uri.getRawFragment() != null
                    || uri.getRawQuery() == null) throw invalid();
            String id = null, token = null;
            for (var pair : uri.getRawQuery().split("&", -1)) {
                var parts = pair.split("=", 2);
                if (parts.length != 2) throw invalid();
                var value = URLDecoder.decode(parts[1], StandardCharsets.UTF_8);
                if (!value.matches("[A-Za-z0-9_.:+/=-]{1,128}")) throw invalid();
                if ("id".equals(parts[0]) && id == null) id = value;
                else if ("token".equals(parts[0]) && token == null) token = value;
                else throw invalid();
            }
            if (id == null || token == null) throw invalid();
            return ORIGIN.resolve(DELETE_PATH + "?id=" + URLEncoder.encode(id, StandardCharsets.UTF_8)
                    + "&token=" + URLEncoder.encode(token, StandardCharsets.UTF_8));
        } catch (RuntimeException failure) {
            throw invalid();
        }
    }

    private static IOException unavailable() {
        return new IOException("Gateway viewer mapping unavailable");
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid gateway viewer resource");
    }
}
