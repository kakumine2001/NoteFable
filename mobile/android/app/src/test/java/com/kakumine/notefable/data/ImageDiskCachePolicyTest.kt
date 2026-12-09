package com.kakumine.notefable.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 哪些图片地址可以进磁盘缓存、放多久（ImageDiskCachePolicy，和 iOS 的 ImageDiskCachePolicyTests 同一批地址）。 */
class ImageDiskCachePolicyTest {
    private val base = "https://app.notefable.test"

    private fun maxAge(url: String) = ImageDiskCachePolicy.maxAgeMillis(url, base)

    @Test
    fun `keeps only images whose address pins the content`() {
        val month = ImageDiskCachePolicy.IMMUTABLE_MAX_AGE_MS
        val week = ImageDiskCachePolicy.CHAT_IMAGE_MAX_AGE_MS
        assertEquals(30L * 24 * 60 * 60 * 1000, month)
        assertEquals(7L * 24 * 60 * 60 * 1000, week)
        assertEquals(month, maxAge("$base/api/pages/covers?key=page-covers%2Fu1%2Fa.png"))
        assertEquals(month, maxAge("$base/api/pages/files?key=note-files%2Fu1%2F0f8fad5b-d9cb-469f-a165-70867728950e.png&name=a.png"))
        assertEquals(month, maxAge("$base/api/account/avatar?v=abc123"))
        assertEquals(week, maxAge("$base/api/attachments/att_1-x/image"))
        assertEquals(week, maxAge("$base/api/proposals/prop1/image?change=3&side=before"))
        assertEquals(week, maxAge("$base/api/proposals/prop1/image?change=0&side=after"))
        // 协议和主机不分大小写、默认端口写不写都一样。
        assertEquals(week, maxAge("HTTPS://APP.NOTEFABLE.TEST:443/api/attachments/a/image"))
    }

    @Test
    fun `does not keep addresses that can change or are not app images`() {
        val rejected = listOf(
            // 没带版本的头像：换了照片地址也不变。
            "$base/api/account/avatar",
            "$base/api/account/avatar?v=",
            "$base/api/account/avatar?v=1&v=2",
            "$base/api/pages/covers",
            "$base/api/pages/covers?key=",
            "$base/api/pages/covers?key=a&key=b",
            "$base/api/pages/files",
            "$base/api/attachments/a/image?x=1",
            "$base/api/attachments/a/image?",
            "$base/api/attachments/a/b/image",
            "$base/api/attachments//image",
            "$base/api/attachments/a/image/",
            "$base/api/attachments/${"a".repeat(65)}/image",
            "$base/api/proposals/p/image",
            "$base/api/proposals/p/image?change=1&side=middle",
            "$base/api/proposals/p/image?change=x&side=after",
            "$base/api/proposals/p/image?change=12345&side=after",
            "$base/api/proposals/p/image?side=after",
            "$base/api/proposals/p/image?change=1&change=2&side=after",
            "$base/api/proposals/p/content?change=1&side=after",
            "$base/api/sessions/s1/messages",
            "$base/api/pages/covers?key=a#frag",
            "https://user:secret@app.notefable.test/api/attachments/a/image",
            // 不是本站：别的主机、别的端口、别的协议。
            "https://lh3.googleusercontent.com/a/photo=s96-c",
            "https://evil.test/api/attachments/a/image",
            "https://app.notefable.test.evil.test/api/attachments/a/image",
            "https://app.notefable.test:8443/api/attachments/a/image",
            "http://app.notefable.test/api/attachments/a/image",
            // 签名的 Blob 地址（服务端转去的那个）本身从不当键。
            "https://store.private.blob.vercel-storage.test/images/2026/a.png?token=abc",
            // 不是 http(s)。
            "data:image/png;base64,AAAA",
            "content://media/external/images/media/42",
            "file:///data/user/0/com.kakumine.notefable/cache/a.png",
            "/api/attachments/a/image",
            "not a url",
            "",
        )
        for (url in rejected) assertNull(url, maxAge(url))
    }

    @Test
    fun `the site itself must be a valid address`() {
        assertNull(ImageDiskCachePolicy.maxAgeMillis("https://app.notefable.test/api/attachments/a/image", "not a url"))
        // 本机联调用的明文地址（10.0.2.2:3000）也按同样的规则。
        val local = "http://10.0.2.2:3000"
        assertTrue(ImageDiskCachePolicy.maxAgeMillis("$local/api/attachments/a/image", local) != null)
        assertNull(ImageDiskCachePolicy.maxAgeMillis("$local/api/attachments/a/image", "http://10.0.2.2:3001"))
    }
}
