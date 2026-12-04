import Foundation

/// 聊天项目（侧栏的 Projects、Project Hub 与项目知识库）。和网页 `/app` 用同一组接口：
/// `GET / POST /api/chat-projects`、`GET / PATCH / DELETE /api/chat-projects/:id`、
/// `POST /api/chat-projects/:id/files`、`DELETE /api/chat-projects/:id/files/:fileId`；
/// 参考笔记的候选来自 `GET /api/pages`。
protocol ProjectsBackend {
    func projects() async throws -> [ChatProjectSummary]
    func createProject(name: String) async throws -> ChatProjectSummary
    func createProject(name: String, description: String?, icon: String?, color: String?) async throws -> ChatProjectSummary
    func renameProject(id: String, name: String) async throws -> ChatProjectSummary
    func updateProject(
        id: String,
        name: String?,
        description: String?,
        clearDescription: Bool,
        icon: String?,
        color: String?,
        pinned: Bool?
    ) async throws -> ChatProjectSummary
    func deleteProject(id: String) async throws
    func projectDetail(id: String) async throws -> ChatProjectDetail

    /// 只发改了的字段（网页 ChatProjectSettings.save）；noteIds 是整体替换。
    func updateProjectSettings(id: String, instructions: String?, noteIds: [String]?) async throws -> ChatProjectSummary

    /// 参考笔记的候选：用户的全部笔记（与笔记列表同一个接口）。
    func notesForPicker() async throws -> [NotePageSummary]

    func uploadProjectFile(
        projectId: String,
        filename: String,
        mimeType: String,
        data: Data
    ) async throws -> ChatProjectFileUploadResponse

    func deleteProjectFile(projectId: String, fileId: String) async throws -> ChatProjectSummary?

    /// 拖动排序项目（`POST /api/chat-projects/reorder`）：返回最新顺序（跨置顶分组拖动时也带回 pinned）。
    func reorderProjects(id: String, targetId: String, after: Bool) async throws -> [ProjectOrderUpdate]
}

extension ProjectsBackend {
    func createProject(name: String, description: String?, icon: String?, color: String?) async throws -> ChatProjectSummary {
        try await createProject(name: name)
    }

    func updateProject(
        id: String,
        name: String?,
        description: String?,
        clearDescription: Bool,
        icon: String?,
        color: String?,
        pinned: Bool?
    ) async throws -> ChatProjectSummary {
        if let name { return try await renameProject(id: id, name: name) }
        return ChatProjectSummary(id: id, name: "")
    }

    func uploadProjectFile(
        projectId: String,
        filename: String,
        mimeType: String,
        data: Data
    ) async throws -> ChatProjectFileUploadResponse {
        throw UnsupportedOperationError()
    }

    func deleteProjectFile(projectId: String, fileId: String) async throws -> ChatProjectSummary? {
        nil
    }

    func reorderProjects(id: String, targetId: String, after: Bool) async throws -> [ProjectOrderUpdate] {
        []
    }
}

final class ProjectsApi: ProjectsBackend, @unchecked Sendable {
    private let http: NoteFableHttp

    init(http: NoteFableHttp) {
        self.http = http
    }

    func projects() async throws -> [ChatProjectSummary] {
        try await http.getJson("/api/chat-projects", as: ChatProjectsResponse.self).projects
    }

    func createProject(name: String) async throws -> ChatProjectSummary {
        try await createProject(name: name, description: nil, icon: nil, color: nil)
    }

    func createProject(name: String, description: String?, icon: String?, color: String?) async throws -> ChatProjectSummary {
        var fields: [String: JSONValue] = ["name": .string(name)]
        if let description, !ApiText.isBlank(description) { fields["description"] = .string(ApiText.trim(description)) }
        if let icon, !icon.isEmpty { fields["icon"] = .string(icon) }
        if let color, !color.isEmpty { fields["color"] = .string(color) }
        return try await http.send(
            try http.request("POST", "/api/chat-projects", json: .object(fields)), as: ChatProjectResponse.self
        ).project
    }

    func renameProject(id: String, name: String) async throws -> ChatProjectSummary {
        try await updateProject(id: id, name: name, description: nil, clearDescription: false, icon: nil, color: nil, pinned: nil)
    }

    func updateProject(
        id: String,
        name: String?,
        description: String?,
        clearDescription: Bool,
        icon: String?,
        color: String?,
        pinned: Bool?
    ) async throws -> ChatProjectSummary {
        var fields: [String: JSONValue] = [:]
        if let name { fields["name"] = .string(name) }
        if clearDescription {
            fields["description"] = .null
        } else if let description {
            fields["description"] = .string(description)
        }
        if let icon { fields["icon"] = .string(icon) }
        if let color { fields["color"] = .string(color) }
        if let pinned { fields["pinned"] = .bool(pinned) }
        return try await http.send(
            try http.request("PATCH", url(id), json: .object(fields)), as: ChatProjectResponse.self
        ).project
    }

    func deleteProject(id: String) async throws {
        let _: JsonObjectResponse = try await http.send(try http.request("DELETE", url(id)))
    }

    func projectDetail(id: String) async throws -> ChatProjectDetail {
        try await http.send(try http.request("GET", url(id)), as: ChatProjectDetailResponse.self).project
    }

    func updateProjectSettings(id: String, instructions: String?, noteIds: [String]?) async throws -> ChatProjectSummary {
        var fields: [String: JSONValue] = [:]
        if let instructions { fields["instructions"] = .string(instructions) }
        if let noteIds { fields["noteIds"] = ApiJson.strings(noteIds) }
        return try await http.send(
            try http.request("PATCH", url(id), json: .object(fields)), as: ChatProjectResponse.self
        ).project
    }

    func notesForPicker() async throws -> [NotePageSummary] {
        try await http.getJson("/api/pages", as: NotesList.self).pages
    }

    func uploadProjectFile(
        projectId: String,
        filename: String,
        mimeType: String,
        data: Data
    ) async throws -> ChatProjectFileUploadResponse {
        var body = MultipartBody()
        body.addFormDataPart(
            "file",
            filename: filename.isEmpty ? "file" : filename,
            contentType: mimeType.isEmpty ? "application/octet-stream" : mimeType,
            data: data
        )
        var req = try http.request("POST", url(projectId) + "/files", timeout: .upload)
        req.body = .data(body.encoded())
        req.setHeader("Content-Type", body.contentType)
        return try await http.send(req, as: ChatProjectFileUploadResponse.self)
    }

    func deleteProjectFile(projectId: String, fileId: String) async throws -> ChatProjectSummary? {
        let path = url(projectId) + "/files/" + ApiUrl.encode(fileId)
        return try await http.send(try http.request("DELETE", path), as: ChatProjectDeleteFileResponse.self).project
    }

    func reorderProjects(id: String, targetId: String, after: Bool) async throws -> [ProjectOrderUpdate] {
        let body: JSONValue = [
            "id": .string(id),
            "targetId": .string(targetId),
            "after": .bool(after),
        ]
        return try await http.send(
            try http.request("POST", "/api/chat-projects/reorder", json: body),
            as: ProjectReorderResponse.self
        ).items
    }

    private func url(_ id: String) -> String {
        "/api/chat-projects/" + ApiUrl.encode(id)
    }
}
