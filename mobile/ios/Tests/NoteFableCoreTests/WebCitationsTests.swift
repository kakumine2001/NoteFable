import Foundation
import XCTest
@testable import NoteFableCore

final class WebCitationsTests: XCTestCase {
    func testSourceIconMatchesWebWithoutArticlePathOrQuery() {
        let result = WebCitations.parse("Answer\n\nSources:\n- [YOUTRUST](<https://youtrust.jp/articles/1?q=test#post>)")
        XCTAssertEqual(result.citations.first?.faviconURL, "https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=64&url=https://youtrust.jp")
    }

    // MARK: - 精确末尾解析

    func testParsesExactFormatWebCitationsTrailingBlock() {
        let markdown = """
        Here is the answer with [inline link](https://inline.example.com).

        Sources:
        - [Docs Guide](<https://example.com/a?x=%3C1%3E>)
        - [Swift (programming language)](<https://en.wikipedia.org/wiki/Swift_(programming_language)>)
        - [Second](<http://www.example.org/b>)
        """

        let result = WebCitations.parse(markdown)
        XCTAssertEqual(result.body, "Here is the answer with [inline link](https://inline.example.com).")
        XCTAssertEqual(result.citations.count, 3)

        XCTAssertEqual(result.citations[0].title, "Docs Guide")
        XCTAssertEqual(result.citations[0].url, "https://example.com/a?x=%3C1%3E")
        XCTAssertEqual(result.citations[0].displayHost, "example.com")
        XCTAssertEqual(result.citations[0].faviconURL, WebCitations.faviconBasePrefix + "example.com")
        XCTAssertEqual(result.citations[0].fallbackMonogram, "E")

        XCTAssertEqual(result.citations[1].title, "Swift (programming language)")
        XCTAssertEqual(result.citations[1].url, "https://en.wikipedia.org/wiki/Swift_(programming_language)")
        XCTAssertEqual(result.citations[1].displayHost, "en.wikipedia.org")

        XCTAssertEqual(result.citations[2].title, "Second")
        XCTAssertEqual(result.citations[2].url, "http://www.example.org/b")
        XCTAssertEqual(result.citations[2].displayHost, "example.org")
        XCTAssertEqual(result.citations[2].faviconURL, WebCitations.faviconBasePrefix + "example.org")
    }

    func testParsesCRLFAndKeepsEarlierSourcesMentionInBody() {
        let markdown = "Earlier note:\r\n\r\nSources:\r\n- plain bullet\r\n\r\nFinal answer.\r\n\r\nSources:\r\n- [Qiita](<https://qiita.com/>)"
        let result = WebCitations.parse(markdown)
        XCTAssertEqual(result.body, "Earlier note:\r\n\r\nSources:\r\n- plain bullet\r\n\r\nFinal answer.")
        XCTAssertEqual(result.citations.count, 1)
        XCTAssertEqual(result.citations[0].displayHost, "qiita.com")
    }

    func testFencedListItems() {
        let footer = "\n\nSources:\n- [Docs](<https://developer.mozilla.org/>)"
        for body in ["- ```js\n  f()\n  ```\n\nConclusion", "10. ~~~js\n    f()\n    ~~~", "* ```js\n  f()\n\nConclusion"] {
            XCTAssertEqual(WebCitations.parse(body + footer).body, body)
        }
        XCTAssertTrue(WebCitations.parse("~~~md\n- ~~~" + footer).citations.isEmpty)
    }

    func testDomainOnlyLabelsAndMultipleCRLFLinks() {
        let markdown = "Answer\r\n\r\nSources:\r\n- [note.com](<https://note.com/1>)\r\n- [Second](<https://note.com/2>)"
        let result = WebCitations.parse(markdown)
        XCTAssertEqual(result.citations.map(\.hasDistinctTitle), [false, true])
    }

    func testEmptyTitleFallsBackToDisplayHost() {
        let markdown = "Answer\n\nSources:\n- [   ](<https://www.apple.com/ios>)"
        let result = WebCitations.parse(markdown)
        XCTAssertEqual(result.body, "Answer")
        XCTAssertEqual(result.citations.count, 1)
        XCTAssertEqual(result.citations[0].title, "apple.com")
        XCTAssertEqual(result.citations[0].displayHost, "apple.com")
    }

    // MARK: - 保留普通 Markdown（非精确格式一律不拆）

    func testPreservesNormalMarkdownWhenNotExactTrailingFormat() {
        let cases: [String] = [
            // 缺少空行（单换行）
            "Answer\nSources:\n- [A](<https://example.com>)",
            // Markdown 标题而非纯 Sources:
            "Answer\n\n## Sources:\n- [A](<https://example.com>)",
            "**Sources:**\n- [A](<https://example.com>)",
            // 普通 Markdown 链接（没有尖括号 <...>）
            "Answer\n\nSources:\n- [A](https://example.com)",
            // 后面还有正文段落
            "Answer\n\nSources:\n- [A](<https://example.com>)\n\nClosing remarks.",
            // 后面多出空行
            "Answer\n\nSources:\n- [A](<https://example.com>)\n",
            // 代码块示例里
            "Example:\n```md\nAnswer\n\nSources:\n- [A](<https://example.com>)\n```",
            "~~~md\n\nSources:\n- [A](<https://example.com>)",
            "Answer\n\nSources:\n- [A](<https://user@example.com>)",
            // 混入非链接条目
            "Answer\n\nSources:\n- [A](<https://example.com>)\n- Plain text",
            // 标题含 formatWebCitations 会剔除的方括号或反斜杠
            "Answer\n\nSources:\n- [Bad [title]](<https://example.com>)",
            "Answer\n\nSources:\n- [Bad \\title](<https://example.com>)",
            // 非 http(s) 危险协议或相对路径
            "Answer\n\nSources:\n- [XSS](<javascript:alert(1)>)",
            "Answer\n\nSources:\n- [Data](<data:text/html,hi>)",
            "Answer\n\nSources:\n- [Local](<file:///etc/passwd>)",
            "Answer\n\nSources:\n- [Rel](</relative/path>)",
            // 链接里含空格或尖括号
            "Answer\n\nSources:\n- [Space](<https://example.com/a b>)",
            "Answer\n\nSources:\n- [Angle](<https://example.com/<1>>)",
            // 空来源列表
            "Answer\n\nSources:\n",
        ]

        for input in cases {
            let result = WebCitations.parse(input)
            XCTAssertEqual(result.body, input, "Should preserve markdown for: \(input)")
            XCTAssertTrue(result.citations.isEmpty, "Should not parse citations for: \(input)")
        }
    }

    // MARK: - URL 去重与不同站点图标上限

    func testDeduplicatesByCanonicalURLAndPicksUpToThreeDistinctSites() {
        let markdown = """
        Summary.

        Sources:
        - [First Note](<https://note.com/a>)
        - [First Note Duplicate](<HTTPS://NOTE.COM/a>)
        - [Second Note](<https://www.note.com/b>)
        - [Qiita](<https://qiita.com>)
        - [Qiita Trailing Slash Duplicate](<https://qiita.com/>)
        - [CodeZine](<https://codezine.jp/article/1>)
        - [Marui Unite](<https://marui-unite.co.jp/about>)
        """

        let result = WebCitations.parse(markdown)
        XCTAssertEqual(result.body, "Summary.")
        XCTAssertEqual(result.citations.map(\.title), [
            "First Note",
            "Second Note",
            "Qiita",
            "CodeZine",
            "Marui Unite",
        ])

        let icons = WebCitations.distinctSiteSources(result.citations, limit: 3)
        XCTAssertEqual(icons.map(\.siteKey), ["note.com", "qiita.com", "codezine.jp"])
    }

    // MARK: - Google Grounding 重定向链接

    func testHandlesGoogleRedirectLinksWithDomainAsTitle() {
        let markdown = """
        Grounding summary.

        Sources:
        - [qiita.com](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ111>)
        - [www.swift.org](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ222>)
        - [Unresolved Article Title](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ333>)
        - [Google URL Redirect](<https://www.google.com/url?q=https%3A%2F%2Fcodezine.jp%2Farticle%2F42>)
        """

        let result = WebCitations.parse(markdown)
        XCTAssertEqual(result.body, "Grounding summary.")
        XCTAssertEqual(result.citations.count, 4)

        // 1. vertexaisearch 重定向 + 标题为域名：保留原重定向点击地址，识别真实站点与 favicon
        XCTAssertEqual(result.citations[0].url, "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ111")
        XCTAssertEqual(result.citations[0].title, "qiita.com")
        XCTAssertEqual(result.citations[0].displayHost, "qiita.com")
        XCTAssertEqual(result.citations[0].siteKey, "qiita.com")
        XCTAssertEqual(result.citations[0].faviconURL, WebCitations.faviconBasePrefix + "qiita.com")
        XCTAssertEqual(result.citations[0].fallbackMonogram, "Q")

        // 2. 带 www. 的域名标题自动归一化
        XCTAssertEqual(result.citations[1].displayHost, "swift.org")
        XCTAssertEqual(result.citations[1].faviconURL, WebCitations.faviconBasePrefix + "swift.org")

        // 3. 标题不是域名的 Google 重定向：绝不向 Google favicon 请求代理主机，兜底为地球图标
        XCTAssertEqual(result.citations[2].displayHost, "vertexaisearch.cloud.google.com")
        XCTAssertNil(result.citations[2].faviconHost)
        XCTAssertNil(result.citations[2].faviconURL)
        XCTAssertNil(result.citations[2].fallbackMonogram)

        // 4. google.com/url?q=... 从目标参数提取站点
        XCTAssertEqual(result.citations[3].displayHost, "codezine.jp")
        XCTAssertEqual(result.citations[3].faviconURL, WebCitations.faviconBasePrefix + "codezine.jp")

        // 3 个不重复站点圆标
        let icons = WebCitations.distinctSiteSources(result.citations, limit: 3)
        XCTAssertEqual(icons.map(\.siteKey), ["qiita.com", "swift.org", "vertexaisearch.cloud.google.com"])
    }

    // MARK: - 公网 DNS 主机名与安全 URL 校验

    func testValidatedPublicHostnameAcceptsOnlyPublicDNSHosts() {
        XCTAssertEqual(WebCitations.validatedPublicHostname("Qiita.COM"), "qiita.com")
        XCTAssertEqual(WebCitations.validatedPublicHostname("www.swift.org"), "swift.org")
        XCTAssertEqual(WebCitations.validatedPublicHostname("www.com"), "www.com")
        XCTAssertEqual(WebCitations.validatedPublicHostname("developer.apple.com"), "developer.apple.com")
        XCTAssertEqual(WebCitations.validatedPublicHostname("xn--bcher-kva.de"), "xn--bcher-kva.de")
        XCTAssertEqual(WebCitations.validatedPublicHostname("foo.xn--p1ai"), "foo.xn--p1ai")

        let rejected = [
            "",
            "localhost",
            "app.localhost",
            "printer.local",
            "service.internal",
            "wiki.intranet",
            "db.corp",
            "nas.home",
            "router.lan",
            "1.0.0.127.in-addr.arpa",
            "fixtures.notefable.invalid",
            "staging.test",
            "demo.example",
            "hidden.onion",
            "127.0.0.1",
            "192.168.1.10",
            "8.8.8.8",
            "::1",
            "[::1]",
            "https://qiita.com/articles/1",
            "qiita.com/path",
            "qiita.com?a=1",
            "qiita.com:443",
            "user@qiita.com",
            ".qiita.com",
            "qiita.com.",
            "qiita..com",
            "-qiita.com",
            "qiita-.com",
            "a.b",
            "例え.jp",
        ]
        for host in rejected {
            XCTAssertNil(WebCitations.validatedPublicHostname(host), "Should reject host: \(host)")
            XCTAssertNil(WebCitations.faviconURL(forPublicHost: host), "Should reject favicon URL for: \(host)")
        }
        XCTAssertNil(WebCitations.faviconURL(forPublicHost: "vertexaisearch.cloud.google.com"))
    }

    func testSafeOpenURLAllowsOnlyHttpAndHttps() {
        XCTAssertEqual(WebCitations.safeOpenURL("https://qiita.com/a?x=1")?.absoluteString, "https://qiita.com/a?x=1")
        XCTAssertEqual(WebCitations.safeOpenURL("http://example.com")?.absoluteString, "http://example.com/")
        XCTAssertNil(WebCitations.safeOpenURL("javascript:alert(1)"))
        XCTAssertNil(WebCitations.safeOpenURL("tel:123456"))
        XCTAssertNil(WebCitations.safeOpenURL("notefable://share?id=1"))
    }

    // MARK: - UiMessage 与 ChatFind 一致性（只拆助手普通回答，保留原文）

    func testInterruptedAnswerKeepsCitationsAndRendersTheErrorOutsideMarkdown() {
        let body = "Reply 🦉"
        let markdown = "\(body)\n\nSources:\n- [Docs](<https://example.org/a>)"
        let error = "Request failed: Stream ended."
        let message = UiMessage("a", .assistant, "\(markdown)\n\n\(error)", activity: [
            .failure(id: "f", offset: markdown.utf16.count + 2, detail: "Stream ended."),
        ])
        let parts = message.displayedAnswerParts(SystemText.empty.translator("en"))
        XCTAssertEqual(message.answerMarkdown, markdown)
        XCTAssertEqual(parts.body, body)
        XCTAssertEqual(parts.citations.count, 1)
        XCTAssertEqual(UiMessage("b", .assistant, error, failure: FailureInfo(offset: 0, detail: "Stream ended.")).answerMarkdown, "")
        XCTAssertEqual(UiMessage("c", .assistant, error).answerMarkdown, error)
    }

    func testUiMessageStripsOnlyAssistantAndKeepsUserRawContent() {
        let raw = "Reply body.\n\nSources:\n- [Apple Docs](<https://developer.apple.com/swift>)"
        let translator = SystemText.empty.translator("en")

        let assistant = UiMessage("a1", .assistant, raw)
        let assistantParts = assistant.displayedAnswerParts(translator)
        XCTAssertEqual(assistantParts.body, "Reply body.")
        XCTAssertEqual(assistantParts.citations.count, 1)
        XCTAssertEqual(assistant.displayedAnswer(translator), "Reply body.")
        // 原始 content（复制、存笔记、导出用）保持不动。
        XCTAssertEqual(assistant.content, raw)

        let user = UiMessage("u1", .user, raw)
        XCTAssertEqual(user.displayedAnswerParts(translator).body, raw)
        XCTAssertTrue(user.displayedAnswerParts(translator).citations.isEmpty)

        let failed = UiMessage("a2", .assistant, raw, errorDetail: "Network error")
        XCTAssertTrue(failed.displayedAnswerParts(translator).citations.isEmpty)

        let limit = UiMessage("a3", .assistant, raw, usageLimit: true)
        XCTAssertTrue(limit.displayedAnswerParts(translator).citations.isEmpty)
    }

    @MainActor
    func testChatFindSearchesDisplayedBodyWithoutHiddenSourcesBlock() {
        let raw = "Kyoto autumn guide.\n\nSources:\n- [HiddenCitationWord](<https://example.com/guide>)"
        let messages = [UiMessage("a1", .assistant, raw)]
        let find = ChatFindModel()
        find.open()

        find.setQuery("HiddenCitationWord", messages: messages, systemText: SystemText.empty.translator("en"))
        XCTAssertEqual(find.state.count, 0)

        find.setQuery("Kyoto", messages: messages, systemText: SystemText.empty.translator("en"))
        XCTAssertEqual(find.state.count, 1)
    }

    func testPrivateHostCitationStillParsesButUsesGlobeFallback() {
        let markdown = "Local note.\n\nSources:\n- [Router](<http://192.168.1.1/status>)\n- [Dev](<http://localhost:3000/docs>)"
        let result = WebCitations.parse(markdown)
        XCTAssertEqual(result.body, "Local note.")
        XCTAssertEqual(result.citations.count, 2)
        XCTAssertEqual(result.citations[0].displayHost, "192.168.1.1")
        XCTAssertNil(result.citations[0].faviconHost)
        XCTAssertNil(result.citations[0].faviconURL)
        XCTAssertNil(result.citations[0].fallbackMonogram)
        XCTAssertEqual(result.citations[1].displayHost, "localhost")
        XCTAssertNil(result.citations[1].faviconHost)
        XCTAssertNil(result.citations[1].fallbackMonogram)
    }

    #if DEBUG
    func testSourcesFixtureSessionParsesExpectedCitationsAndDistinctIcons() async throws {
        let samplePNG = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        let catalog = FixtureCatalog(image: samplePNG)
        let api = makeApi(FixtureTransport(catalog: catalog), baseUrl: FixtureMode.baseURL)
        let messages = try await api.messages(sessionId: FixtureCatalog.IDs.sourcesSession)
        XCTAssertEqual(messages.count, 2)

        let parsed = WebCitations.parse(messages[1].content)
        XCTAssertFalse(parsed.body.contains("Sources:"))
        XCTAssertEqual(parsed.citations.count, 6)
        XCTAssertEqual(parsed.citations[1].displayHost, "swift.org")
        XCTAssertEqual(parsed.citations[1].faviconURL, WebCitations.faviconBasePrefix + "swift.org")
        XCTAssertEqual(
            WebCitations.distinctSiteSources(parsed.citations, limit: 3).map(\.siteKey),
            ["developer.apple.com", "swift.org", "qiita.com"]
        )
    }
    #endif
}
