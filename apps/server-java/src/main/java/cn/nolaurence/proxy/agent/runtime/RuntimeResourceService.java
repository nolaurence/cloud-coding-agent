package cn.nolaurence.proxy.agent.runtime;

import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import com.sun.management.OperatingSystemMXBean;
import org.springframework.stereotype.Service;

import java.lang.management.ManagementFactory;
import java.net.InetAddress;

/**
 * 对应 apps/server/src/runtimeResources.ts，采样宿主/容器 CPU 与内存资源占用。
 */
@Service
public class RuntimeResourceService {

    public RuntimeModels.RuntimeResources sample() {
        int cpus = Runtime.getRuntime().availableProcessors();
        Double cpuPercent = null;
        Long memUsed = null;
        Long memTotal = null;
        Double memPercent = null;
        String hostName = null;
        try {
            hostName = InetAddress.getLocalHost().getHostName();
        } catch (Exception ignored) {
            // ignore
        }

        var osBean = ManagementFactory.getOperatingSystemMXBean();
        if (osBean instanceof OperatingSystemMXBean sunOs) {
            double load = sunOs.getCpuLoad();
            if (load >= 0.0) {
                cpuPercent = Math.round(load * 1000.0) / 10.0;
            }
            long total = sunOs.getTotalMemorySize();
            long free = sunOs.getFreeMemorySize();
            if (total > 0) {
                memTotal = total;
                memUsed = Math.max(0L, total - free);
                memPercent = Math.round((memUsed * 1000.0) / total) / 10.0;
            }
        }
        return new RuntimeModels.RuntimeResources(
                "host",
                hostName,
                (double) cpus,
                (double) cpus,
                cpuPercent,
                memUsed,
                memTotal,
                memPercent,
                System.currentTimeMillis(),
                "jvm-os-mxbean",
                null
        );
    }
}
