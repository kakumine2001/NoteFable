import Foundation

// 联网搜索回答末尾的出典解析（对应服务端 `src/app/api/chat/wire.ts` 的 `formatWebCitations`）：
//   `\n\nSources:\n- [标题](<https://...>)\n- ...`
// 只在回答消息上按精确的末尾格式拆分（兼容旧聊天记录），普通 Markdown、复制、存笔记、导出和原文一律不动。
// 站点图标只向 Google favicon 接口传经校验的公网 DNS 主机名（绝不传完整 URL、查询串、内网主机或 IP），
// Google Grounding 重定向链接（如 `vertexaisearch.cloud.google.com/grounding-api-redirect/...`）优先从标题里的域名识别真实站点。

/// 回答末尾解析出的一条网页出典。
struct WebCitation: Equatable, Hashable, Identifiable, Sendable {
    /// 规范化后的安全 `http(s)` 地址，兼作去重和列表标识。
    let url: String
    /// 展示用标题（原标题为空时退回 `displayHost`）。
    let title: String
    /// 展示用站点主机名（已去 `www.`；Google 重定向链接在标题为域名时显示真实域名）。
    let displayHost: String
    /// 区分不同站点的归一化键（用于最多 3 个不重复站点图标）。
    let siteKey: String
    /// 经公网 DNS 规则校验、可安全用于 favicon 接口的主机名；内网 / IP / 未识别重定向时为 nil。
    let faviconHost: String?

    var id: String { url }

    var hasDistinctTitle: Bool {
        let label = title.lowercased()
        return label != displayHost && label != "www." + displayHost
    }

    /// 仅向 Google favicon 服务发送已校验的公网主机名，不含路径、查询串或凭据。
    var faviconURL: String? {
        faviconHost.flatMap(WebCitations.faviconURL(forPublicHost:))
    }

    /// 本地兜底首字符（大写）；非公网主机、IP 或无法识别站点时返回 nil，由界面画地球图标。
    var fallbackMonogram: String? {
        guard faviconHost != nil else { return nil }
        for scalar in displayHost.unicodeScalars where ChatText.isASCIIAlphanumeric(scalar) {
            return String(scalar).uppercased()
        }
        return nil
    }

    /// 确定性色调下标（FNV-1a，不依赖进程随机哈希），离线截图与常规兜底保持同一站点同色。
    var fallbackToneIndex: Int {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in siteKey.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        return Int(hash % 6)
    }
}

/// 拆分结果：`body` 是去掉末尾出典块后用于渲染的正文，`citations` 是按 URL 去重后的出典列表。
struct WebCitationsResult: Equatable, Sendable {
    let body: String
    let citations: [WebCitation]
}

enum WebCitations {
    static let faviconBasePrefix = "https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=64&url=https://"

    /// RFC 2606 / RFC 6761 / RFC 6762 / ICANN 保留或本地专用顶级域，不向外发 favicon 请求。
    private static let nonPublicTLDs: Set<String> = [
        "localhost", "local", "localdomain", "internal", "intranet",
        "corp", "home", "lan", "arpa", "invalid", "test", "example",
        "onion", "private",
    ]

    /// 只解析末尾完全符合 `formatWebCitations` 格式的 `Sources:` 段落；任一行不合规则整段保留为普通 Markdown。
    static func parse(_ markdown: String) -> WebCitationsResult {
        guard let split = findTrailingMarker(in: markdown) else {
            return WebCitationsResult(body: markdown, citations: [])
        }
        let body = String(markdown[..<split.markerStart])
        let tail = markdown[split.contentStart...]
        guard !tail.isEmpty, !insideCodeBlock(body) else {
            return WebCitationsResult(body: markdown, citations: [])
        }

        let rawLines = tail.split(separator: split.isCRLF ? "\r\n" : "\n", omittingEmptySubsequences: false)
        var citations: [WebCitation] = []
        var seenURLs = Set<String>()

        for line in rawLines {
            guard let citation = parseCitationLine(line) else {
                return WebCitationsResult(body: markdown, citations: [])
            }
            if seenURLs.insert(citation.url).inserted {
                citations.append(citation)
            }
        }

        guard !citations.isEmpty else {
            return WebCitationsResult(body: markdown, citations: [])
        }
        return WebCitationsResult(body: body, citations: citations)
    }

    /// 按首次出现顺序选出最多 `limit` 个不同站点的出典，用于操作行重叠圆标。
    static func distinctSiteSources(_ citations: [WebCitation], limit: Int = 3) -> [WebCitation] {
        guard limit > 0 else { return [] }
        var seenSites = Set<String>()
        var result: [WebCitation] = []
        result.reserveCapacity(min(limit, citations.count))
        for citation in citations {
            if seenSites.insert(citation.siteKey).inserted {
                result.append(citation)
                if result.count >= limit { break }
            }
        }
        return result
    }

    /// 校验公网 DNS 主机名：仅 ASCII 合法标签、至少两级、非 IP、非保留本地/测试顶级域；保留二级域名以上时去掉 `www.`。
    static func validatedPublicHostname(_ raw: String) -> String? {
        let trimmed = ChatText.trim(raw).lowercased()
        guard !trimmed.isEmpty, trimmed.utf8.count <= 253 else { return nil }
        guard !trimmed.hasPrefix("."), !trimmed.hasSuffix(".") else { return nil }

        // 仅允许 ASCII DNS 字符（含 punycode xn--），排除空白、端口、路径、查询串、方括号、IPv6、非 ASCII。
        for scalar in trimmed.unicodeScalars {
            guard scalar.isASCII else { return nil }
            let ok = ChatText.isASCIIAlphanumeric(scalar) || scalar == "-" || scalar == "."
            guard ok else { return nil }
        }

        let labels = trimmed.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2 else { return nil }
        for label in labels {
            guard !label.isEmpty, label.count <= 63 else { return nil }
            let scalars = label.unicodeScalars
            guard let first = scalars.first, let last = scalars.last,
                  ChatText.isASCIIAlphanumeric(first), ChatText.isASCIIAlphanumeric(last) else {
                return nil
            }
        }

        // 顶级域必须为 2+ 纯字母或合法 punycode（`xn--...`），同时自动排除所有 IPv4 / 纯数字顶级域。
        let tld = String(labels[labels.count - 1])
        if nonPublicTLDs.contains(tld) { return nil }
        let isAlphaTLD = tld.count >= 2 && tld.unicodeScalars.allSatisfy(ChatText.isASCIILetter)
        let isPunycodeTLD = tld.hasPrefix("xn--") && tld.count >= 6
        guard isAlphaTLD || isPunycodeTLD else { return nil }

        return stripLeadingWww(trimmed)
    }

    /// 构造仅携带已校验公网主机名的 favicon 地址。
    static func faviconURL(forPublicHost host: String) -> String? {
        guard let valid = validatedPublicHostname(host), !isRedirectProxyHost(valid) else { return nil }
        return faviconBasePrefix + valid
    }

    /// 打开链接前再次确认是安全的 `http(s)` URL。
    static func safeOpenURL(_ raw: String) -> URL? {
        guard let parsed = HttpUrl.parse(raw), !parsed.hasUserInfo else {
            return nil
        }
        return URL(string: parsed.absoluteString)
    }

    // MARK: - 内部解析

    private static func insideCodeBlock(_ body: String) -> Bool {
        var fence = ""
        var listIndent = 0
        for line in body.split(whereSeparator: \.isNewline) {
            let indent = line.prefix(while: { $0 == " " }).count
            if indent < listIndent, indent < line.count {
                fence = ""
                listIndent = 0
            }
            var prefix = listIndent
            if fence.isEmpty, let range = line.range(of: #"^ {0,3}(?:[-+*]|[0-9]{1,9}[.)]) {1,4}"#, options: .regularExpression) {
                prefix = line[range].count
            }
            guard indent <= prefix + 3 else { continue }
            let text = line.dropFirst(max(indent, prefix))
            guard let mark = text.first, mark == "`" || mark == "~" else { continue }
            let run = text.prefix(while: { $0 == mark })
            guard run.count >= 3 else { continue }
            let rest = text.dropFirst(run.count)
            if fence.isEmpty {
                if mark != "`" || !rest.contains(mark) {
                    fence = String(run)
                    listIndent = prefix
                }
            } else if run.hasPrefix(fence), rest.allSatisfy(\.isWhitespace) {
                fence = ""
                listIndent = 0
            }
        }
        return !fence.isEmpty && listIndent == 0
    }

    private struct MarkerSplit {
        let markerStart: String.Index
        let contentStart: String.Index
        let isCRLF: Bool
    }

    /// 从末尾找最后一个 `\n\nSources:\n`（兼容 `\r\n\r\nSources:\r\n`）。
    private static func findTrailingMarker(in markdown: String) -> MarkerSplit? {
        let lfRange = markdown.range(of: "\n\nSources:\n", options: .backwards)
        let crlfRange = markdown.range(of: "\r\n\r\nSources:\r\n", options: .backwards)
        switch (lfRange, crlfRange) {
        case (let lf?, let crlf?):
            if crlf.lowerBound > lf.lowerBound {
                return MarkerSplit(markerStart: crlf.lowerBound, contentStart: crlf.upperBound, isCRLF: true)
            }
            return MarkerSplit(markerStart: lf.lowerBound, contentStart: lf.upperBound, isCRLF: false)
        case (let lf?, nil):
            return MarkerSplit(markerStart: lf.lowerBound, contentStart: lf.upperBound, isCRLF: false)
        case (nil, let crlf?):
            return MarkerSplit(markerStart: crlf.lowerBound, contentStart: crlf.upperBound, isCRLF: true)
        case (nil, nil):
            return nil
        }
    }

    /// 解析单行 `- [<title>](<<url>>)`，严格匹配 `formatWebCitations` 输出。
    private static func parseCitationLine(_ line: Substring) -> WebCitation? {
        guard line.hasPrefix("- ["), line.hasSuffix(">)") else { return nil }
        let inner = line.dropFirst(3).dropLast(2)
        guard let separator = inner.range(of: "](<") else { return nil }

        let rawTitle = String(inner[..<separator.lowerBound])
        let rawURL = String(inner[separator.upperBound...])

        // `formatWebCitations` 会剔除 `[` `]` `\` 并折叠空白，含这些字符的不是服务端出典行。
        for scalar in rawTitle.unicodeScalars {
            if scalar == "[" || scalar == "]" || scalar == "\\" || scalar == "\r" || scalar == "\n" {
                return nil
            }
        }
        guard !rawURL.isEmpty else { return nil }
        for scalar in rawURL.unicodeScalars {
            if scalar.value <= 0x20 || scalar.value == 0x7F || scalar == "<" || scalar == ">" {
                return nil
            }
        }

        guard let parsed = HttpUrl.parse(rawURL), !parsed.hasUserInfo else {
            return nil
        }

        let trimmedTitle = ChatText.trim(rawTitle)
        let displayHost: String
        let faviconHost: String?

        if isGoogleRedirect(parsed) {
            if let resolved = resolveGoogleRedirectHost(parsed, title: trimmedTitle) {
                displayHost = resolved
                faviconHost = resolved
            } else {
                displayHost = stripLeadingWww(parsed.host)
                faviconHost = nil
            }
        } else {
            displayHost = stripLeadingWww(parsed.host)
            faviconHost = validatedPublicHostname(parsed.host)
        }

        let title = trimmedTitle.isEmpty ? displayHost : trimmedTitle
        return WebCitation(
            url: parsed.absoluteString,
            title: title,
            displayHost: displayHost,
            siteKey: displayHost.lowercased(),
            faviconHost: faviconHost
        )
    }

    private static func isRedirectProxyHost(_ host: String) -> Bool {
        host == "vertexaisearch.cloud.google.com"
    }

    private static func isGoogleRedirect(_ url: HttpUrl) -> Bool {
        if isRedirectProxyHost(url.host) { return true }
        return (url.host == "google.com" || url.host == "www.google.com") && url.encodedPath == "/url"
    }

    /// Google Grounding 重定向链接（`vertexaisearch.cloud.google.com` / `google.com/url`）：
    /// 优先从 `google.com/url` 的 `q`/`url` 参数提取目标主机，其次识别标题里的公网域名（Gemini 常把域名当作标题）。
    private static func resolveGoogleRedirectHost(_ url: HttpUrl, title: String) -> String? {
        if (url.host == "google.com" || url.host == "www.google.com") && url.encodedPath == "/url" {
            for param in ["q", "url"] {
                if let target = url.queryParameter(param),
                   let targetUrl = HttpUrl.parse(target),
                   let valid = validatedPublicHostname(targetUrl.host),
                   !isRedirectProxyHost(valid) {
                    return valid
                }
            }
        }
        guard !title.isEmpty else { return nil }
        if let valid = validatedPublicHostname(title), !isRedirectProxyHost(valid) {
            return valid
        }
        if title.lowercased().hasPrefix("http://") || title.lowercased().hasPrefix("https://"),
           let parsedTitle = HttpUrl.parse(title),
           let valid = validatedPublicHostname(parsedTitle.host),
           !isRedirectProxyHost(valid) {
            return valid
        }
        return nil
    }

    /// 去掉开头的 `www.`（前提是去掉后仍至少有两个标签，避免把 `www.com` 削成 `com`）。
    private static func stripLeadingWww(_ host: String) -> String {
        if host.hasPrefix("www."), host.dropFirst(4).contains(".") {
            return String(host.dropFirst(4))
        }
        return host
    }
}
