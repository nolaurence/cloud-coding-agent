package cn.nolaurence.proxy.agent.runtime;

import cn.nolaurence.proxy.agent.persistence.entity.ThreadShareEntity;
import cn.nolaurence.proxy.agent.persistence.mapper.ThreadShareMapper;
import cn.nolaurence.proxy.agent.persistence.store.AppStoreService;
import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 对应 apps/server/src/threadShares.ts，管理会话分享链接创建、撤销、预览与加入。
 */
@Service
public class ThreadShareService {

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final HexFormat HEX = HexFormat.of();

    private final ThreadShareMapper shareMapper;
    private final AppStoreService store;

    public ThreadShareService(ThreadShareMapper shareMapper, AppStoreService store) {
        this.shareMapper = shareMapper;
        this.store = store;
    }

    public RuntimeModels.ThreadShareSummary getShareSummary(String threadId) {
        WorkspaceModels.ThreadShareRecord share = findRecord(threadId);
        if (share == null) {
            return new RuntimeModels.ThreadShareSummary(false, null, null, 0);
        }
        int count = share.members() != null ? share.members().size() : 0;
        return new RuntimeModels.ThreadShareSummary(true, share.mode(), share.createdAt(), count);
    }

    public synchronized RuntimeModels.CreatedThreadShare createShare(String threadId, String mode, String createdBy) {
        if (!"readonly".equals(mode) && !"collaborate".equals(mode)) {
            throw new IllegalArgumentException("分享权限模式无效");
        }
        byte[] raw = new byte[32];
        RANDOM.nextBytes(raw);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
        WorkspaceModels.ThreadShareRecord existing = findRecord(threadId);
        Map<String, Long> members = existing != null && existing.members() != null
                ? new LinkedHashMap<>(existing.members())
                : new LinkedHashMap<>();
        WorkspaceModels.ThreadShareRecord record = new WorkspaceModels.ThreadShareRecord(
                threadId, mode, sha256Hex(token), createdBy, System.currentTimeMillis(), members
        );
        persist(record);
        return new RuntimeModels.CreatedThreadShare(true, record.mode(), record.createdAt(), members.size(), token);
    }

    public synchronized RuntimeModels.ThreadShareSummary revokeShare(String threadId) {
        shareMapper.deleteByThreadId(threadId);
        store.removeShareCache(threadId);
        return new RuntimeModels.ThreadShareSummary(false, null, null, 0);
    }

    public WorkspaceModels.ThreadShareRecord inspectByToken(String token) {
        if (token == null || token.isBlank()) {
            return null;
        }
        byte[] candidate = HEX.parseHex(sha256Hex(token.trim()));
        for (ThreadShareEntity entity : shareMapper.selectAll()) {
            WorkspaceModels.ThreadShareRecord share = entity.getData();
            if (share == null || share.tokenHash() == null) {
                continue;
            }
            byte[] expected = HEX.parseHex(share.tokenHash().toLowerCase(Locale.ROOT));
            if (MessageDigest.isEqual(candidate, expected)) {
                return share;
            }
        }
        return null;
    }

    public synchronized WorkspaceModels.ThreadShareRecord redeemShare(String token, String username) {
        WorkspaceModels.ThreadShareRecord share = inspectByToken(token);
        if (share == null) {
            throw new IllegalArgumentException("分享链接无效或已撤销");
        }
        Map<String, Long> members = share.members() != null
                ? new LinkedHashMap<>(share.members())
                : new LinkedHashMap<>();
        members.putIfAbsent(username, System.currentTimeMillis());
        WorkspaceModels.ThreadShareRecord updated = new WorkspaceModels.ThreadShareRecord(
                share.threadId(), share.mode(), share.tokenHash(), share.createdBy(), share.createdAt(), members
        );
        persist(updated);
        return updated;
    }

    private WorkspaceModels.ThreadShareRecord findRecord(String threadId) {
        ThreadShareEntity entity = shareMapper.selectByThreadId(threadId);
        return entity != null ? entity.getData() : null;
    }

    private void persist(WorkspaceModels.ThreadShareRecord record) {
        shareMapper.upsert(new ThreadShareEntity(record.threadId(), record));
        store.putShareCache(record);
    }

    private static String sha256Hex(String value) {
        try {
            return HEX.formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception ex) {
            throw new IllegalStateException(ex);
        }
    }
}
