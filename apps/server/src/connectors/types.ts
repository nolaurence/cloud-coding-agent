import type {
  ConnectorConfig,
  ConnectorConnectionState,
  MessageAttachment,
  TurnAttachment,
} from "@cca/protocol";

export type ConnectorTarget =
  | { platform: "qq"; kind: "private" | "group" | "channel"; id: string }
  | { platform: "feishu"; kind: "chat"; id: string };

export interface InboundConnectorMessage {
  eventId: string;
  messageId: string;
  conversationId: string;
  conversationLabel: string;
  senderId: string;
  text: string;
  attachments?: TurnAttachment[];
  target: ConnectorTarget;
}

export interface ConnectorClientCallbacks {
  onMessage: (message: InboundConnectorMessage) => Promise<void>;
  onStatus: (state: ConnectorConnectionState, message?: string) => void;
}

export interface ConnectorClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  send(target: ConnectorTarget, text: string, replyToMessageId?: string, attachments?: MessageAttachment[]): Promise<void>;
  resolvePeerName?(kind: "private" | "group" | "channel", peerId: string): Promise<string | null>;
}

export type ConnectorClientFactory = (
  config: ConnectorConfig,
  callbacks: ConnectorClientCallbacks,
) => ConnectorClient;
