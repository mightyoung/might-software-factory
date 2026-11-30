package com.mightyoung.softwarefactory.identity;

import jakarta.servlet.http.HttpSession;
import com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPlayerController;
import com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPlayerPublication;
import com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPlayerReads;
import com.mightyoung.softwarefactory.platformadmin.digitaltwin.StudioPublicationPolicy;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestMethodOrder;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.security.authentication.AuthenticationProvider;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.RequestPostProcessor;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.http.ResponseEntity;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.serializer.support.DeserializingConverter;
import com.mightyoung.softwarefactory.authorization.EntityReadAccessPolicy;
import com.mightyoung.softwarefactory.authorization.EntityReadGrant;
import com.mightyoung.softwarefactory.authorization.FindingReadAuthorizationSnapshot;
import com.mightyoung.softwarefactory.authorization.PersistentEntityReadAccessPolicy;
import com.mightyoung.softwarefactory.authorization.PersistentEntityReadAuthorizationRepository;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionOperations;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.cookie;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@WebMvcTest(controllers = {AuthenticationSessionController.class, CurrentSessionController.class, StudioPlayerController.class},
        properties = "msf.studio-player.http.enabled=true")
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
@Import({SecurityConfiguration.class, SessionContextResolver.class,
        CurrentSessionService.class,
        com.mightyoung.softwarefactory.dualprevention.FindingApiExceptionHandler.class,
        IdentityAuthenticationHttpTest.TestEndpoints.class,
        IdentityAuthenticationHttpTest.TestDependencies.class})
class IdentityAuthenticationHttpTest {

    private static final String CSRF_PATH = "/api/v1/auth/csrf";
    private static final String LOGIN_PATH = "/api/v1/auth/login";
    private static final String LOGOUT_PATH = "/api/v1/auth/logout";
    private static final String CONTEXT_PATH = "/api/v1/test/auth-context";
    private static final String FINDING_READ_PATH = "/api/v1/test/finding-read";
    private static final String CURRENT_SESSION_PATH = "/api/v1/session/current";
    private static final UUID ACTOR_ID = UUID.fromString("10000000-0000-0000-0000-000000000001");
    private static final UUID ACCOUNT_ID = UUID.fromString("11000000-0000-0000-0000-000000000001");
    private static final UUID TENANT_ID = UUID.fromString("30000000-0000-0000-0000-000000000001");
    private static final UUID MEMBER_ID = UUID.fromString("20000000-0000-0000-0000-000000000001");
    private static final String CSRF_TOKEN = "synthetic-csrf-token";

    @Autowired
    private MockMvc mvc;

    @Autowired
    private AuthorizationSnapshotState authorizationSnapshotState;

    @Autowired
    private CurrentSessionReadState currentSessionReadState;

    @BeforeEach
    void resetAuthorizationSnapshot() {
        authorizationSnapshotState.snapshot.set(snapshot("ACTIVE", "HUMAN", ACTOR_ID, ACCOUNT_ID));
        currentSessionReadState.current.set(Optional.of(syntheticCurrentSession()));
        currentSessionReadState.credentialVersion.set(1L);
    }

    @MockitoBean private StudioPlayerReads studioReads;

    @Test
    @Order(30)
    void publishedPlayerUsesVerifiedSessionAndWritesOnlyTheReturnedVersion() throws Exception {
        String path = "/api/v1/studio-player/screens/test-floor/snapshot";
        mvc.perform(get(path)).andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("AUTH_REQUIRED"));
        verifyNoInteractions(studioReads);
        var bytes = "{\"scene\":{\"screenId\":\"test-floor\"}}".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        when(studioReads.read(any(), eq("test-floor"), eq(2L))).thenAnswer(call -> {
            var request = call.getArgument(0, CapturedHumanRequest.class);
            assertThat(request.context().tenantId()).isEqualTo(TENANT_ID);
            return Optional.of(new StudioPlayerPublication.Published(
                    new StudioPublicationPolicy.Target(TENANT_ID, "test-floor"), 2, "a".repeat(64), bytes));
        });
        mvc.perform(get(path).param("version", "2").session(authenticatedSession()).header("If-None-Match", "*"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "private, no-store"))
                .andExpect(header().string("X-Studio-Publication-Version", "2"))
                .andExpect(content().bytes(bytes));
        when(studioReads.read(any(), eq("test-floor"), eq(9L))).thenReturn(Optional.empty());
        mvc.perform(get(path).param("version", "9").session(authenticatedSession()))
                .andExpect(status().isNotFound()).andExpect(header().doesNotExist("ETag"))
                .andExpect(header().doesNotExist("X-Studio-Publication-Version"))
                .andExpect(jsonPath("$.code").value("RESOURCE_NOT_VISIBLE"));
        when(studioReads.read(any(), eq("test-floor"), eq(0L))).thenThrow(new StudioPublicationPolicy.Forbidden());
        mvc.perform(get(path).param("tenant", "not-a-trusted-tenant").session(authenticatedSession()))
                .andExpect(status().isForbidden()).andExpect(header().string("Cache-Control", "private, no-store"))
                .andExpect(jsonPath("$.code").value("ACTION_DENIED"));
        mvc.perform(post(path).session(authenticatedSession())).andExpect(status().isForbidden());
        mvc.perform(post(path).session(authenticatedSession()).with(validCsrf())).andExpect(status().isMethodNotAllowed());
        verify(studioReads, never()).read(any(), anyString(), isNull());
    }

    @Test
    void csrfBootstrapIsPublicAndIssuesTheDoubleSubmitCookie() throws Exception {
        mvc.perform(get(CSRF_PATH))
                .andExpect(status().isNoContent())
                .andExpect(cookie().exists("XSRF-TOKEN"));
    }

    @Test
    void getWithValidLoginJsonCannotAuthenticateWithoutCsrf() throws Exception {
        MvcResult result = mvc.perform(get(LOGIN_PATH)
                        .contentType("application/json")
                        .content("{\"loginKey\":\"operator-1\",\"password\":\"synthetic-pass\",\"tenantCode\":\"north-plant\"}"))
                .andExpect(status().isNotFound())
                .andReturn();
        HttpSession session = result.getRequest().getSession(false);
        assertThat(session == null ? null : session.getAttribute(
                HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY)).isNull();
    }

    @Test
    void currentSessionEndpointReturnsTheVerifiedCurrentMembership() throws Exception {
        MockHttpSession session = authenticatedSession();

        mvc.perform(get(CURRENT_SESSION_PATH).session(session))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data.actorId").value(ACTOR_ID.toString()))
                .andExpect(jsonPath("$.data.accountId").value(ACCOUNT_ID.toString()))
                .andExpect(jsonPath("$.data.tenantId").value(TENANT_ID.toString()))
                .andExpect(jsonPath("$.data.tenantCode").value("north-plant"))
                .andExpect(jsonPath("$.data.tenantName").value("North plant"))
                .andExpect(jsonPath("$.data.memberId").value(MEMBER_ID.toString()))
                .andExpect(jsonPath("$.data.displayName").value("Synthetic Operator"));
    }

    @Test
    void currentSessionEndpointUses401ForMissingSessionAnd403ForRevokedMembership() throws Exception {
        mvc.perform(get(CURRENT_SESSION_PATH))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("AUTH_REQUIRED"));

        currentSessionReadState.current.set(Optional.empty());
        mvc.perform(get(CURRENT_SESSION_PATH).session(authenticatedSession()))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value("ACTION_DENIED"));
    }

    @Test
    void rotatedCredentialVersionRejectsTheOldCurrentSessionAndFreshLoginUsesTheNewVersion() throws Exception {
        MockHttpSession oldSession = loginAndReturnSession();
        assertThat(principalFrom(oldSession).credentialVersion()).isEqualTo(1L);
        mvc.perform(get(CURRENT_SESSION_PATH).session(oldSession)).andExpect(status().isOk());

        currentSessionReadState.credentialVersion.set(2L);

        mvc.perform(get(CURRENT_SESSION_PATH).session(oldSession))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("AUTH_REQUIRED"));
        MockHttpSession freshSession = loginAndReturnSession();
        assertThat(principalFrom(freshSession).credentialVersion()).isEqualTo(2L);
        mvc.perform(get(CURRENT_SESSION_PATH).session(freshSession)).andExpect(status().isOk());
    }

    @Test
    void aRealLegacySessionWithoutCredentialGenerationIsUnauthorized() throws Exception {
        byte[] legacyBytes = new ClassPathResource(
                "com/mightyoung/softwarefactory/identity/verified-principal-before-credential-version.ser")
                .getContentAsByteArray();
        VerifiedSessionPrincipal legacy = (VerifiedSessionPrincipal)
                new DeserializingConverter().convert(legacyBytes);
        MockHttpSession session = new MockHttpSession();
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY,
                new org.springframework.security.core.context.SecurityContextImpl(
                        UsernamePasswordAuthenticationToken.authenticated(legacy, null, List.of())));
        VerifiedSessionPrincipalTestFixture.markAuthenticatedSession(session);

        mvc.perform(get(CURRENT_SESSION_PATH).session(session))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("AUTH_REQUIRED"));
    }

    @Test
    void loginRotatesAnExistingSessionAndStoresOnlyTheVerifiedPrincipal() throws Exception {
        TrackingMockHttpSession oldSession = new TrackingMockHttpSession();
        String oldSessionId = oldSession.getId();

        MvcResult login = mvc.perform(post(LOGIN_PATH)
                        .session(oldSession)
                        .with(request -> {
                            assertThat(request.getSession(false)).isSameAs(oldSession);
                            request.setRequestedSessionIdValid(true);
                            return request;
                        })
                        .with(validCsrf())
                        .contentType("application/json")
                        .content("{\"loginKey\":\"operator-1\",\"password\":\"synthetic-pass\",\"tenantCode\":\"north-plant\"}"))
                .andExpect(status().isNoContent())
                .andExpect(cookie().maxAge("XSRF-TOKEN", 0))
                .andReturn();

        HttpSession session = login.getRequest().getSession(false);
        assertThat(session).isNotNull();
        assertThat(oldSession.changeSessionIdCalls).isEqualTo(1);
        assertThat(session.getId()).isNotEqualTo(oldSessionId);

        mvc.perform(get(CONTEXT_PATH).session((MockHttpSession) session))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.actorId").value(ACTOR_ID.toString()))
                .andExpect(jsonPath("$.accountId").value(ACCOUNT_ID.toString()))
                .andExpect(jsonPath("$.tenantId").value(TENANT_ID.toString()))
                .andExpect(jsonPath("$.memberId").value(MEMBER_ID.toString()));
    }

    @Test
    @Order(2)
    void disabledPrincipalRevokesFindingReadFromAnAlreadyIssuedSession() throws Exception {
        MockHttpSession session = loginAndReturnSession();

        mvc.perform(get(FINDING_READ_PATH).session(session))
                .andExpect(status().isOk());

        authorizationSnapshotState.snapshot.set(snapshot("DISABLED", "HUMAN", ACTOR_ID, ACCOUNT_ID));

        mvc.perform(get(FINDING_READ_PATH).session(session))
                .andExpect(status().isForbidden());
    }

    @Test
    @Order(1)
    void principalAccountMismatchRevokesFindingReadFromAnAlreadyIssuedSession() throws Exception {
        MockHttpSession session = loginAndReturnSession();

        authorizationSnapshotState.snapshot.set(snapshot("ACTIVE", "HUMAN", ACTOR_ID,
                UUID.fromString("11000000-0000-0000-0000-000000000099")));

        mvc.perform(get(FINDING_READ_PATH).session(session))
                .andExpect(status().isForbidden());
    }

    private MockHttpSession loginAndReturnSession() throws Exception {
        MvcResult login = mvc.perform(post(LOGIN_PATH)
                        .with(validCsrf())
                        .contentType("application/json")
                        .content("{\"loginKey\":\"operator-1\",\"password\":\"synthetic-pass\",\"tenantCode\":\"north-plant\"}"))
                .andExpect(status().isNoContent())
                .andReturn();
        return (MockHttpSession) login.getRequest().getSession(false);
    }

    @Test
    void loginRequiresCsrfBeforeCredentialAuthentication() throws Exception {
        mvc.perform(post(LOGIN_PATH)
                        .contentType("application/json")
                        .content("{\"loginKey\":\"operator-1\",\"password\":\"synthetic-pass\",\"tenantCode\":\"north-plant\"}"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value("ACTION_DENIED"));
    }

    @Test
    void passwordRouteRequiresBothVerifiedSessionAndCsrf() throws Exception {
        mvc.perform(post("/api/v1/account/password").with(validCsrf())
                        .contentType("application/json").content("{}"))
                .andExpect(status().isUnauthorized());
        mvc.perform(post("/api/v1/account/password").session(authenticatedSession())
                        .contentType("application/json").content("{}"))
                .andExpect(status().isForbidden());
    }

    @Test
    void malformedJsonReturnsGenericBadRequestWithoutParserDetails() throws Exception {
        assertLoginBodyRejected("{malformed");
    }

    @Test
    void wrongJsonFieldTypesReturnGenericBadRequestWithoutParserDetails() throws Exception {
        assertLoginBodyRejected("{\"loginKey\":[],\"password\":\"synthetic-pass\",\"tenantCode\":\"north-plant\"}");
        assertLoginBodyRejected("{\"loginKey\":\"operator-1\",\"password\":{},\"tenantCode\":\"north-plant\"}");
    }

    private void assertLoginBodyRejected(String body) throws Exception {
        MvcResult result = mvc.perform(post(LOGIN_PATH)
                        .with(validCsrf())
                        .contentType("application/json")
                        .content(body))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_QUERY"))
                .andExpect(jsonPath("$.message").value("The login request is invalid"))
                .andReturn();
        assertThat(result.getResponse().getContentAsString())
                .doesNotContain("MismatchedInput", "JacksonException", "line", "column", "synthetic-pass");
    }

    @Test
    void invalidPasswordReturnsGenericFailureWithoutSavingAnAuthenticatedSession() throws Exception {
        MvcResult result = mvc.perform(post(LOGIN_PATH)
                        .with(validCsrf())
                        .contentType("application/json")
                        .content("{\"loginKey\":\"operator-1\",\"password\":\"wrong-pass\",\"tenantCode\":\"north-plant\"}"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("AUTH_REQUIRED"))
                .andExpect(jsonPath("$.message").value("Invalid credentials or account context"))
                .andReturn();
        assertThat(result.getResponse().getContentAsString()).doesNotContain("private account detail", "wrong-pass");
        assertThat(result.getRequest().getSession(false)).isNull();
    }

    @Test
    void logoutRequiresCsrfInvalidatesTheSessionAndClearsTheSecurityContext() throws Exception {
        MockHttpSession session = authenticatedSession();

        mvc.perform(post(LOGOUT_PATH).session(session).with(validCsrf()))
                .andExpect(status().isNoContent())
                .andExpect(cookie().maxAge("SESSION", 0));

        mvc.perform(get(CONTEXT_PATH).session(session))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.code").value("AUTH_REQUIRED"));
    }

    @Test
    void logoutWithoutAnActiveSessionIsIdempotentButStillRequiresCsrf() throws Exception {
        mvc.perform(post(LOGOUT_PATH))
                .andExpect(status().isForbidden());

        mvc.perform(post(LOGOUT_PATH).with(validCsrf()))
                .andExpect(status().isNoContent())
                .andExpect(cookie().maxAge("SESSION", 0));
    }

    private static MockHttpSession authenticatedSession() {
        MockHttpSession session = new MockHttpSession();
        SecurityContext context = SecurityContextHolder.createEmptyContext();
        context.setAuthentication(UsernamePasswordAuthenticationToken.authenticated(
                VerifiedSessionPrincipalTestFixture.create(
                        ACTOR_ID, ACCOUNT_ID, TENANT_ID, MEMBER_ID, 17L, 23L), null, java.util.List.of()));
        session.setAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY, context);
        VerifiedSessionPrincipalTestFixture.markAuthenticatedSession(session);
        return session;
    }

    private static VerifiedSessionPrincipal principalFrom(MockHttpSession session) {
        SecurityContext context = (SecurityContext) session.getAttribute(
                HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY);
        return (VerifiedSessionPrincipal) context.getAuthentication().getPrincipal();
    }

    private static RequestPostProcessor validCsrf() {
        return request -> {
            request.setCookies(new jakarta.servlet.http.Cookie("XSRF-TOKEN", CSRF_TOKEN));
            request.addHeader("X-XSRF-TOKEN", CSRF_TOKEN);
            return request;
        };
    }

    private static final class TrackingMockHttpSession extends MockHttpSession {
        private int changeSessionIdCalls;

        @Override
        public String changeSessionId() {
            changeSessionIdCalls++;
            return super.changeSessionId();
        }
    }

    @RestController
    static class TestEndpoints {
        private final SessionContextResolver resolver;
        private final EntityReadAccessPolicy readAccessPolicy;

        TestEndpoints(SessionContextResolver resolver, EntityReadAccessPolicy readAccessPolicy) {
            this.resolver = resolver;
            this.readAccessPolicy = readAccessPolicy;
        }

        @GetMapping(CONTEXT_PATH)
        Map<String, String> context() {
            CurrentTenantContext current = resolver.currentTenant();
            Map<String, String> result = new LinkedHashMap<>();
            result.put("actorId", current.actorId().toString());
            result.put("accountId", current.accountId().toString());
            result.put("tenantId", current.tenantId().toString());
            result.put("memberId", current.memberId().toString());
            return result;
        }

        @GetMapping(FINDING_READ_PATH)
        ResponseEntity<Map<String, Object>> findingRead() {
            CurrentTenantContext current = resolver.currentTenant();
            Optional<EntityReadGrant> grant = readAccessPolicy.resolveEntityReadGrant(current, "finding");
            return grant.<ResponseEntity<Map<String, Object>>>map(value -> ResponseEntity.ok(
                    Map.of("tenantId", value.tenantId().toString(), "organizations", value.organizationIds())))
                    .orElseGet(() -> ResponseEntity.status(403).body(Map.of("code", "ACTION_DENIED")));
        }
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class TestDependencies {
        @org.springframework.context.annotation.Bean
        com.mightyoung.softwarefactory.identity.AuthenticationEvents authenticationEvents() {
            return event -> { }; // Web-slice observation stub; real append acceptance runs against PostgreSQL.
        }

        @Bean
        AccountStatusReadRepository accountStatusReadRepository(CurrentSessionReadState state) {
            return accountId -> Optional.of(new AccountSecurityState("ACTIVE", state.credentialVersion.get()));
        }
        @Bean
        CurrentSessionReadState currentSessionReadState() {
            return new CurrentSessionReadState();
        }

        @Bean
        CurrentSessionReadRepository currentSessionReadRepository(CurrentSessionReadState state) {
            return context -> context.credentialVersion() == state.credentialVersion.get()
                    ? state.current.get() : Optional.empty();
        }

        /** Exercise the production provider/filter wiring against in-memory synthetic identity rows. */
        @Bean
        AuthenticationProvider localPasswordAuthenticationProvider(
                PasswordEncoder passwordEncoder, CurrentSessionReadState state) {
            AccountPasswordCredentialReadRepository credentials = loginKey ->
                    "operator-1".equals(loginKey)
                            ? Optional.of(new LocalPasswordCredential(ACTOR_ID, ACCOUNT_ID, "ACTIVE", "ACTIVE",
                                    state.credentialVersion.get(),
                                    passwordEncoder.encode("synthetic-pass")))
                            : Optional.empty();
            TenantLoginContextResolver tenantContexts = (accountId, tenantCode) ->
                    ACCOUNT_ID.equals(accountId) && "north-plant".equals(tenantCode)
                            ? Optional.of(new TenantLoginContext(TENANT_ID, MEMBER_ID,
                                    "ACTIVE", "ACTIVE", 17L, 23L))
                            : Optional.empty();
            TransactionOperations transactions = new TransactionOperations() {
                @Override
                public <T> T execute(org.springframework.transaction.support.TransactionCallback<T> action) {
                    return action.doInTransaction(new SimpleTransactionStatus());
                }
            };
            return new LocalPasswordAuthenticationProvider(credentials, tenantContexts, passwordEncoder, transactions);
        }

        @Bean
        AuthorizationSnapshotState authorizationSnapshotState() {
            return new AuthorizationSnapshotState();
        }

        @Bean
        PersistentEntityReadAuthorizationRepository syntheticAuthorizationRepository(
                AuthorizationSnapshotState state) {
            return (context, permissionCode) -> Optional.of(state.snapshot.get());
        }

        @Bean
        EntityReadAccessPolicy entityReadAccessPolicy(PersistentEntityReadAuthorizationRepository repository) {
            return new PersistentEntityReadAccessPolicy(repository, (tenant, app) -> Optional.of(
                    new com.mightyoung.softwarefactory.tenancy.TenantApplicationState(true, 1)));
        }
    }

    static final class AuthorizationSnapshotState {
        private final AtomicReference<FindingReadAuthorizationSnapshot> snapshot =
                new AtomicReference<>(snapshot("ACTIVE", "HUMAN", ACTOR_ID, ACCOUNT_ID));
    }

    static final class CurrentSessionReadState {
        private final AtomicLong credentialVersion = new AtomicLong(1L);
        private final AtomicReference<Optional<CurrentSessionDetails>> current =
                new AtomicReference<>(Optional.of(syntheticCurrentSession()));
    }

    private static CurrentSessionDetails syntheticCurrentSession() {
        return new CurrentSessionDetails(
                ACTOR_ID, ACCOUNT_ID, TENANT_ID, "north-plant", "North plant", MEMBER_ID, "Synthetic Operator");
    }

    private static FindingReadAuthorizationSnapshot snapshot(
            String principalStatus, String principalKind, UUID principalId, UUID principalAccountId) {
        return new FindingReadAuthorizationSnapshot(
                principalId, principalAccountId, principalKind, principalStatus,
                "ACTIVE", "ACTIVE", "ACTIVE", 17L, 23L, Set.of(
                        UUID.fromString("31000000-0000-0000-0000-000000000001")));
    }
}
