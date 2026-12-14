package com.kakumine.notefable.data

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.IDN
import java.util.Locale

/**
 * 回答末尾の検索出典 1 件（服务端 `src/app/api/chat/wire.ts` の `formatWebCitations` から取り出す）。
 * [url] は検証済みの http(s) アドレス、[host] は表示用ドメイン、[faviconDomain] は公開 DNS 検証済みの ASCII ホスト名（非公開ホストや IP では null）。
 */
data class WebCitation(
    val title: String,
    val url: String,
    val host: String,
    val faviconDomain: String?,
) {
    val hasDistinctTitle: Boolean
        get() = !title.equals(host, ignoreCase = true) && !title.equals("www.$host", ignoreCase = true)

    /** 同一サイト判定キー（コンパクトボタンの重複排除に使う）。 */
    val siteKey: String get() = faviconDomain ?: host.lowercase(Locale.ROOT)

    /** 公開 DNS ホスト名のみを送るファビコン URL（フル URL は送らない）。 */
    val faviconUrl: String? get() = faviconDomain?.let(ChatCitations::faviconUrl)

    /** ファビコン読込前 / 失敗 / 非公開ホスト時のローカル頭文字（IP などは null で地球アイコン）。 */
    val fallbackMonogram: String? get() = ChatCitations.fallbackMonogram(host)
}

/** 回答本文から末尾の出典ブロックを切り離した結果。形式が一致しなければ本文はそのまま、[citations] は空。 */
data class SplitAnswerCitations(
    val body: String,
    val citations: List<WebCitation>,
)

/**
 * 服务端 `formatWebCitations`（`src/app/api/chat/wire.ts`）が回答末尾に付ける正確な書式
 * `\n\nSources:\n- [title](<url>)...` だけを解析し、通常の Markdown・コピー・エクスポート・生本文は壊さない。
 */
object ChatCitations {
    const val FAVICON_ENDPOINT = "https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=64&url=https://"

    private const val TRAILING_MARKER = "\n\nSources:\n"
    private const val CRLF_MARKER = "\r\n\r\nSources:\r\n"
    private const val MAX_HOST_LENGTH = 253
    private const val MAX_LABEL_LENGTH = 63

    private val ASCII_LABEL = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
    private val PUBLIC_TLD = Regex("^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59}[a-z0-9])$")
    private val IPV4_LIKE = Regex("^[0-9.]+$")
    private val LIST_PREFIX = Regex("^ {0,3}(?:[-+*]|[0-9]{1,9}[.)]) {1,4}")
    private val CODE_FENCE = Regex("^ {0,3}(`{3,}|~{3,})(.*)$")

    private val NON_PUBLIC_TLDS = setOf(
        "arpa",
        "corp",
        "example",
        "home",
        "internal",
        "intranet",
        "invalid",
        "lan",
        "local",
        "localdomain",
        "localhost",
        "onion",
        "private",
        "test",
    )

    /**
     * アシスタント回答の末尾にある `formatWebCitations` ブロックだけを切り離す。
     * 途中にある `Sources:`、コードフェンス内、角括弧なしリンク、危険なスキーム、書式外れの行が 1 つでもあれば切り離さない。
     */
    fun split(markdown: String): SplitAnswerCitations {
        val lf = markdown.lastIndexOf(TRAILING_MARKER)
        val crlf = markdown.lastIndexOf(CRLF_MARKER)
        val markerAt = maxOf(lf, crlf)
        if (markerAt < 0) return SplitAnswerCitations(markdown, emptyList())

        val body = markdown.substring(0, markerAt)
        if (isInsideCodeFence(body)) return SplitAnswerCitations(markdown, emptyList())

        val marker = if (markerAt == lf) TRAILING_MARKER else CRLF_MARKER
        val tail = markdown.substring(markerAt + marker.length)
        if (tail.isEmpty()) return SplitAnswerCitations(markdown, emptyList())

        val lines = tail.lines()
        val parsed = ArrayList<WebCitation>(lines.size)
        val seenUrls = HashSet<String>(lines.size)
        for (line in lines) {
            val citation = parseCitationLine(line) ?: return SplitAnswerCitations(markdown, emptyList())
            if (seenUrls.add(citation.url)) parsed += citation
        }
        if (parsed.isEmpty()) return SplitAnswerCitations(markdown, emptyList())
        return SplitAnswerCitations(body, parsed)
    }

    /** コンパクトボタンに重ねて出す最大 [limit] 件の異なるサイト（出現順）。 */
    fun distinctSiteCitations(citations: List<WebCitation>, limit: Int = 3): List<WebCitation> {
        if (citations.isEmpty() || limit <= 0) return emptyList()
        val seen = HashSet<String>(limit)
        val out = ArrayList<WebCitation>(minOf(limit, citations.size))
        for (citation in citations) {
            if (seen.add(citation.siteKey)) {
                out += citation
                if (out.size >= limit) break
            }
        }
        return out
    }

    /** タップ前に確認する安全な http(s) URL 判定。 */
    fun isSafeHttpUrl(url: String): Boolean = parseSafeHttpUrl(url) != null

    /**
     * 公開 DNS ホスト名だけを検証して正規化（ASCII 小文字、意味のある先頭 `www.` は除去）して返す。
     * フル URL、パス、クエリ、ポート、IP アドレス、単一ラベル、`*.local` 等の非公開 TLD はすべて null。
     */
    fun validatedPublicDnsHost(candidate: String): String? {
        val trimmed = candidate.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_HOST_LENGTH) return null
        if (trimmed.startsWith('.') || trimmed.endsWith('.')) return null
        if (trimmed.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F || it in "/?#:@%\\[]<>" }) return null

        val ascii = runCatching { IDN.toASCII(trimmed, IDN.ALLOW_UNASSIGNED) }.getOrNull()?.lowercase(Locale.ROOT) ?: return null
        if (ascii.isEmpty() || ascii.length > MAX_HOST_LENGTH) return null
        if (ascii.startsWith('.') || ascii.endsWith('.')) return null
        if (IPV4_LIKE.matches(ascii)) return null

        val labels = ascii.split('.')
        if (labels.size < 2) return null
        for (label in labels) {
            if (label.isEmpty() || label.length > MAX_LABEL_LENGTH) return null
            if (!ASCII_LABEL.matches(label)) return null
        }

        val tld = labels.last()
        if (!PUBLIC_TLD.matches(tld) || tld in NON_PUBLIC_TLDS) return null

        return stripRedundantWww(ascii)
    }

    /** 検証済み公開 DNS ホスト名のみを使う Google ファビコン URL。 */
    fun faviconUrl(domain: String): String? {
        val host = validatedPublicDnsHost(domain) ?: return null
        return "$FAVICON_ENDPOINT$host"
    }

    /** ホスト名先頭のアルファベット 1 文字（IP や記号のみのときは null → 地球アイコン）。 */
    fun fallbackMonogram(host: String): String? {
        val normalized = stripRedundantWww(host.trim())
        if (normalized.isEmpty() || IPV4_LIKE.matches(normalized) || ':' in normalized) return null
        val first = normalized.firstOrNull() ?: return null
        return if (first.isLetter()) first.uppercaseChar().toString() else null
    }

    // ---- 内部 ----

    private fun parseCitationLine(line: String): WebCitation? {
        if (!line.startsWith("- [") || !line.endsWith(">)")) return null
        val sep = line.indexOf("](<", startIndex = 3)
        if (sep < 0) return null
        val rawTitle = line.substring(3, sep)
        if (rawTitle.any { it == '[' || it == ']' || it == '\\' || it == '\r' || it == '\n' }) return null

        val rawUrl = line.substring(sep + 3, line.length - 2)
        if (rawUrl.isEmpty() || rawUrl.any { it == '<' || it == '>' }) return null
        val httpUrl = parseSafeHttpUrl(rawUrl) ?: return null

        val trimmedTitle = rawTitle.trim()
        val (displayHost, faviconDomain) = resolveHostAndFavicon(httpUrl, trimmedTitle)
        val title = trimmedTitle.ifEmpty { displayHost }
        return WebCitation(
            title = title,
            url = httpUrl.toString(),
            host = displayHost,
            faviconDomain = faviconDomain,
        )
    }

    private fun parseSafeHttpUrl(raw: String): HttpUrl? {
        if (raw.isEmpty() || raw.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) return null
        val lower = raw.lowercase(Locale.ROOT)
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) return null
        val parsed = raw.toHttpUrlOrNull() ?: return null
        return parsed.takeIf { (it.scheme == "http" || it.scheme == "https") && it.username.isEmpty() && it.password.isEmpty() }
    }

    private fun resolveHostAndFavicon(httpUrl: HttpUrl, title: String): Pair<String, String?> {
        if (isGoogleRedirect(httpUrl)) {
            // Gemini grounding のリダイレクト URL はタイトルにドメイン名が入る。公開 DNS として検証できた場合だけ採用する。
            val titleDomain = validatedPublicDnsHost(title)
            if (titleDomain != null) return unicodeHost(titleDomain) to titleDomain

            val targetUrl = redirectTargetUrl(httpUrl)
            if (targetUrl != null) {
                val targetPublic = validatedPublicDnsHost(targetUrl.host)
                val targetDisplay = targetPublic?.let(::unicodeHost) ?: displayHostOf(targetUrl)
                return targetDisplay to targetPublic
            }

            // 遷移先ドメインが分からない Google リダイレクトには Google のファビコンを誤表示しない。
            return displayHostOf(httpUrl) to null
        }

        val publicHost = validatedPublicDnsHost(httpUrl.host)
        val display = publicHost?.let(::unicodeHost) ?: displayHostOf(httpUrl)
        return display to publicHost
    }

    private fun isGoogleRedirect(url: HttpUrl): Boolean {
        val host = url.host.lowercase(Locale.ROOT)
        if (host == "vertexaisearch.cloud.google.com" || host.endsWith(".vertexaisearch.cloud.google.com")) return true
        if (host == "grounding.google.com") return true
        if ((host == "google.com" || host == "www.google.com") && url.encodedPath == "/url") return true
        return false
    }

    private fun redirectTargetUrl(url: HttpUrl): HttpUrl? {
        val host = url.host.lowercase(Locale.ROOT)
        if ((host == "google.com" || host == "www.google.com") && url.encodedPath == "/url") {
            val target = url.queryParameter("url") ?: url.queryParameter("q") ?: return null
            return parseSafeHttpUrl(target)
        }
        return null
    }

    private fun displayHostOf(url: HttpUrl): String = unicodeHost(stripRedundantWww(url.host.lowercase(Locale.ROOT)))

    private fun stripRedundantWww(host: String): String =
        if (host.startsWith("www.", ignoreCase = true) && host.count { it == '.' } >= 2) host.substring(4) else host

    private fun unicodeHost(asciiHost: String): String =
        runCatching { IDN.toUnicode(asciiHost) }.getOrDefault(asciiHost)

    /** 末尾の `Sources:` の直前が未閉鎖のコードフェンス内なら true。 */
    private fun isInsideCodeFence(text: String): Boolean {
        var fenceChar: Char? = null
        var fenceLength = 0
        // A list item's fence ends on dedent, including the unindented footer.
        var listIndent = 0
        for (line in text.lineSequence()) {
            if (listIndent > 0 && !line.startsWith(" ".repeat(listIndent)) && line.isNotBlank()) {
                fenceChar = null
                listIndent = 0
            }
            val indent = if (fenceChar == null) LIST_PREFIX.find(line)?.value?.length ?: 0 else listIndent
            val match = CODE_FENCE.matchEntire(line.drop(indent)) ?: continue
            val marker = match.groupValues[1]
            val rest = match.groupValues[2]
            val ch = marker[0]
            if (fenceChar == null) {
                // バッククォートの開始フェンスは info string に ` を含めない（CommonMark 仕様）。
                if (ch == '`' && '`' in rest) continue
                fenceChar = ch
                fenceLength = marker.length
                listIndent = indent
            } else if (ch == fenceChar && marker.length >= fenceLength && rest.isBlank()) {
                fenceChar = null
                listIndent = 0
            }
        }
        return fenceChar != null && listIndent == 0
    }
}
