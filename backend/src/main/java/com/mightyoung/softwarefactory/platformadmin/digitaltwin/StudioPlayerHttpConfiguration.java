package com.mightyoung.softwarefactory.platformadmin.digitaltwin;

import com.mightyoung.softwarefactory.authorization.ManagedSessionSensitiveSecurityTransaction;
import com.mightyoung.softwarefactory.authorization.PostgresAuthorizationWriteGuard;
import com.mightyoung.softwarefactory.identity.JooqCurrentHumanSessionAuthority;
import com.mightyoung.softwarefactory.identity.SessionSensitiveKeyProvider;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.support.JdbcTransactionManager;

import javax.sql.DataSource;

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "msf.studio-player.http", name = "enabled", havingValue = "true")
class StudioPlayerHttpConfiguration {
    @Bean
    StudioPlayerReads studioPlayerReads(DataSource source, SessionSensitiveKeyProvider keys) {
        var boundaries = new ManagedSessionSensitiveSecurityTransaction(source, new JdbcTransactionManager(source),
                new PostgresAuthorizationWriteGuard(source));
        return new StudioPlayerReads(source, boundaries, new JooqCurrentHumanSessionAuthority(source, boundaries, keys));
    }
}
