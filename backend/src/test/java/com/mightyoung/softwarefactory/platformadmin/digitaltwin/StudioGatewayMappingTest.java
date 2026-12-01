package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;

class StudioGatewayMappingTest {
    @TempDir Path tmp;

    @Test void replacementObjectReadsOnlyItsPrivateImmutableCapability() throws IOException {
        var directory = privateDirectory();
        var tenant = UUID.randomUUID();
        var peer = UUID.randomUUID();
        var resource = StudioGatewayMapping.canonical("/index/api/delete_webrtc?token=private%2Bfixture&id=view-1");
        var first = new StudioGatewayMapping(directory);
        first.write(tenant, peer, resource);
        var replacement = new StudioGatewayMapping(directory);
        assertTrue(resource.equals(replacement.read(tenant, peer)));
        assertThrows(IOException.class, () -> replacement.read(UUID.randomUUID(), peer));
        assertThrows(IOException.class, () -> replacement.write(tenant, peer,
                StudioGatewayMapping.canonical("/index/api/delete_webrtc?id=wrong&token=wrong")));
        assertTrue(resource.equals(replacement.read(tenant, peer)));
        try (var files = Files.list(directory)) {
            var entries = files.toList();
            assertEquals(1, entries.size());
            assertEquals(PosixFilePermissions.fromString("rw-------"), Files.getPosixFilePermissions(entries.getFirst()));
        }
    }

    @Test void failuresDoNotIncludePrivateLocationAndSymlinksAreRejected() throws IOException {
        var directory = privateDirectory();
        var tenant = UUID.randomUUID();
        var peer = UUID.randomUUID();
        var location = "/index/api/delete_webrtc?id=9&token=capability-fixture";
        for (var candidate : List.of("https://127.0.0.1:18889" + location,
                "http://127.0.0.1:18890" + location, location + "&token=other", location + "#fragment",
                "/index/api/delete_webrtc?id=9&token=%0Asecret", location + "%",
                "/index/api/other?id=9&token=capability-fixture")) {
            var error = assertThrows(IllegalArgumentException.class, () -> StudioGatewayMapping.canonical(candidate));
            assertEquals("Invalid gateway viewer resource", error.getMessage());
            assertNull(error.getCause());
        }
        var mapping = new StudioGatewayMapping(directory);
        var other = Files.writeString(tmp.resolve("out"), location);
        Files.setPosixFilePermissions(other, PosixFilePermissions.fromString("rw-------"));
        Files.createSymbolicLink(directory.resolve(tenant + "-" + peer + ".mapping"), other);
        assertThrows(IOException.class, () -> mapping.read(tenant, peer));
        assertThrows(IOException.class, () -> mapping.write(tenant, peer, StudioGatewayMapping.canonical(location)));
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-xr-x"));
        assertThrows(IOException.class, () -> new StudioGatewayMapping(directory));
    }

    private Path privateDirectory() throws IOException {
        return Files.createDirectory(tmp.resolve("private"),
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
    }
}
