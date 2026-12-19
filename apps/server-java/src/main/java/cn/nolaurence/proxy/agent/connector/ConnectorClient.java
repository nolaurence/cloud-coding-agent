package cn.nolaurence.proxy.agent.connector;

import cn.nolaurence.proxy.agent.protocol.model.RuntimeModels;
import cn.nolaurence.proxy.agent.protocol.model.SettingsModels;
import cn.nolaurence.proxy.agent.protocol.model.WorkspaceModels;

import java.util.List;

/**
 * 外部消息平台连接器客户端抽象（对应 apps/server/src/connectors/types.ts）。
 */
public interface ConnectorClient {

    void start() throws Exception;

    void stop();

    void send(
            ConnectorTarget target,
            String text,
            String replyToMessageId,
            List<WorkspaceModels.MessageAttachment> attachments
    ) throws Exception;

    /**
     * 可选：查询外部群聊/频道的真实显示名称（失败或无权限时返回 null）。
     */
    default String resolvePeerName(String kind, String peerId) {
        return null;
    }

    /**
     * 发送目标：QQ 支持 private / group / channel；飞书支持 chat。
     */
    record ConnectorTarget(String platform, String kind, String id) {
    }

    /**
     * 归一化后的入站消息。
     */
    record InboundConnectorMessage(
            String eventId,
            String messageId,
            String conversationId,
            String conversationLabel,
            String senderId,
            String text,
            List<RuntimeModels.TurnAttachment> attachments,
            ConnectorTarget target
    ) {
        public InboundConnectorMessage withTextAndAttachments(String nextText, List<RuntimeModels.TurnAttachment> nextAttachments) {
            return new InboundConnectorMessage(
                    eventId,
                    messageId,
                    conversationId,
                    conversationLabel,
                    senderId,
                    nextText,
                    nextAttachments,
                    target
            );
        }

        public InboundConnectorMessage withConversationLabel(String nextLabel) {
            return new InboundConnectorMessage(
                    eventId,
                    messageId,
                    conversationId,
                    nextLabel,
                    senderId,
                    text,
                    attachments,
                    target
            );
        }
    }

    /**
     * 连接器客户端回调。
     */
    interface Callbacks {
        void onMessage(InboundConnectorMessage message);

        void onStatus(String state, String message);
    }

    @FunctionalInterface
    interface Factory {
        ConnectorClient create(SettingsModels.ConnectorConfig config, Callbacks callbacks);
    }
}
