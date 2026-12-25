package cn.nolaurence.proxy.agent.util;

import org.junit.jupiter.api.Test;

import java.net.http.HttpClient;

import static org.assertj.core.api.Assertions.assertThat;

class LlmHttpClientsTest {

    @Test
    void createsHttp1ClientToAvoidStaleHttp2Connections() {
        HttpClient client = LlmHttpClients.create();

        assertThat(client.version()).isEqualTo(HttpClient.Version.HTTP_1_1);
    }
}
