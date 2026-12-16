extension ModelInfo {
    var selectionLabel: String { isAuto ? L("model_auto") : label }
}

extension ChatUiState {
    /// 档位只取这条回答的实际值。模型下架后仍能用历史记录里的 ID 标明来源。
    func answerModelLabel(_ id: String?, reasoningEffort: String?) -> String? {
        guard let id, !id.isEmpty else { return nil }
        let option = models.first { $0.id == id }
        guard id != ModelInfo.autoId || option?.isAuto == false else { return nil }
        let name = option?.label ?? id
        guard let reasoningEffort, !reasoningEffort.isEmpty else { return name }
        return "\(name) · \(ChatReasoningText.label(reasoningEffort))"
    }
}

/// 推理强度的名字和说明（网页 src/lib/reasoning-labels.ts）。服务端给的是 none / minimal / low / medium / high / xhigh / max。
enum ChatReasoningText {
    static func label(_ effort: String) -> String {
        switch effort.lowercased() {
        case "none": return L("reasoning_none")
        case "minimal": return L("reasoning_minimal")
        case "low": return L("reasoning_low")
        case "medium": return L("reasoning_medium")
        case "high": return L("reasoning_high")
        case "xhigh": return L("reasoning_xhigh")
        case "max": return L("reasoning_max")
        default: return effort
        }
    }

    static func description(_ effort: String) -> String {
        switch effort {
        case "none": return L("reasoning_none_desc")
        case "minimal": return L("reasoning_minimal_desc")
        case "low": return L("reasoning_low_desc")
        case "medium": return L("reasoning_medium_desc")
        case "high": return L("reasoning_high_desc")
        case "xhigh": return L("reasoning_xhigh_desc")
        case "max": return L("reasoning_max_desc")
        default: return ""
        }
    }
}
