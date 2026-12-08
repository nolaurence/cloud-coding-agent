FROM eclipse-temurin:17-jdk AS builder
WORKDIR /build
COPY apps/server-java/mvnw apps/server-java/pom.xml ./
COPY apps/server-java/.mvn ./.mvn
RUN chmod +x mvnw
COPY apps/server-java/src ./src
RUN ./mvnw -B package -DskipTests

FROM eclipse-temurin:17-jre
WORKDIR /app
# 保留 Node.js 运行时与 Git，供 Java 子进程拉起 codex / dsh CLI 与 Git 工作区操作
RUN apt-get update && apt-get install -y --no-install-recommends git curl jq python3 wget ca-certificates nodejs npm \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /build/target/agent-server-*.jar /app/agent-server.jar
COPY apps/web/dist /app/web/dist
ENV PORT=8787 \
    CCA_WEB_DIST_DIR=/app/web/dist \
    WORKSPACE_ROOT=/workspace
EXPOSE 8787
ENTRYPOINT ["java", "-jar", "/app/agent-server.jar"]
