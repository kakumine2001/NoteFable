#if DEBUG
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Debug fixture 模式使用的保留域名（RFC 6761 `.invalid` 永远不会解析到任何真实服务器）。
enum FixtureMode {
    static let host = "fixtures.notefable.invalid"
    static let baseURL = "https://fixtures.notefable.invalid"
    static let siteURL = "https://site.notefable.invalid"
}

/// 为 CI 模拟器截图和 Core 集成测试提供贴近真实产品的离线 JSON / 图片 / SSE 应答。
/// 日期统一相对 [now] 计算（UTC ISO-8601 带毫秒），所有 ID 都满足 `ChatLink.isLinkId` 和编辑器 `REVEAL_TARGET` 规则。
struct FixtureCatalog: Sendable {
    enum Account: String, Sendable {
        case signedIn = "signed-in"
        case guest
    }

    enum Prompts {
        static let rejected = "Check this route against my notes."
        static let streaming = "Compare Liquid Glass and earlier blur materials on iOS."
        static let projectNote = "Make a note comparing Liquid Glass and blur in this project."
        static let streamed = "Summarize Liquid Glass and blur materials on iOS."
        /// 截图场景 chat-find-narrow 的检索词：`findSession` 里有五千多处（数到上限 `ChatFind.maxMatches`）。
        static let findStress = "step"
    }

    enum IDs {
        static let kyotoSession = "fx-session-kyoto"
        static let glassSession = "fx-session-glass"
        static let ramenSession = "fx-session-ramen"
        static let meetingSession = "fx-session-meeting"
        static let liveSession = "fx-session-live"
        /// 两个场景共用长回答，分开缓存，避免 chat-regenerate 换上的短回答进入 chat-scrolled。
        static let longSession = "fx-session-long"
        static let scrolledSession = "fx-session-scrolled"
        /// 只给截图与 UI 测试场景 chat-image / chat-image-viewer：单轮生成图片对话。不在聊天列表里。
        static let imageSession = "fx-session-image"
        /// 只给截图场景 chat-sources / chat-sources-sheet：联网搜索出典（含重复站点与 Google 重定向链接）。不在聊天列表里。
        static let sourcesSession = "fx-session-sources"
        /// 只给截图场景 chat-find-narrow：回答是一段很长的步数记录，检索词 `Prompts.findStress` 有五千多处。不在聊天列表里。
        static let findSession = "fx-session-find"

        static let tripPage = "fx-page-trip"
        static let packingPage = "fx-page-packing"
        static let glassPage = "fx-page-glass"
        static let roadmapPage = "fx-page-roadmap"
        static let boardPage = "fx-page-board"
        static let meetingPage = "fx-page-meeting"
        static let draftPage = "fx-page-draft"

        static let appProject = "fx-project-app"
        static let studyProject = "fx-project-study"

        static let travelGroup = "fx-group-travel"
        static let workGroup = "fx-group-work"

        static let routeAttachment = "fx-att-route"
        static let postcardImage = "fx-img-postcard"
    }

    static let editorPages: [String: (title: String, icon: String?, kind: PageKind)] = [
        IDs.tripPage: ("Kyoto trip plan", "🗺️", .note),
        IDs.packingPage: ("Packing list", "🧳", .note),
        IDs.glassPage: ("Liquid Glass checklist", "🫧", .note),
        IDs.boardPage: ("Navigation sketch", nil, .whiteboard),
        IDs.roadmapPage: ("Q4 roadmap", nil, .slides),
    ]

    private static let answerLead = "Liquid Glass "
    private static let answerBody = """
    refracts the content scrolling behind it, while earlier blur materials only frost the backdrop.

    - **iOS 26+:** live refraction and interactive highlights.
    - **iOS 17–18:** frosted system materials.
    - **Reduce Transparency:** solid high-contrast surfaces.
    """

    var account: Account
    var now: Date
    var models: Data?
    var kinds: Data?
    var image: Data
    var streamHoldsOpen: Bool
    /// 传入应用内强制语言（例如 `ar-app` 截图变体）时同步回账号上的 `locale`，避免登录后 `syncWithAccount` 把偏好覆盖回 Auto。
    var appLanguage: String?
    /// 默认数据，或应用商店截图的学习场景（FixtureStoreData.swift）。
    var story: Story

    init(
        account: Account = .signedIn,
        now: Date = Date(),
        models: Data? = nil,
        kinds: Data? = nil,
        image: Data,
        streamHoldsOpen: Bool = false,
        appLanguage: String? = nil,
        story: Story = .standard
    ) {
        self.account = account
        self.now = now
        self.models = models
        self.kinds = kinds
        self.image = image
        self.streamHoldsOpen = streamHoldsOpen
        self.appLanguage = appLanguage
        self.story = story
    }

    private var projectChatSent = false
    /// `projects-overview-empty` 场景期间项目列表回答为空（FixtureTransport.setProjectsHidden）。
    var projectsHidden = false
    /// `projects-overview-failed` 场景期间读项目列表失败（FixtureTransport.setProjectsFailing）。
    var projectsFailing = false

    mutating func reply(to request: HTTPRequest) -> FixtureTransport.Reply? {
        guard request.url.host?.lowercased() == FixtureMode.host,
              let components = URLComponents(url: request.url, resolvingAgainstBaseURL: false)
        else { return nil }

        let method = request.method.uppercased()
        let path = components.percentEncodedPath
        let segments = path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        let query = components.queryItems ?? []

        // 商店故事先换掉自己有内容的接口，其余照下面的默认应答。
        if story == .store,
           let value = FixtureStoreData(now: now, signedIn: account == .signedIn, appLanguage: appLanguage, kinds: kinds)
               .payload(method: method, path: path, query: query)
        {
            return jsonReply(value)
        }

        // 1. 固定路径优先，再匹配带 :id 的路径。
        switch (method, path) {
        case ("GET", "/api/models"):
            return modelsReply()

        case ("GET", "/api/sessions"):
            let original = sessionsPayload()
            guard projectChatSent else { return jsonReply(original) }
            let row: JSONValue = [
                "id": .string(IDs.liveSession), "title": .string(Prompts.projectNote),
                "projectId": .string(IDs.appProject), "updatedAt": .string(iso(0)),
            ]
            return jsonReply(["sessions": .array([row] + (original["sessions"]?.arrayValue ?? []))])

        case ("POST", "/api/sessions"):
            let projectId = JSONValue.parse(bodyData(request.body))?["projectId"]?.stringValue
            let session: JSONValue = [
                "id": .string(IDs.liveSession),
                "title": "New chat",
                "icon": .null,
                "pinned": false,
                "position": 0,
                "projectId": projectId.map(JSONValue.string) ?? .null,
                "updatedAt": .string(iso(0)),
            ]
            return jsonReply(["session": session], status: 201)

        case ("POST", "/api/sessions/reorder"):
            return sessionsReorderReply(JSONValue.parse(bodyData(request.body)))

        case ("POST", "/api/transcribe/live"):
            return jsonReply(["code": "voice_batch", "error": "Unavailable"], status: 503)

        case ("POST", "/api/transcribe"):
            return jsonReply(["text": "Can we add a coffee stop on the way to the temple?"])

        case ("POST", "/api/chat"):
            return chatStreamReply(for: request)

        case ("GET", "/api/account"):
            return jsonReply(accountPayload())

        case ("PATCH", "/api/account"):
            return jsonReply(["user": signedInUserPayload()])

        case ("POST", "/api/account/avatar"):
            return jsonReply(["user": signedInUserPayload()], status: 201)

        case ("DELETE", "/api/account"), ("POST", "/api/auth/signout"):
            return jsonReply(["ok": true])

        case ("GET", "/api/chat-projects"):
            if projectsFailing { return jsonReply(["error": "Failed to load projects."], status: 500) }
            return jsonReply(projectsHidden ? ["projects": .array([])] : projectsPayload())

        case ("POST", "/api/chat-projects"):
            let req = JSONValue.parse(bodyData(request.body))
            let name = req?["name"]?.stringValue ?? "New project"
            let icon = req?["icon"]
            let color = req?["color"]
            let desc = req?["description"]
            return jsonReply([
                "project": [
                    "id": "fx-project-new",
                    "name": .string(name),
                    "description": desc ?? .null,
                    "icon": icon ?? .null,
                    "color": color ?? .null,
                    "pinned": false,
                    "position": 99,
                    "noteCount": 0,
                    "pageCount": 0,
                    "fileCount": 0,
                    "knowledgeCount": 0,
                    "hasInstructions": false,
                ],
            ], status: 201)

        case ("POST", "/api/chat-projects/reorder"):
            return projectsReorderReply(JSONValue.parse(bodyData(request.body)))

        case ("GET", "/api/pages"):
            let isRecent = query.contains { $0.name == "recent" && $0.value == "1" }
            return jsonReply(isRecent ? recentPagesPayload() : pagesPayload())

        case ("POST", "/api/pages"):
            let req = JSONValue.parse(bodyData(request.body))
            let kind = req?["kind"]?.stringValue ?? "note"
            let title = req?["title"]?.stringValue ?? "Untitled"
            let groupId = req?["groupId"]
            let parentId = req?["parentId"]
            let page: JSONValue = [
                "id": "fx-page-new",
                "kind": .string(kind),
                "position": 99,
                "title": .string(title),
                "icon": .null,
                "version": 1,
                "groupId": groupId ?? .null,
                "parentId": parentId ?? .null,
                "createdAt": .string(iso(0)),
                "updatedAt": .string(iso(0)),
            ]
            return jsonReply(["page": page], status: 201)

        case ("POST", "/api/pages/reorder"):
            return jsonReply(["items": []])

        case ("GET", "/api/pages/trash"), ("DELETE", "/api/pages/trash"):
            return jsonReply(method == "GET" ? trashPayload() : ["ok": true])

        case ("GET", "/api/pages/covers"), ("GET", "/api/account/avatar"):
            return imageReply()

        case ("GET", "/api/search"):
            let q = query.first(where: { $0.name == "q" })?.value ?? ""
            let scope = query.first(where: { $0.name == "scope" })?.value ?? "all"
            // mode=semantic：样例里没有另外的意思相近的笔记（关键词的结果已经在 mode=keyword 里给了）。
            if query.first(where: { $0.name == "mode" })?.value == "semantic" {
                return jsonReply(["query": .string(q), "notes": .array([]), "chats": .array([])])
            }
            return jsonReply(searchPayload(query: q, scope: scope))

        case ("GET", "/api/billing"):
            guard account == .signedIn else {
                return jsonReply(["error": "Sign in to view your plan."], status: 401)
            }
            return jsonReply(billingPayload())

        case ("GET", "/api/custom-instructions"), ("PUT", "/api/custom-instructions"):
            guard account == .signedIn else {
                return jsonReply(["error": "Sign in to edit custom instructions."], status: 401)
            }
            return jsonReply(["instructions": "Keep answers concise. Use metric units."])

        case ("GET", "/api/app-icon"):
            guard account == .signedIn else {
                return jsonReply(["error": "Sign in to manage app icon."], status: 401)
            }
            return jsonReply([
                "icon": .null,
                "updatedAt": .string(iso(-20 * 86400)),
                "account": "fx-account",
            ])

        case ("PUT", "/api/app-icon"):
            return jsonReply([
                "icon": JSONValue.parse(bodyData(request.body))?["icon"] ?? .null,
                "updatedAt": .string(iso(0)),
                "account": "fx-account",
            ])

        case ("GET", "/api/i18n"):
            return jsonReply(["locale": "en"])

        case ("POST", "/api/native-auth/nonce"):
            return jsonReply(["nonce": "fx-nonce"])

        case ("POST", "/api/native-auth/apple"):
            return jsonReply(["nonce": "fx-apple-nonce"])

        case ("GET", "/api/auth/csrf"):
            return jsonReply(["csrfToken": "fx-csrf"])

        case ("POST", "/api/auth/email/start"),
             ("POST", "/api/auth/email/verify"),
             ("POST", "/api/reports"):
            return jsonReply(["ok": true])

        case ("POST", "/api/uploads"):
            // 输入栏添加附件后立即在后台上传（EagerUploads）；样例模式走 local 模式直接完成，让 chat-composer 截图显示就绪瓷砖。
            let count = max(1, JSONValue.parse(bodyData(request.body))?["files"]?.arrayValue?.count ?? 1)
            let uploads = (0..<count).map { index -> JSONValue in
                ["path": .string("fx-upload/\(index)"), "ticket": .string("fx-ticket-\(index)")]
            }
            return jsonReply(["mode": "local", "uploads": .array(uploads)])

        case ("PUT", "/api/uploads/local"), ("DELETE", "/api/uploads"):
            return jsonReply(["ok": true])

        case ("POST", "/api/images"):
            return jsonReply(["error": "Disabled in fixture mode."], status: 503)

        default:
            break
        }

        // 2. 带 :id 的路径。
        if segments.count == 4, segments[0] == "api", segments[1] == "sessions" {
            let sid = segments[2]
            switch (method, segments[3]) {
            case ("GET", "messages"):
                return messagesReply(sessionId: sid)
            case ("POST", "stop"), ("POST", "versions"):
                return jsonReply(["ok": true])
            case ("POST", "page"):
                return jsonReply(["error": "Disabled in fixture mode."], status: 503)
            default:
                break
            }
        }

        if segments.count == 3, segments[0] == "api", segments[1] == "sessions" {
            if method == "PATCH" || method == "DELETE" {
                return jsonReply(["ok": true])
            }
        }

        if segments.count == 3, segments[0] == "api", segments[1] == "chat-projects" {
            let pid = segments[2]
            switch method {
            case "GET":
                return projectDetailReply(id: pid)
            case "DELETE":
                return jsonReply(["ok": true])
            case "PATCH":
                let req = JSONValue.parse(bodyData(request.body))
                let baseName = pid == IDs.studyProject ? "Study" : "NoteFable iOS"
                return jsonReply([
                    "project": [
                        "id": .string(pid),
                        "name": .string(req?["name"]?.stringValue ?? baseName),
                        "description": req?["description"] ?? .null,
                        "icon": req?["icon"] ?? .null,
                        "color": req?["color"] ?? .null,
                        "pinned": .bool(req?["pinned"]?.boolValue ?? false),
                        "position": .number(pid == IDs.studyProject ? 1 : 0),
                        "noteCount": .number(pid == IDs.studyProject ? 0 : 2),
                        "pageCount": .number(pid == IDs.studyProject ? 1 : 2),
                        "fileCount": .number(pid == IDs.studyProject ? 0 : 1),
                        "knowledgeCount": .number(pid == IDs.studyProject ? 1 : 4),
                        "hasInstructions": .bool(pid != IDs.studyProject),
                    ],
                ])
            default:
                break
            }
        }

        if segments.count == 4, segments[0] == "api", segments[1] == "pages", segments[3] == "share", method == "GET" {
            let pageId = segments[2]
            let shared = pageId == IDs.tripPage || pageId == IDs.glassPage
            return jsonReply([
                "share": [
                    "enabled": .bool(shared),
                    "active": .bool(shared),
                    "expired": false,
                    "token": "fx-share-token",
                    "url": .string("\(FixtureMode.siteURL)/s/fx-share-token"),
                    "includeSubpages": true,
                    "expiresAt": .null,
                    "excludeFromParent": false,
                    "hasParent": false,
                ],
            ])
        }

        if segments.count == 3, segments[0] == "api", segments[1] == "pages", method == "DELETE" {
            return jsonReply(["ids": [.string(segments[2])]])
        }

        if segments.count == 4, segments[0] == "api", segments[1] == "attachments", segments[3] == "image", method == "GET" {
            return imageReply()
        }

        return nil
    }

    // MARK: - 响应构造

    private func jsonReply(_ value: JSONValue, status: Int = 200, setCookie: Bool = true) -> FixtureTransport.Reply {
        var headers = ["Content-Type": "application/json; charset=utf-8"]
        if setCookie {
            headers["Set-Cookie"] = "notefable_device=fx-device; Path=/; HttpOnly; SameSite=Lax"
        }
        return FixtureTransport.Reply(status: status, headers: headers, body: Data(value.encodedString().utf8))
    }

    private func imageReply() -> FixtureTransport.Reply {
        FixtureTransport.Reply(
            status: 200,
            headers: ["Content-Type": "image/png"],
            body: image
        )
    }

    private func modelsReply() -> FixtureTransport.Reply {
        if let models, !models.isEmpty {
            return FixtureTransport.Reply(
                status: 200,
                headers: ["Content-Type": "application/json; charset=utf-8"],
                body: models
            )
        }
        let fallback: JSONValue = [
            "defaultModel": "gpt-6-luna",
            "models": [
                [
                    "id": "gpt-6-luna",
                    "label": "Luna",
                    "provider": "openai",
                    "supportsImageInput": true,
                    "supportsWebSearch": true,
                    "reasoningEfforts": ["none", "low", "medium", "high"],
                    "defaultReasoning": "medium",
                ],
                [
                    "id": "claude-sonnet-4-6",
                    "label": "Claude Sonnet",
                    "provider": "anthropic",
                    "supportsImageInput": true,
                    "supportsWebSearch": true,
                    "reasoningEfforts": ["none", "low", "medium", "high"],
                    "defaultReasoning": "medium",
                ],
            ],
        ]
        return jsonReply(fallback, setCookie: false)
    }

    private func sessionsPayload() -> JSONValue {
        [
            "sessions": [
                [
                    "id": .string(IDs.kyotoSession),
                    "title": "Kyoto weekend itinerary",
                    "icon": "🍁",
                    "pinned": true,
                    "position": 0,
                    "projectId": .null,
                    "noteId": .null,
                    "createdAt": .string(iso(-2 * 86400)),
                    "updatedAt": .string(iso(-600)),
                ],
                [
                    "id": .string(IDs.glassSession),
                    "title": "Liquid Glass vs. blur materials",
                    "icon": .null,
                    "pinned": false,
                    "position": 0,
                    "projectId": .string(IDs.appProject),
                    "noteId": .null,
                    "createdAt": .string(iso(-5 * 86400)),
                    "updatedAt": .string(iso(-3 * 3600)),
                ],
                [
                    "id": .string(IDs.ramenSession),
                    "title": "Weeknight miso ramen",
                    "icon": "🍜",
                    "pinned": false,
                    "position": 1,
                    "projectId": .null,
                    "noteId": .null,
                    "createdAt": .string(iso(-3 * 86400)),
                    "updatedAt": .string(iso(-86400)),
                ],
                [
                    "id": .string(IDs.meetingSession),
                    "title": "Summarize meeting notes",
                    "icon": "📝",
                    "pinned": false,
                    "position": 2,
                    "projectId": .null,
                    "noteId": .string(IDs.meetingPage),
                    "createdAt": .string(iso(-10 * 86400)),
                    "updatedAt": .string(iso(-8 * 86400)),
                ],
            ],
        ]
    }

    /// 排序的结果：被移动的聊天排到目标的前 / 后，别的聊天保持原来的先后（位置都放大一倍，中间留出空位）。
    /// 只改位置，不改置顶和所在的项目，够界面自动化测试看到行换了顺序。
    private func sessionsReorderReply(_ body: JSONValue?) -> FixtureTransport.Reply {
        let moved = body?["id"]?.stringValue
        let target = body?["targetId"]?.stringValue
        let after = body?["after"]?.boolValue ?? false
        var positions: [(id: String, position: Int)] = []
        for session in sessionsPayload()["sessions"]?.arrayValue ?? [] {
            guard let id = session["id"]?.stringValue, let position = session["position"]?.intValue else { continue }
            positions.append((id, position * 2))
        }
        guard let moved, let targetPosition = positions.first(where: { $0.id == target })?.position else {
            return jsonReply(["items": []])
        }
        let items: [JSONValue] = positions.map { entry in
            let position = entry.id == moved ? targetPosition + (after ? 1 : -1) : entry.position
            return ["id": .string(entry.id), "position": .number(Double(position))]
        }
        return jsonReply(["items": .array(items)])
    }

    // chat-project-sent 同时检查新建提案的项目位置。流与历史用同一份卡片。
    private static let projectNoteAnswer = "Review the note below to add it to NoteFable iOS."
    private static func projectNoteProposal(key: String) -> JSONValue {
        [
            key: "create_proposal", "id": "fx-project-proposal", "pageKind": "note", "status": "pending",
            "title": "Liquid Glass and blur", "icon": .null,
            "content": "Liquid Glass refracts the content behind it. Blur softens the background.",
            "projectId": .string(IDs.appProject), "projectName": "NoteFable iOS",
            "proposed": ["title": "Liquid Glass and blur", "icon": .null, "blocks": []],
        ]
    }

    private func messagesReply(sessionId: String) -> FixtureTransport.Reply {
        switch sessionId {
        case IDs.kyotoSession:
            return jsonReply(kyotoMessagesPayload())
        case IDs.liveSession:
            return jsonReply([
                "messages": [
                    [
                        "id": "fx-msg-live-1",
                        "role": "USER",
                        "content": .string(projectChatSent ? Prompts.projectNote : Prompts.streamed),
                        "createdAt": .string(iso(-120)),
                        "attachments": [],
                        "generatedImages": [],
                        "pages": [],
                    ],
                    [
                        "id": "fx-msg-live-2",
                        "role": "ASSISTANT",
                        "content": .string(projectChatSent ? Self.projectNoteAnswer : Self.answerLead + Self.answerBody),
                        "model": "gpt-6-luna",
                        "reasoningEffort": "medium",
                        "thinkingMs": 2100,
                        "createdAt": .string(iso(-60)),
                        "activity": [
                            [
                                "id": "fx-thought-live",
                                "kind": "thought",
                                "text": "**Comparing materials**\n\nGlass refracts the content behind it while blur only frosts.",
                            ],
                        ],
                        "attachments": [],
                        "generatedImages": [],
                        "proposals": projectChatSent ? [Self.projectNoteProposal(key: "kind")] : [],
                        "pages": [],
                    ],
                ],
            ])
        case IDs.longSession, IDs.scrolledSession:
            return jsonReply(longMessagesPayload(sessionId: sessionId))
        case IDs.findSession:
            return jsonReply(findMessagesPayload())
        case IDs.sourcesSession:
            return jsonReply(sourcesMessagesPayload())
        case IDs.imageSession:
            return jsonReply([
                "messages": [
                    [
                        "id": "fx-msg-image-1",
                        "role": "USER",
                        "content": "Draw a postcard of Fushimi Inari at dusk.",
                        "createdAt": .string(iso(-120)),
                        "attachments": [],
                        "generatedImages": [],
                        "proposals": [],
                        "pages": [],
                    ],
                    [
                        "id": "fx-msg-image-2",
                        "role": "ASSISTANT",
                        "versions": ["index": 2, "total": 2, "prevId": "fx-msg-image-2a", "nextId": .null],
                        "content": "",
                        "model": "gpt-6-luna",
                        "createdAt": .string(iso(-60)),
                        "attachments": [],
                        "generatedImages": [
                            [
                                "id": .string(IDs.postcardImage),
                                "modelLabel": "GPT Image 2.6 Flare",
                                "dataUrl": .string("/api/attachments/\(IDs.postcardImage)/image"),
                                "mimeType": "image/png",
                            ],
                        ],
                        "proposals": [],
                        "pages": [],
                    ],
                ],
            ])
        case IDs.glassSession, IDs.ramenSession, IDs.meetingSession:
            return jsonReply([
                "messages": [
                    [
                        "id": .string("fx-msg-\(sessionId)-1"),
                        "role": "USER",
                        "content": "Share a quick summary.",
                        "createdAt": .string(iso(-7200)),
                        "attachments": [],
                        "generatedImages": [],
                        "pages": [],
                    ],
                    [
                        "id": .string("fx-msg-\(sessionId)-2"),
                        "role": "ASSISTANT",
                        "content": "Here is a concise outline ready to review.",
                        "model": "gpt-6-luna",
                        "createdAt": .string(iso(-7100)),
                        "attachments": [],
                        "generatedImages": [],
                        "proposals": [],
                        "pages": [],
                    ],
                ],
            ])
        default:
            return jsonReply(["error": "Session not found."], status: 404)
        }
    }

    private func kyotoMessagesPayload() -> JSONValue {
        let day1Markdown = """
        ## Day 1 — Higashiyama

        - **Morning:** Kiyomizu-dera, then Ninenzaka and Sannenzaka.
        - **Afternoon:** Yasaka Shrine and Philosopher's Path before sunset.

        | Time | Stop | Walk |
        |---|---|---|
        | 09:00 | Kiyomizu-dera | — |
        | 12:30 | Yasaka Shrine | 15 min |
        | 15:00 | Nanzen-ji | 25 min |

        ```text
        Total walking: ~9 km
        ```

        Entry fees: $3 \\times 600 = 1{,}800$ yen.
        """
        let day2Markdown = """
        ## Day 2 — Arashiyama

        1. Arrive at the bamboo grove around **07:30** before tour buses.
        2. Visit Tenryu-ji garden and cross Togetsukyo Bridge for coffee along the Katsura River.
        """
        return [
            "messages": [
                [
                    "id": "fx-msg-kyoto-1",
                    "role": "USER",
                    "content": "Plan a relaxed two-day Kyoto weekend in early December. Mostly walking.",
                    "model": .null,
                    "reasoningEffort": .null,
                    "activity": .null,
                    "createdAt": .string(iso(-1800)),
                    "attachments": [
                        [
                            "id": .string(IDs.routeAttachment),
                            "filename": "route-sketch.png",
                            "mimeType": "image/png",
                            "size": 48213,
                            "dataUrl": .string("/api/attachments/\(IDs.routeAttachment)/image"),
                        ],
                        [
                            "id": "fx-att-kyoto-pdf",
                            "filename": "kyoto-transit-guide.pdf",
                            "mimeType": "application/pdf",
                            "size": 131072,
                        ],
                    ],
                    "pages": [
                        [
                            "id": .string(IDs.tripPage),
                            "kind": "note",
                            "title": "Kyoto trip plan",
                            "icon": "🗺️",
                        ],
                    ],
                    "generatedImages": [],
                    "proposals": [],
                ],
                [
                    "id": "fx-msg-kyoto-2",
                    "role": "ASSISTANT",
                    "content": .string(day1Markdown),
                    "model": "gpt-6-luna",
                    "reasoningEffort": "medium",
                    "thinkingMs": 5400,
                    "createdAt": .string(iso(-1740)),
                    "activity": [
                        [
                            "id": "fx-thought-1",
                            "kind": "thought",
                            "text": "**Grouping by district**\n\nKeep each half day inside one walkable area.",
                        ],
                        [
                            "id": "fx-web-1",
                            "kind": "web",
                            "action": [
                                "kind": "search",
                                "queries": ["Kyoto December temple hours"],
                                "sources": ["https://example.com/kyoto-temples"],
                            ],
                        ],
                    ],
                    "attachments": [],
                    "generatedImages": [],
                    "proposals": [],
                    "pages": [],
                    "versions": [
                        "index": 2,
                        "total": 2,
                        "prevId": "fx-msg-kyoto-2a",
                        "nextId": .null,
                    ],
                ],
                [
                    "id": "fx-msg-kyoto-3",
                    "role": "USER",
                    "content": "Draw a postcard of Fushimi Inari at dusk.",
                    "createdAt": .string(iso(-1200)),
                    "attachments": [],
                    "generatedImages": [],
                    "proposals": [],
                    "pages": [],
                ],
                [
                    "id": "fx-msg-kyoto-4",
                    "role": "ASSISTANT",
                    "content": "",
                    "model": "gpt-6-luna",
                    "createdAt": .string(iso(-1140)),
                    "attachments": [],
                    "generatedImages": [
                        [
                            "id": .string(IDs.postcardImage),
                            "modelLabel": "GPT Image 2.6 Flare",
                            "dataUrl": .string("/api/attachments/\(IDs.postcardImage)/image"),
                            "mimeType": "image/png",
                        ],
                    ],
                    "proposals": [],
                    "pages": [],
                ],
                [
                    "id": "fx-msg-kyoto-5",
                    "role": "USER",
                    "content": "What about Day 2 morning around Arashiyama?",
                    "createdAt": .string(iso(-700)),
                    "attachments": [],
                    "generatedImages": [],
                    "proposals": [],
                    "pages": [],
                ],
                [
                    "id": "fx-msg-kyoto-6",
                    "role": "ASSISTANT",
                    "content": .string(day2Markdown),
                    "model": "gpt-6-luna",
                    "reasoningEffort": "low",
                    "createdAt": .string(iso(-640)),
                    "attachments": [],
                    "generatedImages": [],
                    "proposals": [],
                    "pages": [],
                ],
            ],
        ]
    }

    /// 联网搜索出典截图样例：精确的 `formatWebCitations` 末尾格式，含 6 条独立 URL（4 个不同站点，其中包含 1 条 Google 重定向域名标题与 2 条同站点文章）。
    private func sourcesMessagesPayload() -> JSONValue {
        let answerMarkdown = """
        Swift 6 enables strict data-race safety by default, while iOS 26 introduces Liquid Glass surfaces that refract scrolling content underneath floating controls.

        For migration checklists and real-world engineering write-ups, the official Apple documentation, Swift guides, and community articles below cover the key patterns.

        Sources:
        - [Adopting Liquid Glass](<https://developer.apple.com/documentation/technologyoverviews/adopting-liquid-glass>)
        - [swift.org](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQFixtureSwiftOrgDemo>)
        - [Swift 6 Migration Guide](<https://www.swift.org/migration/documentation/migrationguide/>)
        - [Data-Race Safety in Swift 6](<https://developer.apple.com/documentation/swift/adoptingswift6>)
        - [Liquid Glass Design Notes — Qiita](<https://qiita.com/notefable/items/liquid-glass-notes>)
        - [Building Native iOS Navigation Sheets](<https://note.com/notefable/n/ios-navigation-sheets>)
        """
        return [
            "messages": [
                [
                    "id": "fx-msg-sources-1",
                    "role": "USER",
                    "content": "What is new in Swift 6 concurrency and Apple's Liquid Glass adoption?",
                    "createdAt": .string(iso(-120)),
                    "attachments": [],
                    "generatedImages": [],
                    "proposals": [],
                    "pages": [],
                ],
                [
                    "id": "fx-msg-sources-2",
                    "role": "ASSISTANT",
                    "content": .string(answerMarkdown),
                    "model": "gpt-6-luna",
                    "reasoningEffort": "medium",
                    "thinkingMs": 2400,
                    "createdAt": .string(iso(-60)),
                    "activity": [
                        [
                            "id": "fx-web-sources-1",
                            "kind": "web",
                            "action": [
                                "kind": "search",
                                "queries": ["Swift 6 concurrency migration", "Apple Adopting Liquid Glass"],
                                "sources": [
                                    "https://developer.apple.com/documentation/technologyoverviews/adopting-liquid-glass",
                                    "https://www.swift.org/migration/documentation/migrationguide/",
                                    "https://qiita.com/notefable/items/liquid-glass-notes",
                                ],
                            ],
                        ],
                    ],
                    "attachments": [],
                    "generatedImages": [],
                    "proposals": [],
                    "pages": [],
                ],
            ],
        ]
    }

    /// 两个回合，最后的回答有好几屏长：重新生成它时内容一下子变短、消息条数不变。
    private func longMessagesPayload(sessionId: String) -> JSONValue {
        let stops = (1...40)
            .map { "\($0). **Stop \($0):** walk to the next sight, then check the opening hours before you go in." }
            .joined(separator: "\n")
        let turns: [(role: String, content: String)] = [
            ("USER", "Share a quick summary."),
            ("ASSISTANT", "Here is a concise outline ready to review."),
            ("USER", "List forty walking stops for a long weekend."),
            ("ASSISTANT", "## Walking stops\n\n" + stops),
        ]
        let messages: [JSONValue] = turns.enumerated().map { index, turn in
            [
                "id": .string("\(sessionId)-msg-\(index + 1)"),
                "role": .string(turn.role),
                "content": .string(turn.content),
                "createdAt": .string(iso(Double(index - 8) * 60)),
                "attachments": [],
                "generatedImages": [],
                "proposals": [],
                "pages": [],
            ]
        }
        return ["messages": .array(messages)]
    }

    /// 一个回合：回答是 1040 行、每行 5 个 "step" 的代码块（再加提问和回答开头各一处），查找数到上限 5000，
    /// 计数是最长的四位数写法（"4999/5000"）。每行很短，窄窗口里代码块也不用横着滚。
    private func findMessagesPayload() -> JSONValue {
        let line = Array(repeating: Prompts.findStress, count: 5).joined(separator: " ")
        let log = Array(repeating: line, count: 1040).joined(separator: "\n")
        let turns: [(role: String, content: String)] = [
            ("USER", "Log every step of the morning walk."),
            ("ASSISTANT", "Here is the full step log.\n\n```text\n" + log + "\n```"),
        ]
        let messages: [JSONValue] = turns.enumerated().map { index, turn in
            [
                "id": .string("fx-msg-find-\(index + 1)"),
                "role": .string(turn.role),
                "content": .string(turn.content),
                "createdAt": .string(iso(Double(index - 4) * 60)),
                "attachments": [],
                "generatedImages": [],
                "proposals": [],
                "pages": [],
            ]
        }
        return ["messages": .array(messages)]
    }

    private func signedInUserPayload() -> JSONValue {
        [
            "name": "Fixture User",
            "googleName": "Fixture User",
            "email": "fixture@example.com",
            "image": .null,
            "displayName": .null,
            "icon": "🦊",
            "avatarUrl": .null,
            "locale": appLanguage.map(JSONValue.string) ?? .null,
        ]
    }

    private func accountPayload() -> JSONValue {
        [
            "configured": true,
            "google": true,
            "email": true,
            "apple": true,
            "googleClientId": "000000000000-fixture.apps.googleusercontent.com",
            "user": account == .signedIn ? signedInUserPayload() : .null,
        ]
    }

    private func projectsPayload() -> JSONValue {
        [
            "projects": [
                [
                    "id": .string(IDs.appProject),
                    "name": "NoteFable iOS",
                    "description": "Native iOS client & design system",
                    "icon": "code",
                    "color": "blue",
                    "pinned": false,
                    "position": 0,
                    "noteCount": 2,
                    "pageCount": 2,
                    "fileCount": 1,
                    "knowledgeCount": 4,
                    "hasInstructions": true,
                ],
                [
                    "id": .string(IDs.studyProject),
                    "name": "Study",
                    "description": "Reading & exam prep",
                    "icon": "graduation-cap",
                    "color": "purple",
                    "pinned": false,
                    "position": 1,
                    "noteCount": 0,
                    "pageCount": 1,
                    "fileCount": 0,
                    "knowledgeCount": 1,
                    "hasInstructions": false,
                ],
            ],
        ]
    }

    /// 项目排序结果（供聊天侧栏与工作区侧栏拖动排序 XCUITest 使用）：把被移动的项目排到目标的前 / 后。
    private func projectsReorderReply(_ body: JSONValue?) -> FixtureTransport.Reply {
        let moved = body?["id"]?.stringValue
        let target = body?["targetId"]?.stringValue
        let after = body?["after"]?.boolValue ?? false
        var positions: [(id: String, position: Int)] = []
        for project in projectsPayload()["projects"]?.arrayValue ?? [] {
            guard let id = project["id"]?.stringValue, let position = project["position"]?.intValue else { continue }
            positions.append((id, position * 2))
        }
        guard let moved, let targetPosition = positions.first(where: { $0.id == target })?.position else {
            return jsonReply(["items": []])
        }
        let items: [JSONValue] = positions.map { entry in
            let position = entry.id == moved ? targetPosition + (after ? 1 : -1) : entry.position
            return ["id": .string(entry.id), "position": .number(Double(position))]
        }
        return jsonReply(["items": .array(items)])
    }

    private func projectDetailReply(id: String) -> FixtureTransport.Reply {
        if id == IDs.studyProject {
            return jsonReply([
                "project": [
                    "id": .string(id),
                    "name": "Study",
                    "description": "Reading & exam prep",
                    "icon": "graduation-cap",
                    "color": "purple",
                    "pinned": false,
                    "position": 1,
                    "instructions": .null,
                    "files": [],
                    "pages": [
                        ["id": .string(IDs.roadmapPage), "title": "Q4 roadmap", "icon": .null, "kind": "slides", "updatedAt": .string(iso(-4 * 86400))],
                    ],
                    "notes": [],
                ],
            ])
        }
        return jsonReply([
            "project": [
                "id": .string(id),
                "name": "NoteFable iOS",
                "description": "Native iOS client & design system",
                "icon": "code",
                "color": "blue",
                "pinned": false,
                "position": 0,
                "instructions": "Answer as a senior iOS engineer.",
                "files": [
                    [
                        "id": "fx-file-arch",
                        "filename": "architecture-notes.pdf",
                        "mimeType": "application/pdf",
                        "size": 248320,
                        "hasText": true,
                        "isImage": false,
                        "createdAt": .string(iso(-86400)),
                    ],
                ],
                "pages": [
                    ["id": .string(IDs.tripPage), "title": "Kyoto trip plan", "icon": "🗺️", "kind": "note", "updatedAt": .string(iso(-300))],
                    ["id": .string(IDs.glassPage), "title": "Liquid Glass checklist", "icon": "🫧", "kind": "note", "updatedAt": .string(iso(-10800))],
                ],
                "notes": [
                    ["id": .string(IDs.glassPage), "title": "Liquid Glass checklist", "icon": "🫧", "kind": "note", "updatedAt": .string(iso(-10800)), "inProject": true],
                    ["id": .string(IDs.boardPage), "title": "Navigation sketch", "icon": .null, "kind": "whiteboard", "updatedAt": .string(iso(-6 * 86400)), "inProject": false],
                ],
            ],
        ])
    }

    private func pagesPayload() -> JSONValue {
        let kindsValue = kinds.flatMap { JSONValue.parse($0) } ?? [
            "note": ["editor": true, "markdownExport": true, "typography": true, "publicShare": true, "aiEdit": true],
            "whiteboard": ["editor": true, "markdownExport": false, "typography": false, "publicShare": true, "aiEdit": true],
            "slides": ["editor": true, "markdownExport": false, "typography": false, "publicShare": true, "aiEdit": true],
        ]
        return [
            "pages": [
                [
                    "id": .string(IDs.tripPage),
                    "kind": "note",
                    "position": 0,
                    "title": "Kyoto trip plan",
                    "icon": "🗺️",
                    "version": 12,
                    "groupId": .string(IDs.appProject),
                    "projectId": .string(IDs.appProject),
                    "parentId": .null,
                    "favoritedAt": .string(iso(-7 * 86400)),
                    "fullWidth": false,
                    "smallText": false,
                    "font": "default",
                    "locked": false,
                    "shareEnabled": true,
                    "shareExpiresAt": .null,
                    "aiUpdatedAt": .string(iso(-570)),
                    "createdAt": .string(iso(-14 * 86400)),
                    "updatedAt": .string(iso(-300)),
                ],
                [
                    "id": .string(IDs.packingPage),
                    "kind": "note",
                    "position": 1,
                    "title": "Packing list",
                    "icon": "🧳",
                    "version": 3,
                    "groupId": .string(IDs.appProject),
                    "projectId": .string(IDs.appProject),
                    "parentId": .string(IDs.tripPage),
                    "favoritedAt": .null,
                    "fullWidth": false,
                    "smallText": false,
                    "font": "default",
                    "locked": false,
                    "shareEnabled": false,
                    "shareExpiresAt": .null,
                    "aiUpdatedAt": .null,
                    "createdAt": .string(iso(-13 * 86400)),
                    "updatedAt": .string(iso(-2 * 86400)),
                ],
                [
                    "id": .string(IDs.glassPage),
                    "kind": "note",
                    "position": 2,
                    "title": "Liquid Glass checklist",
                    "icon": "🫧",
                    "version": 7,
                    "groupId": .string(IDs.appProject),
                    "projectId": .string(IDs.appProject),
                    "parentId": .null,
                    "favoritedAt": .null,
                    "fullWidth": false,
                    "smallText": false,
                    "font": "default",
                    "locked": true,
                    "shareEnabled": true,
                    "shareExpiresAt": .null,
                    "aiUpdatedAt": .null,
                    "createdAt": .string(iso(-15 * 86400)),
                    "updatedAt": .string(iso(-10800)),
                ],
                [
                    "id": .string(IDs.roadmapPage),
                    "kind": "slides",
                    "position": 3,
                    "title": "Q4 roadmap",
                    "icon": .null,
                    "version": 5,
                    "groupId": .string(IDs.studyProject),
                    "projectId": .string(IDs.studyProject),
                    "parentId": .null,
                    "createdAt": .string(iso(-24 * 86400)),
                    "updatedAt": .string(iso(-4 * 86400)),
                ],
                [
                    "id": .string(IDs.boardPage),
                    "kind": "whiteboard",
                    "position": 4,
                    "title": "Navigation sketch",
                    "icon": .null,
                    "version": 9,
                    "groupId": .null,
                    "projectId": .null,
                    "parentId": .null,
                    "createdAt": .string(iso(-23 * 86400)),
                    "updatedAt": .string(iso(-6 * 86400)),
                ],
            ],
            "groups": [
                ["id": .string(IDs.appProject), "name": "NoteFable iOS", "position": 0],
                ["id": .string(IDs.studyProject), "name": "Study", "position": 1],
            ],
            "kinds": kindsValue,
        ]
    }

    private func recentPagesPayload() -> JSONValue {
        [
            "pages": [
                // One page with a cover, so the screenshot shows covered and uncovered cards side by side (#204).
                ["id": .string(IDs.tripPage), "kind": "note", "title": "Kyoto trip plan", "icon": "🗺️", "cover": "gradient-mint", "updatedAt": .string(iso(-300))],
                ["id": .string(IDs.glassPage), "kind": "note", "title": "Liquid Glass checklist", "icon": "🫧", "updatedAt": .string(iso(-10800))],
                ["id": .string(IDs.roadmapPage), "kind": "slides", "title": "Q4 roadmap", "icon": .null, "updatedAt": .string(iso(-4 * 86400))],
                ["id": .string(IDs.boardPage), "kind": "whiteboard", "title": "Navigation sketch", "icon": .null, "updatedAt": .string(iso(-6 * 86400))],
            ],
        ]
    }

    private func trashPayload() -> JSONValue {
        [
            "pages": [
                [
                    "id": .string(IDs.draftPage),
                    "kind": "note",
                    "title": "Old draft",
                    "icon": .null,
                    "deletedAt": .string(iso(-3 * 86400)),
                    "purgeAt": .string(iso(27 * 86400)),
                ],
            ],
        ]
    }

    private func searchPayload(query: String, scope: String) -> JSONValue {
        let notes: [JSONValue] = scope == "chats" ? [] : [
            [
                "kind": "note",
                "id": .string(IDs.tripPage),
                "pageKind": "note",
                "title": "Kyoto trip plan",
                "icon": "🗺️",
                "projectId": .string(IDs.appProject),
                "snippet": "Day 1 in Kyoto: Kiyomizu-dera, then Ninenzaka and Sannenzaka",
                "blockId": "fx-block-day1",
                "updatedAt": .string(iso(-300)),
            ],
            [
                "kind": "note",
                "id": .string(IDs.boardPage),
                "pageKind": "whiteboard",
                "title": "Kyoto transit sketch",
                "icon": .null,
                "snippet": "Subway transfer from Kyoto Station to Karasuma Oike",
                "blockId": "fx-el-station",
                "updatedAt": .string(iso(-6 * 86400)),
            ],
        ]
        let chats: [JSONValue] = scope == "notes" ? [] : [
            [
                "kind": "chat",
                "id": .string(IDs.kyotoSession),
                "title": "Kyoto weekend itinerary",
                "icon": "🍁",
                "snippet": "Plan a relaxed two-day Kyoto weekend in early December",
                "messageId": "fx-msg-kyoto-1",
                "role": "USER",
                "attachmentName": .null,
                "projectId": .null,
                "titleMatch": true,
                "updatedAt": .string(iso(-600)),
            ],
            [
                "kind": "chat",
                "id": .string(IDs.glassSession),
                "title": "Liquid Glass vs. blur materials",
                "icon": .null,
                "snippet": "Compare refraction in Kyoto sample photos",
                "messageId": "fx-msg-fx-session-glass-1",
                "role": "USER",
                "attachmentName": .null,
                "projectId": .string(IDs.appProject),
                "titleMatch": false,
                "updatedAt": .string(iso(-3 * 3600)),
            ],
        ]
        return [
            "query": .string(query),
            "notes": .array(notes),
            "chats": .array(chats),
        ]
    }

    private func billingPayload() -> JSONValue {
        [
            "billing": true,
            "googlePlay": false,
            "appStoreProduct": "notefable.fixture.pro.monthly",
            "appStorePurchase": true,
            "productId": .null,
            "accountId": "fx-user-1",
            "provider": .null,
            "priceJpy": 500,
            "trialDays": 30,
            "plan": "free",
            "subscription": .null,
            "canManage": false,
            "manageUrl": .null,
            "usage": [
                "chat": [
                    "used": 12,
                    "limit": 40,
                    "period": "day",
                    "resetsAt": .string(iso(12 * 3600)),
                ],
                "image": [
                    "used": 4,
                    "limit": 20,
                    "period": "month",
                    "resetsAt": .string(iso(5 * 86400)),
                    "daily": [
                        "used": 1,
                        "limit": 5,
                        "resetsAt": .string(iso(12 * 3600)),
                    ],
                ],
            ],
            "storage": [
                "used": 73_400_320,
                "limit": 524_288_000,
            ],
        ]
    }

    private mutating func chatStreamReply(for request: HTTPRequest) -> FixtureTransport.Reply {
        let sessionId = extractMultipartField("sessionId", from: request.body) ?? IDs.liveSession
        let message = extractMultipartField("message", from: request.body)
        if message == Prompts.rejected {
            return jsonReply(["error": "Failed to send message.", "turnStored": false], status: 500)
        }
        let projectNote = message == Prompts.projectNote && extractMultipartField("projectId", from: request.body) == IDs.appProject
        if sessionId == IDs.liveSession { projectChatSent = projectNote }
        // 长聊天的回答（chat-regenerate）保持生成中：结束的话对账会换回原来的长回答。
        let hold = (streamHoldsOpen && message != Prompts.streamed && !projectNote) || sessionId == IDs.longSession
        var chunks: [Data] = [
            Data("data: {\"activity\":{\"type\":\"thought\",\"id\":\"fx-thought-live\",\"delta\":\"**Comparing materials**\\n\\nGlass refracts the content behind it while blur only frosts.\"}}\n\n".utf8),
            Data("data: \(JSONValue.string(Self.answerLead).encodedString())\n\n".utf8),
            Data("data: \(JSONValue.string(Self.answerBody).encodedString())\n\n".utf8),
        ]
        if projectNote {
            let event: JSONValue = ["activity": Self.projectNoteProposal(key: "type")]
            chunks = [
                Data("data: \(event.encodedString())\n\n".utf8),
                Data("data: \(JSONValue.string(Self.projectNoteAnswer).encodedString())\n\n".utf8),
            ]
        }
        if !hold {
            chunks.append(Data("data: [DONE]\n\n".utf8))
        }
        return FixtureTransport.Reply(
            status: 200,
            headers: [
                "Content-Type": "text/event-stream; charset=utf-8",
                "X-Session-Id": sessionId,
                "Set-Cookie": "notefable_device=fx-device; Path=/; HttpOnly; SameSite=Lax",
            ],
            chunks: chunks,
            chunkGap: .milliseconds(80),
            holdOpen: hold
        )
    }

    // MARK: - 小工具

    private func iso(_ offsetSeconds: TimeInterval) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: now.addingTimeInterval(offsetSeconds))
    }

    private func bodyData(_ body: HTTPBody?) -> Data {
        switch body {
        case .data(let data): return data
        case .file, nil: return Data()
        }
    }

    private func extractMultipartField(_ name: String, from body: HTTPBody?) -> String? {
        let data = bodyData(body)
        guard !data.isEmpty, let text = String(data: data, encoding: .utf8) else { return nil }
        let marker = "name=\"\(name)\"\r\n\r\n"
        guard let start = text.range(of: marker) else { return nil }
        let rest = text[start.upperBound...]
        guard let end = rest.range(of: "\r\n") else { return nil }
        let value = String(rest[..<end.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}
#endif
