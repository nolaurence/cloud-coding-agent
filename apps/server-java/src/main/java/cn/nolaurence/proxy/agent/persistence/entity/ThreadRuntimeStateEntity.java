package cn.nolaurence.proxy.agent.persistence.entity;

public class ThreadRuntimeStateEntity {
    private String threadId;
    private String runtime;
    private String nativeThreadId;
    private String cwd;
    private byte[] snapshot;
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
