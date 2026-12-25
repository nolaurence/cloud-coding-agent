package cn.nolaurence.proxy.agent;

import cn.nolaurence.proxy.agent.bot.BotLlmService;
import org.mybatis.spring.annotation.MapperScan;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;

import java.util.TimeZone;

@SpringBootApplication
@EnableScheduling
@MapperScan("cn.nolaurence.proxy.agent.persistence.mapper")
public class AgentServerApplication {

    public static void main(String[] args) {
        // 必须在创建第一个 HttpClient 之前设置：HTTP/1.1 空闲连接 30 秒后失效，避免复用被中间层静默丢弃的旧连接。
        System.setProperty("jdk.httpclient.keepalive.timeout", "30");
        TimeZone.setDefault(TimeZone.getTimeZone(BotLlmService.resolveAppZone()));
        SpringApplication.run(AgentServerApplication.class, args);
    }
}
