package com.kakumine.notefable.data

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import java.io.ByteArrayInputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayOutputStream
import java.net.URLEncoder
import kotlin.math.max
import kotlin.math.roundToInt

/** 页面图标上传的单文件上限（4 MiB，对应网页 MAX_COVER_BYTES）。 */
const val MAX_NOTE_ICON_BYTES = 4 * 1024 * 1024
private const val NOTE_ICON_MAX_SIDE = 280
private val ACCEPTED_ICON_MIMES = setOf("image/jpeg", "image/png", "image/webp", "image/gif")

data class PreparedIconImage(val bytes: ByteArray, val fileName: String, val mimeType: String)

/**
 * 缩图逻辑（网页 emoji-picker.tsx 的 shrinkIconImage）：
 * - GIF 保留原图（不破坏动图）；
 * - 其余格式按长边 ≤ 280px 缩成 PNG；若原图已是服务端支持的格式且更小，则保留原图。
 */
fun shrinkNoteIconImage(bytes: ByteArray, mimeType: String, fileName: String = "icon"): PreparedIconImage {
    val normalizedMime = mimeType.lowercase()
    if (normalizedMime == "image/gif") {
        val name = if (fileName.endsWith(".gif", ignoreCase = true)) fileName else "icon.gif"
        return PreparedIconImage(bytes, name, "image/gif")
    }
    return try {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val rawLongest = max(bounds.outWidth, bounds.outHeight)
        var sample = 1
        while (rawLongest / (sample * 2) >= NOTE_ICON_MAX_SIDE) sample *= 2
        val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
        val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts) ?: return PreparedIconImage(bytes, fileName, normalizedMime)
        val oriented = applyExifOrientation(decoded, bytes)
        val longest = max(oriented.width, oriented.height)
        val bitmap = if (longest > NOTE_ICON_MAX_SIDE) {
            val scale = NOTE_ICON_MAX_SIDE.toFloat() / longest.toFloat()
            val w = max(1, (oriented.width * scale).roundToInt())
            val h = max(1, (oriented.height * scale).roundToInt())
            Bitmap.createScaledBitmap(oriented, w, h, true).also { if (it !== oriented) oriented.recycle() }
        } else {
            oriented
        }
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        bitmap.recycle()
        val pngBytes = out.toByteArray()
        if (normalizedMime !in ACCEPTED_ICON_MIMES || pngBytes.size < bytes.size) {
            val base = fileName.substringBeforeLast('.').ifBlank { "icon" }
            PreparedIconImage(pngBytes, "$base.png", "image/png")
        } else {
            PreparedIconImage(bytes, fileName, normalizedMime)
        }
    } catch (_: Throwable) {
        PreparedIconImage(bytes, fileName, normalizedMime)
    }
}

private fun applyExifOrientation(bitmap: Bitmap, bytes: ByteArray): Bitmap {
    val orientation = try {
        ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    } catch (_: Throwable) {
        ExifInterface.ORIENTATION_NORMAL
    }
    val matrix = Matrix()
    when (orientation) {
        ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
        ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
        ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
        ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
        ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
        ExifInterface.ORIENTATION_TRANSPOSE -> { matrix.postRotate(90f); matrix.postScale(-1f, 1f) }
        ExifInterface.ORIENTATION_TRANSVERSE -> { matrix.postRotate(270f); matrix.postScale(-1f, 1f) }
        else -> return bitmap
    }
    val rotated = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    if (rotated !== bitmap) bitmap.recycle()
    return rotated
}

/**
 * 侧栏里改一篇没打开的笔记的图标（网页 use-note-pages.ts 的 changeIcon：`PUT /api/pages/:id/icon {icon}`，null 是去掉）。
 * 服务端会把笔记的版本号加一；打开着的笔记要走编辑器自己的保存，不走这里。
 */
fun interface NoteIconBackend {
    suspend fun setNoteIcon(id: String, icon: String?): NotePageSummary

    /**
     * 同 [setNoteIcon]，另外带回服务端返回的整篇页面 JSON（含正文），交给常驻 WebView 的缓存（`pageUpdated`），
     * 否则下次从缓存打开这一篇时还是改图标之前的版本，一编辑就 409。拿不到时 json 是 null。
     */
    suspend fun setNoteIconWithPage(id: String, icon: String?): NoteIconWrite = NoteIconWrite(setNoteIcon(id, icon), null)

    /** 上传自定义页面图标图片（`POST /api/pages/covers`），返回 `upload:page-covers/...` 键。 */
    suspend fun uploadNoteIcon(bytes: ByteArray, fileName: String, mimeType: String): String =
        throw UnsupportedOperationException("uploadNoteIcon not implemented")
}

data class NoteIconWrite(val page: NotePageSummary, val json: String?)

class NoteIconApi internal constructor(private val http: NoteFableHttp) : NoteIconBackend {
    override suspend fun setNoteIcon(id: String, icon: String?): NotePageSummary = setNoteIconWithPage(id, icon).page

    // 白板、幻灯片的应答带整份画布数据（最多约 2 MB）：解析和重新序列化都不放在主线程上做。
    override suspend fun setNoteIconWithPage(id: String, icon: String?): NoteIconWrite = withContext(Dispatchers.Default) {
        val body = buildJsonObject { put("icon", icon?.let(::JsonPrimitive) ?: JsonNull) }.toString()
        val url = http.absoluteUrl("/api/pages/${URLEncoder.encode(id, "UTF-8")}/icon")
        val response = http.send<JsonObject>(Request.Builder().url(url).put(body.toRequestBody(NoteFableHttp.JSON)))
        val page = response["page"] as? JsonObject ?: throw IllegalStateException("missing page")
        NoteIconWrite(NoteFableJson.decodeFromJsonElement(NotePageSummary.serializer(), page), page.toString())
    }

    override suspend fun uploadNoteIcon(bytes: ByteArray, fileName: String, mimeType: String): String = withContext(Dispatchers.Default) {
        val mediaType = (mimeType.ifBlank { "image/png" }).toMediaType()
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("file", fileName.ifBlank { "icon.png" }, bytes.toRequestBody(mediaType))
            .build()
        val url = http.absoluteUrl("/api/pages/covers")
        val response = http.send<JsonObject>(Request.Builder().url(url).post(body))
        response["cover"]?.jsonPrimitive?.content ?: throw IllegalStateException("missing cover")
    }
}
