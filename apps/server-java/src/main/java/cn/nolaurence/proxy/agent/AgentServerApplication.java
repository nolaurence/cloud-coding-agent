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
        TimeZone.setDefault(TimeZone.getTimeZone(BotLlmService.resolveAppZone()));
        SpringApplication.run(AgentServerApplication.class, args);
    }
}
