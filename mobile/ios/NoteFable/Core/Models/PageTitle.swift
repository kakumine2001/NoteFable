/// 只在显示和开始重命名时转换，保留服务端和编辑器的原始标题。
let untitledPageTitle = "Untitled"

func editablePageTitle(_ title: String?) -> String {
    let trimmed = ApiText.trim(title ?? "")
    return trimmed == untitledPageTitle ? "" : trimmed
}

func isUntitledPageTitle(_ title: String?) -> Bool {
    editablePageTitle(title).isEmpty
}

func untitledPageTitleKey(for kind: PageKind? = nil) -> String {
    switch kind {
    case .whiteboard: return "ws_new_whiteboard"
    case .slides: return "ws_new_slides"
    case .note, nil: return "sb_untitled"
    }
}

func displayPageTitle(_ title: String?, kind: PageKind? = nil) -> String {
    let name = editablePageTitle(title)
    return name.isEmpty ? L(untitledPageTitleKey(for: kind)) : name
}

func displayPageTitle(_ title: String?, untitled: String) -> String {
    let name = editablePageTitle(title)
    return name.isEmpty ? untitled : name
}
