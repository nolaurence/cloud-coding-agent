package cn.nolaurence.proxy.agent.auth;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class AuthCryptoCompatibilityTest {

    @Test
    void scryptMatchesNodeJsReferenceVector() {
        String actual = AuthService.hashPassword("admin123", "0123456789abcdef0123456789abcdef");
        String expectedNodeOutput =
                "b73d71a9980ff5c0b357becdf2a10bba8841da7a1ad820ce28e15f2b8622fcdb8942397c8791c6c12807bb5afbd4a9ec855dfa0207d3e4b753a103246e03c0ee";
        assertThat(actual).isEqualTo(expectedNodeOutput);
    }
}
