package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.identity.SessionSensitiveKeyProvider;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import javax.sql.DataSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;

class StudioPlayerHttpConfigurationTest {
    private final ApplicationContextRunner context = new ApplicationContextRunner()
            .withUserConfiguration(StudioPlayerHttpConfiguration.class);

    @Test void requiresExplicitEnablement() {
        context.run(result -> assertThat(result).hasNotFailed().doesNotHaveBean(StudioPlayerReads.class));
    }

    @Test void composesReadGraphWithoutConnectingBeforeARequest() {
        DataSource source = mock(DataSource.class);
        SessionSensitiveKeyProvider keys = mock(SessionSensitiveKeyProvider.class);
        context.withPropertyValues("msf.studio-player.http.enabled=true")
                .withBean(DataSource.class, () -> source)
                .withBean(SessionSensitiveKeyProvider.class, () -> keys)
                .run(result -> assertThat(result).hasNotFailed().hasSingleBean(StudioPlayerReads.class));
        verifyNoInteractions(source, keys);
    }
}
