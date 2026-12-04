package com.kakumine.notefable.data

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URLEncoder

/**
 * 聊天项目（侧栏的 Projects、Project Hub 与项目知识库）。和网页 `/app` 用同一组接口：
 * `GET / POST /api/chat-projects`、`GET / PATCH / DELETE /api/chat-projects/:id`、
 * `POST /api/chat-projects/:id/files`、`DELETE /api/chat-projects/:id/files/:fileId`；
 * 参考笔记的候选来自 `GET /api/pages`。
 */
interface ProjectsBackend {
    suspend fun projects(): List<ChatProjectSummary>
    suspend fun createProject(name: String): ChatProjectSummary
    suspend fun createProject(
        name: String,
        description: String?,
        icon: String?,
        color: String?,
    ): ChatProjectSummary = createProject(name)

    suspend fun renameProject(id: String, name: String): ChatProjectSummary
    suspend fun updateProject(
        id: String,
        name: String? = null,
        description: String? = null,
        clearDescription: Boolean = false,
        icon: String? = null,
        color: String? = null,
        pinned: Boolean? = null,
    ): ChatProjectSummary = if (name != null) renameProject(id, name) else ChatProjectSummary(id, name.orEmpty())

    suspend fun deleteProject(id: String)
    suspend fun projectDetail(id: String): ChatProjectDetail

    /** 只发改了的字段（网页 ChatProjectSettings.save）；noteIds 是整体替换。 */
    suspend fun updateProjectSettings(id: String, instructions: String?, noteIds: List<String>?): ChatProjectSummary

    /** 参考笔记的候选：用户的全部笔记（与笔记列表同一个接口）。 */
    suspend fun notesForPicker(): List<NotePageSummary>

    suspend fun uploadProjectFile(
        projectId: String,
        filename: String,
        mimeType: String,
        bytes: ByteArray,
    ): ChatProjectFileUploadResponse = throw UnsupportedOperationException("uploadProjectFile not implemented")

    suspend fun deleteProjectFile(projectId: String, fileId: String): ChatProjectSummary? = null

    /** 拖动排序项目（POST /api/chat-projects/reorder）。跨置顶/非置顶时服务端顺便更新 pinned。 */
    suspend fun reorderProjects(id: String, targetId: String, after: Boolean): List<ProjectOrderUpdate> = emptyList()
}

class ProjectsApi internal constructor(private val http: NoteFableHttp) : ProjectsBackend {
    override suspend fun projects(): List<ChatProjectSummary> = http.getJson<ChatProjectsResponse>("/api/chat-projects").projects

    override suspend fun createProject(name: String): ChatProjectSummary = createProject(name, null, null, null)

    override suspend fun createProject(
        name: String,
        description: String?,
        icon: String?,
        color: String?,
    ): ChatProjectSummary {
        val body = buildJsonObject {
            put("name", name)
            if (!description.isNullOrBlank()) put("description", description.trim())
            if (!icon.isNullOrBlank()) put("icon", icon)
            if (!color.isNullOrBlank()) put("color", color)
        }.toString()
        return http.send<ChatProjectResponse>(Request.Builder().url(http.absoluteUrl("/api/chat-projects")).post(body.toRequestBody(NoteFableHttp.JSON))).project
    }

    override suspend fun renameProject(id: String, name: String): ChatProjectSummary =
        updateProject(id, name = name)

    override suspend fun updateProject(
        id: String,
        name: String?,
        description: String?,
        clearDescription: Boolean,
        icon: String?,
        color: String?,
        pinned: Boolean?,
    ): ChatProjectSummary {
        val body = buildJsonObject {
            name?.let { put("name", it) }
            if (clearDescription) put("description", JsonNull)
            else description?.let { put("description", it) }
            icon?.let { put("icon", it) }
            color?.let { put("color", it) }
            pinned?.let { put("pinned", it) }
        }.toString()
        return http.send<ChatProjectResponse>(Request.Builder().url(url(id)).patch(body.toRequestBody(NoteFableHttp.JSON))).project
    }

    override suspend fun deleteProject(id: String) {
        http.send<JsonObjectResponse>(Request.Builder().url(url(id)).delete())
    }

    override suspend fun projectDetail(id: String): ChatProjectDetail =
        http.send<ChatProjectDetailResponse>(Request.Builder().url(url(id)).get()).project

    override suspend fun updateProjectSettings(id: String, instructions: String?, noteIds: List<String>?): ChatProjectSummary {
        val body = buildJsonObject {
            instructions?.let { put("instructions", it) }
            noteIds?.let { ids -> put("noteIds", JsonArray(ids.map(::JsonPrimitive))) }
        }.toString()
        return http.send<ChatProjectResponse>(Request.Builder().url(url(id)).patch(body.toRequestBody(NoteFableHttp.JSON))).project
    }

    override suspend fun notesForPicker(): List<NotePageSummary> = http.getJson<NotesList>("/api/pages").pages

    override suspend fun uploadProjectFile(
        projectId: String,
        filename: String,
        mimeType: String,
        bytes: ByteArray,
    ): ChatProjectFileUploadResponse {
        val mediaType = mimeType.ifBlank { "application/octet-stream" }.toMediaTypeOrNull()
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("file", filename.ifBlank { "file" }, bytes.toRequestBody(mediaType))
            .build()
        return http.send(
            Request.Builder().url(url(projectId) + "/files").post(body),
            http.uploadClient,
        )
    }

    override suspend fun deleteProjectFile(projectId: String, fileId: String): ChatProjectSummary? {
        val encodedFile = URLEncoder.encode(fileId, "UTF-8")
        return http.send<ChatProjectDeleteFileResponse>(
            Request.Builder().url("${url(projectId)}/files/$encodedFile").delete(),
        ).project
    }

    override suspend fun reorderProjects(id: String, targetId: String, after: Boolean): List<ProjectOrderUpdate> {
        val body = buildJsonObject {
            put("id", id)
            put("targetId", targetId)
            put("after", after)
        }.toString()
        return http.send<ProjectReorderResponse>(
            Request.Builder().url(http.absoluteUrl("/api/chat-projects/reorder")).post(body.toRequestBody(NoteFableHttp.JSON)),
        ).items
    }

    private fun url(id: String) = http.absoluteUrl("/api/chat-projects/" + URLEncoder.encode(id, "UTF-8"))
}
