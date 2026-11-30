package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.IdentityRequestIds;
import com.mightyoung.softwarefactory.identity.SessionSensitiveException;
import com.mightyoung.softwarefactory.identity.SessionSensitiveRequests;
import com.mightyoung.softwarefactory.identity.UnauthenticatedSessionException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.util.List;
import java.util.Optional;
import java.util.regex.Pattern;

@RestController
@ConditionalOnProperty(prefix = "msf.studio-player.http", name = "enabled", havingValue = "true")
public final class StudioPlayerController {
    private static final Pattern POSITIVE_VERSION = Pattern.compile("[1-9][0-9]{0,18}");
    private static final String NO_STORE = "private, no-store";
    private final StudioPlayerReads reads;
    private final SessionSensitiveRequests requests;
    private final ObjectMapper json;

    StudioPlayerController(StudioPlayerReads reads, SessionSensitiveRequests requests, ObjectMapper json) {
        this.reads = reads;
        this.requests = requests;
        this.json = json;
    }

    @GetMapping("/api/v1/studio-player/screens/{screenKey}/snapshot")
    void read(@PathVariable String screenKey, HttpServletRequest request, HttpServletResponse response) throws IOException {
        Optional<StudioPlayerPublication.Published> found;
        try {
            var captured = requests.capture(request);
            try {
                found = reads.read(captured, screenKey, version(request));
                captured.requireCurrent();
            } finally { captured.close(); }
        } catch (UnauthenticatedSessionException rejected) {
            error(request, response, Error.AUTH_REQUIRED); return;
        } catch (StudioPublicationPolicy.Forbidden | AccessDeniedException rejected) {
            error(request, response, Error.ACTION_DENIED); return;
        } catch (SessionSensitiveException rejected) {
            error(request, response, switch (rejected.reason()) {
                case REJECTED, NO_TRUSTED_LINEAGE -> Error.ACTION_DENIED;
                case CONFLICT, UNAVAILABLE -> Error.UNAVAILABLE;
            });
            return;
        } catch (IllegalArgumentException rejected) {
            error(request, response, Error.INVALID_REQUEST); return;
        }
        if (found.isEmpty()) { error(request, response, Error.RESOURCE_NOT_VISIBLE); return; }

        var content = new StudioPlayerResponse.Content(found.orElseThrow());
        response.setStatus(content.status());
        content.headers().forEach(response::setHeader);
        response.setHeader("X-Studio-Publication-Version", Long.toString(content.version()));
        write(response, content.bytes(), request.getMethod());
    }

    private static Long version(HttpServletRequest request) {
        var fields = request.getParameterMap();
        if (fields.isEmpty()) return null;
        var values = fields.get("version");
        // The storage reader checks the screen grant before rejecting this invalid sentinel.
        if (fields.size() != 1 || values == null || values.length != 1 || !POSITIVE_VERSION.matcher(values[0]).matches())
            return 0L;
        try { return Long.parseLong(values[0]); }
        catch (NumberFormatException overflow) { return 0L; }
    }

    private void error(HttpServletRequest request, HttpServletResponse response, Error error) throws IOException {
        byte[] bytes = json.writeValueAsBytes(new ErrorBody(error.name(), error.message,
                IdentityRequestIds.get(request).traceId().toString(), error == Error.UNAVAILABLE, List.of()));
        response.setStatus(error.status);
        response.setContentType("application/json");
        response.setHeader("Cache-Control", NO_STORE);
        write(response, bytes, request.getMethod());
    }

    private static void write(HttpServletResponse response, byte[] bytes, String method) throws IOException {
        response.setContentLength(bytes.length);
        if (!"HEAD".equals(method)) response.getOutputStream().write(bytes);
    }

    private enum Error {
        AUTH_REQUIRED(401, "A verified session is required"),
        ACTION_DENIED(403, "The request is not allowed"),
        INVALID_REQUEST(400, "The Player snapshot request is invalid"),
        RESOURCE_NOT_VISIBLE(404, "The publication is not visible"),
        UNAVAILABLE(503, "The Player snapshot is unavailable");
        final int status;
        final String message;
        Error(int status, String message) { this.status = status; this.message = message; }
    }

    private record ErrorBody(String code, String message, String traceId, boolean retryable, List<String> fieldErrors) {}
}
