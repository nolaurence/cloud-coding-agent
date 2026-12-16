package cn.nolaurence.proxy.agent.connector;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * 飞书长连接（pbbp2）Protobuf 帧编解码器，零外部依赖。
 *
 * <p>对应飞书官方 SDK 的 {@code pbbp2.proto} 定义：
 * <pre>
 * message Header { string key = 1; string value = 2; }
 * message Frame {
 *   uint64 SeqID = 1;
 *   uint64 LogID = 2;
 *   int32 service = 3;
 *   int32 method = 4;          // 0=CONTROL, 1=DATA
 *   repeated Header headers = 5;
 *   string payload_encoding = 6;
 *   string payload_type = 7;
 *   bytes payload = 8;
 *   string LogIDNew = 9;
 * }
 * </pre>
 */
public final class FeishuFrameCodec {

    public static final int METHOD_CONTROL = 0;
    public static final int METHOD_DATA = 1;

    private FeishuFrameCodec() {
    }

    public record Header(String key, String value) {
    }

    public record Frame(
            long seqId,
            long logId,
            int service,
            int method,
            List<Header> headers,
            String payloadEncoding,
            String payloadType,
            byte[] payload,
            String logIdNew
    ) {
        public String header(String key) {
            if (headers == null || key == null) {
                return null;
            }
            for (Header h : headers) {
                if (key.equals(h.key())) {
                    return h.value();
                }
            }
            return null;
        }

        public int headerInt(String key, int fallback) {
            String v = header(key);
            if (v == null || v.isBlank()) {
                return fallback;
            }
            try {
                return Integer.parseInt(v.trim());
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }

        public Frame withAck(byte[] ackPayload, long bizRtMs) {
            List<Header> nextHeaders = new ArrayList<>(headers != null ? headers : List.of());
            nextHeaders.add(new Header("biz_rt", String.valueOf(Math.max(0L, bizRtMs))));
            return new Frame(seqId, logId, service, method, nextHeaders, payloadEncoding, payloadType, ackPayload, logIdNew);
        }

        public static Frame ping(long seqId, int serviceId) {
            return new Frame(
                    seqId,
                    0L,
                    serviceId,
                    METHOD_CONTROL,
                    List.of(new Header("type", "ping")),
                    null,
                    null,
                    null,
                    null
            );
        }
    }

    public static byte[] encode(Frame frame) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(128);
        if (frame.seqId() != 0L) {
            writeVarintField(out, 1, frame.seqId());
        }
        if (frame.logId() != 0L) {
            writeVarintField(out, 2, frame.logId());
        }
        if (frame.service() != 0) {
            writeVarintField(out, 3, frame.service());
        }
        if (frame.method() != 0) {
            writeVarintField(out, 4, frame.method());
        }
        if (frame.headers() != null) {
            for (Header h : frame.headers()) {
                if (h == null) {
                    continue;
                }
                byte[] hb = encodeHeader(h);
                writeBytesField(out, 5, hb);
            }
        }
        if (frame.payloadEncoding() != null && !frame.payloadEncoding().isEmpty()) {
            writeStringField(out, 6, frame.payloadEncoding());
        }
        if (frame.payloadType() != null && !frame.payloadType().isEmpty()) {
            writeStringField(out, 7, frame.payloadType());
        }
        if (frame.payload() != null && frame.payload().length > 0) {
            writeBytesField(out, 8, frame.payload());
        }
        if (frame.logIdNew() != null && !frame.logIdNew().isEmpty()) {
            writeStringField(out, 9, frame.logIdNew());
        }
        return out.toByteArray();
    }

    public static Frame decode(byte[] data) {
        if (data == null || data.length == 0) {
            return new Frame(0L, 0L, 0, 0, List.of(), null, null, null, null);
        }
        Reader reader = new Reader(data, 0, data.length);
        long seqId = 0L;
        long logId = 0L;
        int service = 0;
        int method = 0;
        List<Header> headers = new ArrayList<>();
        String payloadEncoding = null;
        String payloadType = null;
        byte[] payload = null;
        String logIdNew = null;

        while (reader.hasRemaining()) {
            long tag = reader.readVarint();
            int fieldNumber = (int) (tag >>> 3);
            int wireType = (int) (tag & 0x07);
            switch (fieldNumber) {
                case 1 -> {
                    if (wireType == 0) seqId = reader.readVarint();
                    else reader.skip(wireType);
                }
                case 2 -> {
                    if (wireType == 0) logId = reader.readVarint();
                    else reader.skip(wireType);
                }
                case 3 -> {
                    if (wireType == 0) service = (int) reader.readVarint();
                    else reader.skip(wireType);
                }
                case 4 -> {
                    if (wireType == 0) method = (int) reader.readVarint();
                    else reader.skip(wireType);
                }
                case 5 -> {
                    if (wireType == 2) headers.add(decodeHeader(reader.readBytes()));
                    else reader.skip(wireType);
                }
                case 6 -> {
                    if (wireType == 2) payloadEncoding = new String(reader.readBytes(), StandardCharsets.UTF_8);
                    else reader.skip(wireType);
                }
                case 7 -> {
                    if (wireType == 2) payloadType = new String(reader.readBytes(), StandardCharsets.UTF_8);
                    else reader.skip(wireType);
                }
                case 8 -> {
                    if (wireType == 2) payload = reader.readBytes();
                    else reader.skip(wireType);
                }
                case 9 -> {
                    if (wireType == 2) logIdNew = new String(reader.readBytes(), StandardCharsets.UTF_8);
                    else reader.skip(wireType);
                }
                default -> reader.skip(wireType);
            }
        }
        return new Frame(seqId, logId, service, method, headers, payloadEncoding, payloadType, payload, logIdNew);
    }

    private static byte[] encodeHeader(Header h) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(32);
        if (h.key() != null && !h.key().isEmpty()) {
            writeStringField(out, 1, h.key());
        }
        if (h.value() != null && !h.value().isEmpty()) {
            writeStringField(out, 2, h.value());
        }
        return out.toByteArray();
    }

    private static Header decodeHeader(byte[] data) {
        Reader reader = new Reader(data, 0, data.length);
        String key = "";
        String value = "";
        while (reader.hasRemaining()) {
            long tag = reader.readVarint();
            int fieldNumber = (int) (tag >>> 3);
            int wireType = (int) (tag & 0x07);
            if (fieldNumber == 1 && wireType == 2) {
                key = new String(reader.readBytes(), StandardCharsets.UTF_8);
            } else if (fieldNumber == 2 && wireType == 2) {
                value = new String(reader.readBytes(), StandardCharsets.UTF_8);
            } else {
                reader.skip(wireType);
            }
        }
        return new Header(key, value);
    }

    private static void writeVarintField(ByteArrayOutputStream out, int fieldNumber, long value) {
        writeVarint(out, ((long) fieldNumber << 3));
        writeVarint(out, value);
    }

    private static void writeStringField(ByteArrayOutputStream out, int fieldNumber, String value) {
        writeBytesField(out, fieldNumber, value.getBytes(StandardCharsets.UTF_8));
    }

    private static void writeBytesField(ByteArrayOutputStream out, int fieldNumber, byte[] bytes) {
        writeVarint(out, ((long) fieldNumber << 3) | 2L);
        writeVarint(out, bytes.length);
        out.write(bytes, 0, bytes.length);
    }

    private static void writeVarint(ByteArrayOutputStream out, long value) {
        long v = value;
        while ((v & ~0x7FL) != 0L) {
            out.write((int) ((v & 0x7FL) | 0x80L));
            v >>>= 7;
        }
        out.write((int) v);
    }

    private static final class Reader {
        private final byte[] buf;
        private int pos;
        private final int limit;

        Reader(byte[] buf, int offset, int length) {
            this.buf = buf;
            this.pos = offset;
            this.limit = offset + length;
        }

        boolean hasRemaining() {
            return pos < limit;
        }

        long readVarint() {
            long result = 0L;
            int shift = 0;
            while (pos < limit) {
                int b = buf[pos++] & 0xFF;
                result |= (long) (b & 0x7F) << shift;
                if ((b & 0x80) == 0) {
                    return result;
                }
                shift += 7;
                if (shift >= 64) {
                    throw new IllegalArgumentException("Malformed protobuf varint");
                }
            }
            throw new IllegalArgumentException("Truncated protobuf varint");
        }

        byte[] readBytes() {
            int len = (int) readVarint();
            if (len < 0 || pos + len > limit) {
                throw new IllegalArgumentException("Invalid protobuf length: " + len);
            }
            byte[] slice = new byte[len];
            System.arraycopy(buf, pos, slice, 0, len);
            pos += len;
            return slice;
        }

        void skip(int wireType) {
            switch (wireType) {
                case 0 -> readVarint();
                case 1 -> advance(8);
                case 2 -> {
                    int len = (int) readVarint();
                    advance(len);
                }
                case 5 -> advance(4);
                default -> throw new IllegalArgumentException("Unsupported protobuf wireType: " + wireType);
            }
        }

        private void advance(int count) {
            if (count < 0 || pos + count > limit) {
                throw new IllegalArgumentException("Truncated protobuf payload");
            }
            pos += count;
        }
    }
}
