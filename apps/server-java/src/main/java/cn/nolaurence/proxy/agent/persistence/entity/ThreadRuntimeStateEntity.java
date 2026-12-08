package cn.nolaurence.proxy.agent.persistence.entity;

import io.mybatis.provider.Entity;
import io.mybatis.provider.Style;
import org.apache.ibatis.type.JdbcType;

@Entity.Table(value = "thread_runtime_state", style = Style.LOWER_UNDERSCORE, autoResultMap = true)
public class ThreadRuntimeStateEntity {
    @Entity.Column(value = "thread_id", id = true)
    private String threadId;
    @Entity.Column("runtime")
    private String runtime;
    @Entity.Column("native_thread_id")
    private String nativeThreadId;
    @Entity.Column("cwd")
    private String cwd;
    @Entity.Column(value = "snapshot", jdbcType = JdbcType.BLOB)
    private byte[] snapshot;
    @Entity.Column("updated_at")
    private long updatedAt;

    public ThreadRuntimeStateEntity() {
    }

    public String getThreadId() { return threadId; }
    public void setThreadId(String threadId) { this.threadId = threadId; }
    public String getRuntime() { return runtime; }
    public void setRuntime(String runtime) { this.runtime = runtime; }
    public String getNativeThreadId() { return nativeThreadId; }
    public void setNativeThreadId(String nativeThreadId) { this.nativeThreadId = nativeThreadId; }
    public String getCwd() { return cwd; }
    public void setCwd(String cwd) { this.cwd = cwd; }
    public byte[] getSnapshot() { return snapshot; }
    public void setSnapshot(byte[] snapshot) { this.snapshot = snapshot; }
    public long getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(long updatedAt) { this.updatedAt = updatedAt; }
}
