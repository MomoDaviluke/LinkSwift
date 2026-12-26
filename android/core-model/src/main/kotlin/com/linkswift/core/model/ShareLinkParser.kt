package com.linkswift.core.model

import java.net.URI
import java.net.URLDecoder

sealed interface ParsedLink {
    val url: String

    data class PanShare(
        val panId: PanId,
        override val url: String,
        val extractCode: String? = null
    ) : ParsedLink

    data class Direct(
        override val url: String,
        val fileName: String? = null
    ) : ParsedLink
}

data class ShareParseResult(
    val rawText: String,
    val links: List<ParsedLink> = emptyList()
) {
    val primary: ParsedLink? get() = links.firstOrNull()
    val primaryPan: ParsedLink.PanShare? get() = links.filterIsInstance<ParsedLink.PanShare>().firstOrNull()
    val primaryDirect: ParsedLink.Direct? get() = links.filterIsInstance<ParsedLink.Direct>().firstOrNull()
    val isEmpty: Boolean get() = links.isEmpty()
}

/**
 * Pure Kotlin parser for arbitrary share text copied from WeChat, Tieba, forums,
 * or a browser address bar. Mirrors the desktop `detectShareLink` behaviour and
 * additionally exposes every recognized URL in the text.
 */
object ShareLinkParser {
    private const val STOP_GROUP = "\\s\"'<>\\u3000-\\u303f\\uff00-\\uffef\\u4e00-\\u9fff\\u2018-\\u201f"
    private val SCHEME_URL = Regex("(?i)https?://[^$STOP_GROUP]+")
    private val BARE_PAN_URL = Regex(
        "(?i)(?<![A-Za-z0-9@./-])(?:" +
            "pan\\.baidu\\.com|yun\\.baidu\\.com|pan\\.quark\\.cn|drive\\.uc\\.cn|fast\\.uc\\.cn|" +
            "(?:www\\.)?(?:alipan|aliyundrive)\\.com|" +
            "(?:[a-z0-9-]+\\.)*(?:123pan\\.com|123pan\\.cn|123684\\.com|123865\\.com|123952\\.com|123912\\.com)|" +
            "cloud\\.189\\.cn|(?:yun|caiyun)\\.139\\.com|pan\\.xunlei\\.com|" +
            "(?:www\\.)?guangyapan\\.com|" +
            "(?:[a-z0-9-]+\\.)*(?:lanzou[a-z]?\\.com|lanzou\\.cn|lanzn\\.com|lanzv\\.com)" +
            ")[^$STOP_GROUP]*"
    )
    private val LANZOU_HOST = Regex(
        "(?i)(?:^|\\.)(?:lanzou[a-z]?\\.com|lanzou\\.cn|lanzn\\.com|lanzv\\.com|woozooo\\.com)$"
    )
    private val FORBIDDEN_SCHEME_START = Regex("(?i)^(?:javascript|file|data|ftp|vbscript|blob|view-source|about):")
    private val FORBIDDEN_SCHEME_INLINE = Regex("(?i)(?:javascript|file|data|ftp|vbscript|blob|view-source|about):")
    private val EXTRACT_CODE = Regex("^[A-Za-z0-9]{4,8}$")
    private val TEXT_CODE_PATTERNS = listOf(
        Regex("(?i)(?:提取码|访问码|提取密码|访问密码|提取口令|分享口令|密码|码)\\s*[:：=\\s]*([A-Za-z0-9]{4,8})(?![A-Za-z0-9])"),
        Regex("(?i)(?<![A-Za-z0-9])pwd\\s*[:：=\\s]+([A-Za-z0-9]{4,8})(?![A-Za-z0-9])")
    )
    private val CODE_QUERY_KEYS = setOf("pwd", "passcode")

    fun parse(rawText: String): ShareParseResult {
        val text = rawText.trim()
        if (text.isEmpty() || FORBIDDEN_SCHEME_START.containsMatchIn(text)) {
            return ShareParseResult(rawText, emptyList())
        }

        val candidates = collectUrlCandidates(text)
        if (candidates.isEmpty()) return ShareParseResult(rawText, emptyList())

        val textWithoutUrls = maskRanges(text, candidates.map { it.first..it.last })
        var pendingTextCode = extractCodeFromText(textWithoutUrls)
        val links = mutableListOf<ParsedLink>()
        val seen = mutableSetOf<String>()

        for (range in candidates) {
            val rawCandidate = text.substring(range.first, range.last + 1)
            val hasScheme = rawCandidate.startsWith("http://", ignoreCase = true) ||
                rawCandidate.startsWith("https://", ignoreCase = true)
            val url = trimTrailingPunctuation(if (hasScheme) rawCandidate else "https://$rawCandidate")
            if (!isHttpUrl(url)) continue
            if (isEmbeddedInForbiddenScheme(text, range.first)) continue
            val pan = detectPanByUrl(url)
            if (pan == null && isKnownPanHost(url)) continue
            val parsed: ParsedLink = if (pan != null) {
                val codeFromUrl = extractCodeFromUrl(url)
                val code = codeFromUrl ?: pendingTextCode.also { pendingTextCode = null }
                ParsedLink.PanShare(
                    panId = pan,
                    url = normalizeShareUrl(url),
                    extractCode = code
                )
            } else {
                ParsedLink.Direct(url = url, fileName = extractFileName(url))
            }
            val key = when (parsed) {
                is ParsedLink.PanShare -> "pan:${parsed.panId}:${parsed.url}:${parsed.extractCode.orEmpty()}"
                is ParsedLink.Direct -> "direct:${parsed.url}"
            }
            if (seen.add(key)) links.add(parsed)
        }
        return ShareParseResult(rawText, links)
    }

    fun parseFirst(rawText: String): ParsedLink? = parse(rawText).primary

    fun detectPanByUrl(rawUrl: String): PanId? {
        val uri = parseUri(rawUrl) ?: return null
        val host = uri.host?.lowercase() ?: return null
        val path = uri.rawPath.orEmpty()
        val pan = PanId.entries.firstOrNull { candidate ->
            candidate.domains.any { hostMatchesDomain(host, it) } &&
                !(candidate == PanId.QUARK && host == "pan.quark.cn" && path.isNotBlank() && !path.startsWith("/s/"))
        }
        if (pan != null) {
            // Home pages are not share links; keep the same domain-based recognition for
            // paths that look like share pages, and fall through to direct otherwise.
            if (looksLikePanShare(pan, host, path)) return pan
            return null
        }
        if (LANZOU_HOST.containsMatchIn(host)) {
            val lowerPath = path.lowercase()
            if (lowerPath.startsWith("/mydisk.php") || lowerPath.startsWith("/account.php")) return null
            if (Regex("^/[A-Za-z0-9_-]{4,}").containsMatchIn(path)) return PanId.LANZOU
        }
        return null
    }

    /** Known pan-domain pages that are not share links must not be mistaken for direct downloads. */
    private fun isKnownPanHost(rawUrl: String): Boolean {
        val uri = parseUri(rawUrl) ?: return false
        val host = uri.host?.lowercase() ?: return false
        if (host == "fast.uc.cn") return true
        if (LANZOU_HOST.containsMatchIn(host)) return true
        return PanId.entries.any { pan -> pan.domains.any { hostMatchesDomain(host, it) } }
    }

    private fun looksLikePanShare(pan: PanId, host: String, path: String): Boolean {
        val lowerHost = host.lowercase()
        return when (pan) {
            PanId.BAIDU -> Regex("^/(?:s|share)/", RegexOption.IGNORE_CASE).containsMatchIn(path)
            PanId.QUARK -> lowerHost == "pan.quark.cn" && path.startsWith("/s/")
            PanId.UC -> lowerHost == "drive.uc.cn" && path.startsWith("/s/")
            PanId.ALIYUN -> path.startsWith("/s/")
            PanId.PAN123 -> Regex("^/(?:s|123pan)/", RegexOption.IGNORE_CASE).containsMatchIn(path)
            PanId.XUNLEI -> path.startsWith("/s/")
            PanId.MCLOUD -> Regex("^/(?:shareweb|m/i|w/i|link)", RegexOption.IGNORE_CASE).containsMatchIn(path)
            PanId.TCLOUD -> Regex("^/(?:t/|web/share)", RegexOption.IGNORE_CASE).containsMatchIn(path)
            PanId.GUANGYA -> Regex("^/(?:s/|box/share/)", RegexOption.IGNORE_CASE).containsMatchIn(path)
            PanId.LANZOU -> !path.lowercase().startsWith("/mydisk.php") &&
                !path.lowercase().startsWith("/account.php")
            PanId.WEBDAV, PanId.DIRECT -> false
        }
    }

    /**
     * Canonicalizes a recognized pan share URL: HTTPS, lowercase host without default
     * port, no fragment, and extraction-code query params removed (the parser keeps
     * the code separately). Non-share URLs are returned trimmed and unchanged.
     */
    fun normalizeShareUrl(rawUrl: String): String {
        val trimmed = trimTrailingPunctuation(rawUrl.trim())
        val uri = parseUri(trimmed) ?: return trimmed
        if (detectPanByUrl(trimmed) == null) return trimmed
        val host = (uri.host ?: return trimmed).lowercase()
        val port = if (uri.port >= 0 && uri.port != 80 && uri.port != 443) ":${uri.port}" else ""
        val path = (uri.rawPath.orEmpty().ifBlank { "/" }).replace(Regex("/{2,}"), "/")
        val filteredQuery = uri.rawQuery
            ?.split('&')
            ?.filter { pair ->
                val key = pair.substringBefore('=', pair).lowercase()
                key !in CODE_QUERY_KEYS && !key.startsWith("utm_")
            }
            ?.filter { it.isNotEmpty() }
            ?.joinToString("&")
            .orEmpty()
        return buildString {
            append("https://").append(host).append(port).append(path)
            if (filteredQuery.isNotEmpty()) append('?').append(filteredQuery)
        }
    }

    fun extractCodeFromUrl(url: String): String? {
        val uri = parseUri(url) ?: return null
        findCodeInQuery(uri.rawQuery)?.let { return it }
        val fragment = uri.rawFragment ?: return null
        val q = fragment.indexOf('?')
        return findCodeInQuery(if (q >= 0) fragment.substring(q + 1) else fragment)
    }

    fun extractCodeFromText(text: String): String? {
        for (pattern in TEXT_CODE_PATTERNS) {
            val match = pattern.find(text) ?: continue
            val value = match.groupValues[1]
            if (EXTRACT_CODE.matches(value)) return value
        }
        return null
    }

    private fun findCodeInQuery(rawQuery: String?): String? {
        if (rawQuery.isNullOrEmpty()) return null
        for (pair in rawQuery.split('&')) {
            val eq = pair.indexOf('=')
            if (eq <= 0) continue
            val key = percentDecode(pair.substring(0, eq)).lowercase()
            if (key !in CODE_QUERY_KEYS) continue
            val value = percentDecode(pair.substring(eq + 1)).trim()
            if (EXTRACT_CODE.matches(value)) return value
        }
        return null
    }

    private fun collectUrlCandidates(text: String): List<IntRange> {
        val ranges = mutableListOf<IntRange>()
        for (match in SCHEME_URL.findAll(text)) {
            ranges.add(match.range)
        }
        for (match in BARE_PAN_URL.findAll(text)) {
            if (ranges.any { match.range.first <= it.last && it.first <= match.range.last }) continue
            ranges.add(match.range)
        }
        return ranges.sortedBy { it.first }
    }

    private fun maskRanges(text: String, ranges: List<IntRange>): String {
        if (ranges.isEmpty()) return text
        val chars = text.toCharArray()
        for (range in ranges) {
            for (i in range.first..range.last) {
                if (i in chars.indices) chars[i] = ' '
            }
        }
        return String(chars)
    }

    private fun isEmbeddedInForbiddenScheme(input: String, matchIndex: Int): Boolean {
        var tokenStart = matchIndex
        while (tokenStart > 0 && !input[tokenStart - 1].isWhitespace()) tokenStart--
        return FORBIDDEN_SCHEME_INLINE.containsMatchIn(input.substring(tokenStart, matchIndex))
    }

    private fun trimTrailingPunctuation(rawUrl: String): String {
        var end = rawUrl.length
        while (end > 0) {
            val last = rawUrl[end - 1]
            if (last in ".,;:!?" || last == '。' || last == '，' || last == '；' || last == '：' || last == '！' || last == '？') {
                end--
                continue
            }
            if (last == ')' || last == ']' || last == '}') {
                val open = when (last) {
                    ')' -> '('
                    ']' -> '['
                    else -> '{'
                }
                val candidate = rawUrl.substring(0, end)
                if (candidate.count { it == last } > candidate.count { it == open }) {
                    end--
                    continue
                }
            }
            break
        }
        return rawUrl.substring(0, end)
    }

    private fun isHttpUrl(raw: String): Boolean {
        val uri = parseUri(raw) ?: return false
        return uri.scheme.equals("http", true) || uri.scheme.equals("https", true)
    }

    private fun parseUri(raw: String): URI? = try {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || Regex("[\\x00-\\x1f\\x7f]").containsMatchIn(trimmed)) null else URI(trimmed)
    } catch (_: Exception) {
        null
    }

    private fun hostMatchesDomain(host: String, domain: String): Boolean {
        val h = host.lowercase()
        val d = domain.lowercase()
        return h == d || h.endsWith(".$d")
    }

    private fun extractFileName(url: String): String? {
        val uri = parseUri(url) ?: return null
        val rawPath = uri.rawPath.orEmpty()
        val lastSegment = rawPath.split('/').lastOrNull { it.isNotBlank() }?.let { percentDecode(it) }
        val queryName = uri.rawQuery?.split('&')?.firstNotNullOfOrNull { pair ->
            val eq = pair.indexOf('=')
            if (eq <= 0) return@firstNotNullOfOrNull null
            val key = pair.substring(0, eq).lowercase()
            if (key == "filename" || key == "file_name" || key == "name") {
                percentDecode(pair.substring(eq + 1)).takeIf { it.isNotBlank() }
            } else {
                null
            }
        }
        return (queryName ?: lastSegment)
            ?.replace(Regex("[\\x00-\\x1f\\x7f/\\\\]"), "")
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
    }

    private fun percentDecode(value: String): String = try {
        URLDecoder.decode(value.replace("+", "%2B"), Charsets.UTF_8.name())
    } catch (_: Exception) {
        value
    }

    /** Convenience wrapper for tests and callers that only need one parsed result. */
    fun withExtractCode(result: ParsedLink.PanShare, code: String?): ParsedLink.PanShare =
        result.copy(extractCode = code ?: result.extractCode)
}
