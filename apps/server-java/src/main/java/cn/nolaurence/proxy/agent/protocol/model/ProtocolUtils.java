package cn.nolaurence.proxy.agent.protocol.model;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 复刻 packages/protocol/src/index.ts 中的领域规整与模型能力计算函数。
 */
public final class ProtocolUtils {

    public static final String DEFAULT_MODEL_PROVIDER_ID = "codex";
    public static final String DEFAULT_AGENT_RUNTIME = "codex";

    public static final Set<String> REASONING_EFFORTS = Set.of(
            "none", "minimal", "low", "medium", "high", "xhigh", "max"
    );

    private static final List<String> LEGACY_REASONING_EFFORTS = List.of("low", "medium", "high", "xhigh");

    private static final Map<String, List<String>> KNOWN_MODEL_REASONING_EFFORTS = Map.of(
            "gpt-5.4", List.of("none", "low", "medium", "high", "xhigh"),
            "gpt-5.5", List.of("none", "low", "medium", "high", "xhigh"),
            "gpt-5.6-sol", List.of("none", "low", "medium", "high", "xhigh", "max"),
            "gpt-5.6-luna", List.of("none", "low", "medium", "high", "xhigh", "max"),
            "gpt-5.6-terra", List.of("none", "low", "medium", "high", "xhigh", "max"),
            "k3", List.of("low", "high", "max"),
            "k3-256k", List.of("low", "high", "max")
    );

    private ProtocolUtils() {
    }

    public static boolean isReasoningEffort(String value) {
        return value != null && REASONING_EFFORTS.contains(value);
    }

    public static List<String> normalizeReasoningEfforts(List<?> values) {
        if (values == null) {
            return null;
        }
        LinkedHashSet<String> result = new LinkedHashSet<>();
        for (Object value : values) {
            if (value instanceof String s && isReasoningEffort(s)) {
                result.add(s);
            }
        }
        return new ArrayList<>(result);
    }

    public static Integer normalizeContextWindowTokens(Object value) {
        if (value == null) {
            return null;
        }
        if (value instanceof Number num) {
            double d = num.doubleValue();
            if (!Double.isFinite(d) || d <= 0 || Math.floor(d) != d || d > Integer.MAX_VALUE) {
                return null;
            }
            return (int) d;
        }
        if (value instanceof String s && !s.isBlank()) {
            try {
                int parsed = Integer.parseInt(s.trim());
                return parsed > 0 ? parsed : null;
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    public static List<SettingsModels.ModelOption> flattenModels(
            SettingsModels.AppSettings settings,
            List<SettingsModels.ModelOption> capabilityModels
    ) {
        Map<String, SettingsModels.ModelOption> capabilitiesByModelId = new LinkedHashMap<>();
        if (capabilityModels != null) {
            for (SettingsModels.ModelOption model : capabilityModels) {
                if (model != null && model.ref() != null && model.supportedReasoningEfforts() != null) {
                    capabilitiesByModelId.put(model.ref().modelId(), model);
                }
            }
        }

        List<SettingsModels.ModelOption> out = new ArrayList<>();
        if (settings == null || settings.getProviders() == null) {
            return out;
        }

        for (SettingsModels.ModelProviderConfig provider : settings.getProviders()) {
            if (provider.models() == null) {
                continue;
            }
            for (SettingsModels.ModelEntry model : provider.models()) {
                SettingsModels.ModelOption catalogCap = capabilitiesByModelId.get(model.id());
                List<String> configuredEfforts = normalizeReasoningEfforts(model.supportedReasoningEfforts());
                List<String> knownEfforts = KNOWN_MODEL_REASONING_EFFORTS.get(model.id().toLowerCase(Locale.ROOT));

                List<String> supportedEfforts;
                if (configuredEfforts != null) {
                    supportedEfforts = configuredEfforts;
                } else if (Boolean.FALSE.equals(model.reasoningEffort())) {
                    supportedEfforts = List.of();
                } else if (catalogCap != null && catalogCap.supportedReasoningEfforts() != null) {
                    supportedEfforts = catalogCap.supportedReasoningEfforts();
                } else if (knownEfforts != null) {
                    supportedEfforts = new ArrayList<>(knownEfforts);
                } else if (Boolean.TRUE.equals(model.reasoningEffort())) {
                    supportedEfforts = new ArrayList<>(LEGACY_REASONING_EFFORTS);
                } else {
                    supportedEfforts = null;
                }

                String candidateDefault = model.defaultReasoningEffort() != null
                        ? model.defaultReasoningEffort()
                        : (catalogCap != null ? catalogCap.defaultReasoningEffort() : null);
                String resolvedDefault = (candidateDefault != null
                        && supportedEfforts != null
                        && supportedEfforts.contains(candidateDefault))
                        ? candidateDefault
                        : null;

                String label = provider.name() + " / " + (model.name() != null && !model.name().isBlank() ? model.name() : model.id());
                out.add(new SettingsModels.ModelOption(
                        new SettingsModels.ModelRef(provider.id(), model.id(), null),
                        label,
                        supportedEfforts,
                        resolvedDefault
                ));
            }
        }
        return out;
    }

    public static SettingsModels.ModelRef normalizeModelRefReasoning(
            SettingsModels.ModelRef model,
            List<SettingsModels.ModelOption> modelOptions
    ) {
        if (model == null || model.reasoningEffort() == null) {
            return model;
        }
        SettingsModels.ModelOption option = modelOptions.stream()
                .filter(c -> c.ref().providerId().equals(model.providerId()) && c.ref().modelId().equals(model.modelId()))
                .findFirst()
                .orElse(null);
        if (option == null
                || option.supportedReasoningEfforts() == null
                || option.supportedReasoningEfforts().contains(model.reasoningEffort())) {
            return model;
        }
        return model.withoutReasoningEffort();
    }
}
