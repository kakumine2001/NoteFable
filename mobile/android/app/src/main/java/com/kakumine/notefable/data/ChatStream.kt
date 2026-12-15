package com.kakumine.notefable.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

/** `/api/chat` 的 SSE 事件。协议见 `src/lib/chat-stream.ts`。 */
sealed interface ChatStreamEvent {
    /** 响应头已到。新聊天的会话 ID 在 `X-Session-Id` 里。 */
    data class Started(val sessionId: String?) : ChatStreamEvent

    /** 本文增量。 */
    data class Delta(val text: String) : ChatStreamEvent

    /** 推理摘要、联网搜索、笔记工具的过程事件（原样保留，原生进度条以后再解析）。 */
    data class Activity(val payload: JsonObject) : ChatStreamEvent

    data object ImageGenerating : ChatStreamEvent

    /** 回答已保存（流关闭前最后一条 `{"done":{…}}`）。旧服务端、失败或停止时没有。 */
    data class Done(val info: ChatStreamDone) : ChatStreamEvent
}

/** 会话第一条消息的 parentId（网页 `ROOT_PARENT`）。 */
const val ROOT_PARENT_ID = "root"

/**
 * `/api/chat` 保存回答后发来的完成事件（网页 `src/lib/chat-turn-done.ts` 的 ChatStreamDone）。
 * 普通发送（没有附件、没有别的版本、没有提案、存在显示中的分支上）据此把本机 ID 换成服务端 ID、更新列表里这一行，
 * 不再重读消息和会话列表。缺少的标志按"需要重读"处理。
 */
@Serializable
data class ChatStreamDone(
    val sessionId: String = "",
    val userMessageId: String = "",
    val assistantMessageId: String = "",
    /** 提问的父节点（前一条回答，会话开头是 "root"）。和本机提问前面那条比，对不上（前一回合还是本机 ID、别的设备加了消息）就重读。 */
    val parentId: String? = null,
    val active: Boolean = true,
    val versions: Boolean = true,
    val attachments: Boolean = true,
    val proposals: Int = 1,
    val thinkingMs: Long? = null,
    /** 服务端保存的模型（发来的模型不能用、换成默认时，显示也跟着换）。 */
    val model: String? = null,
    val reasoningEffort: String? = null,
    val updatedAt: String? = null,
    val title: String? = null,
    val icon: String? = null,
    /** 自动生图随完成事件交付，历史同步失败时也能加载或重试这张已保存的图片。 */
    val generatedImage: GeneratedImageDto? = null,
) {
    val isComplete: Boolean get() = sessionId.isNotEmpty() && userMessageId.isNotEmpty() && assistantMessageId.isNotEmpty()

    /** 不用服务端才有的东西（附件 ID 与图片地址、「‹ 2/3 ›」、已保存的提案卡片）就能对上本机显示。 */
    val reconcilesLocally: Boolean get() = active && !versions && !attachments && generatedImage == null && proposals == 0
}

object ChatStreamParser {
    /**
     * 解析一行 SSE。`data: "文本"` 是正文增量，`data: {"activity":{...}}` 是过程事件，`data: {"done":{...}}` 是回答已保存，
     * `[DONE]`、注释行、空行和读不懂的内容都返回 null（与网页端一致，宁可忽略也不中断回答）。
     */
    fun parseLine(line: String): ChatStreamEvent? {
        val trimmed = line.trim()
        if (!trimmed.startsWith("data:")) return null
        val payload = trimmed.removePrefix("data:").trim()
        if (payload.isEmpty() || payload == "[DONE]") return null

        val element: JsonElement = runCatching { NoteFableJson.parseToJsonElement(payload) }.getOrNull()
            ?: return null
        return when {
            element is JsonPrimitive && element.isString -> ChatStreamEvent.Delta(element.content)
            element is JsonObject && element["generatingImage"] == JsonPrimitive(true) -> ChatStreamEvent.ImageGenerating
            element is JsonObject -> element["activity"]?.let {
                runCatching { ChatStreamEvent.Activity(it.jsonObject) }.getOrNull()
            } ?: element["done"]?.let {
                runCatching { NoteFableJson.decodeFromJsonElement(ChatStreamDone.serializer(), it) }.getOrNull()
                    ?.takeIf { done -> done.isComplete }
                    ?.let(ChatStreamEvent::Done)
            }
            else -> null
        }
    }
}
