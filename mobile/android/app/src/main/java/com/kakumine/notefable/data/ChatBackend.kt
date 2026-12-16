package com.kakumine.notefable.data

import kotlinx.coroutines.flow.Flow

/** ViewModel 依赖的服务端能力。拆成接口是为了单元测试时换成假实现。 */
interface ChatBackend {
    suspend fun sessions(): List<SessionSummary>
    suspend fun messages(sessionId: String): List<MessageDto>
    suspend fun models(): ModelsResponse
    suspend fun liveVoice(): LiveVoiceConfig? = null
    suspend fun transcribe(audio: ByteArray, mimeType: String, filename: String): String {
        throw UnsupportedOperationException()
    }
    fun streamChat(request: ChatRequest): Flow<ChatStreamEvent>

    /** 生成图片（网页的「生成图片」模式）。完成后一次性返回，没有流。 */
    suspend fun generateImage(request: ChatRequest): ImageResult

    /** 为要发送的附件申请上传凭证。 */
    suspend fun prepareUploads(files: List<LocalFile>): UploadPlan

    /** 把一个文件传到凭证指定的位置；[onProgress] 收到 0..100 的百分比。 */
    suspend fun uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: (Int) -> Unit)

    /** 发送没成功时，删掉已经传上去的文件。失败不抛出。 */
    suspend fun discardUploads(tickets: List<String>)

    /** 相对路径（如附件图片 `/api/attachments/..`）补成完整地址。 */
    fun absoluteUrl(path: String): String

    /**
     * 告诉服务端停止这个聊天正在生成的回答：`POST /api/sessions/:id/stop`。服务端把已生成的部分存好再结束流，
     * 所以这边不取消请求，等流自己结束（断开连接不一定能传到服务端）。
     */
    suspend fun stopSession(sessionId: String) {
        throw UnsupportedOperationException()
    }

    /** 显示另一个版本（编辑前的提问、之前的回答），它后面的对话一起换：`POST /api/sessions/:id/versions`。之后重读消息。 */
    suspend fun showVersion(sessionId: String, messageId: String) {
        throw UnsupportedOperationException()
    }

    /** 把到这条消息为止的对话复制成一个新聊天：`POST /api/sessions/:id/branch`。[title] 是新聊天的名字。 */
    suspend fun branchSession(sessionId: String, messageId: String, title: String): SessionSummary {
        throw UnsupportedOperationException()
    }
}
