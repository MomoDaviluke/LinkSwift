package com.linkswift.app.share

import com.linkswift.core.model.ParsedLink
import com.linkswift.core.model.ShareLinkParser
import com.linkswift.core.model.ShareParseResult
import java.net.URI
import java.net.URLDecoder

enum class ShareSource(val label: String) {
    SYSTEM_SHARE("系统分享"),
    VIEW_LINK("链接打开"),
    CLIPBOARD("剪贴板"),
    UNKNOWN("未知来源")
}

/** Result of extracting and parsing a share intent / clipboard payload. */
data class ExtractedShareIntent(
    val source: ShareSource,
    val rawText: String,
    val parsed: ShareParseResult,
    val subject: String? = null
) {
    val links: List<ParsedLink> get() = parsed.links
    val primary: ParsedLink? get() = parsed.primary
    val primaryDirect: ParsedLink.Direct? get() = parsed.primaryDirect
    val primaryPanShare: ParsedLink.PanShare? get() = parsed.primaryPan
    val hasRecognizedLink: Boolean get() = parsed.links.isNotEmpty()
    val hasMultipleLinks: Boolean get() = parsed.links.size > 1
    val sourceLabel: String get() = source.label
}

/**
 * Pure-Kotlin share payload extraction. Android `Intent` reading is isolated in
 * [AndroidShareIntentExtractor] so this object can be unit tested on the JVM.
 */
object ShareIntentExtractor {
    const val ACTION_SEND = "android.intent.action.SEND"
    const val ACTION_VIEW = "android.intent.action.VIEW"
    const val MAX_SHARE_TEXT_LENGTH = 64 * 1024

    private val CONTROL_OR_PATH_CHARS = Regex("[\\x00-\\x1f\\x7f/\\\\]")

    fun sourceForAction(action: String?): ShareSource = when (action?.trim()) {
        ACTION_SEND -> ShareSource.SYSTEM_SHARE
        ACTION_VIEW -> ShareSource.VIEW_LINK
        else -> ShareSource.UNKNOWN
    }

    fun isSupportedShareAction(action: String?): Boolean {
        val normalized = action?.trim()
        return normalized == null || normalized.isEmpty() ||
            normalized == ACTION_SEND || normalized == ACTION_VIEW
    }

    fun isTextLikeMimeType(mimeType: String?): Boolean {
        val normalized = mimeType?.trim()?.lowercase().orEmpty()
        if (normalized.isEmpty()) return true
        return normalized.startsWith("text/") || normalized == "*/*"
    }

    /**
     * Extracts share text from already-read Intent fields. Accepts ACTION_SEND
     * (`EXTRA_TEXT` / `EXTRA_SUBJECT`) and ACTION_VIEW (`dataString`).
     */
    fun extractFromText(
        action: String?,
        mimeType: String? = null,
        text: String? = null,
        subject: String? = null,
        dataString: String? = null,
        explicitSource: ShareSource? = null
    ): ExtractedShareIntent? {
        val normalizedAction = action?.trim().orEmpty()
        if (normalizedAction.isNotEmpty() && !isSupportedShareAction(normalizedAction)) return null
        val source = explicitSource ?: sourceForAction(normalizedAction)
        val candidates = ArrayList<String>(3)
        if (!dataString.isNullOrBlank()) candidates.add(dataString.trim())
        if (!text.isNullOrBlank()) candidates.add(text.trim())
        if (!subject.isNullOrBlank()) candidates.add(subject.trim())
        val combined = candidates.joinToString("\n").trim()
        if (combined.isEmpty() || combined.length > MAX_SHARE_TEXT_LENGTH) return null
        return parseText(combined, source, subject)
    }

    fun extractFromClipboard(rawText: String?): ExtractedShareIntent? {
        val text = rawText?.trim().orEmpty()
        if (text.isEmpty() || text.length > MAX_SHARE_TEXT_LENGTH) return null
        return parseText(text, ShareSource.CLIPBOARD)
    }

    fun parseText(
        rawText: String?,
        source: ShareSource = ShareSource.UNKNOWN,
        subject: String? = null
    ): ExtractedShareIntent? {
        val text = rawText?.trim().orEmpty()
        if (text.isEmpty() || text.length > MAX_SHARE_TEXT_LENGTH) return null
        val parsed = ShareLinkParser.parse(text)
        return ExtractedShareIntent(
            source = source,
            rawText = text,
            parsed = parsed,
            subject = subject?.trim()?.takeIf { it.isNotEmpty() }
        )
    }

    fun suggestedDirectFileName(link: ParsedLink.Direct): String {
        val fromLink = link.fileName?.let(::sanitizeFileName).orEmpty()
        if (fromLink.isNotEmpty()) return fromLink
        return defaultFileName(link.url)
    }

    /** Derives a safe `download` file name from a direct URL (query-over-path). */
    fun defaultFileName(rawUrl: String?): String {
        val raw = rawUrl?.trim().orEmpty()
        if (raw.isEmpty() || raw.length > 4096) return "download"
        return try {
            val uri = URI(raw)
            val queryName = uri.rawQuery
                ?.split('&')
                ?.firstNotNullOfOrNull { pair ->
                    val eq = pair.indexOf('=')
                    if (eq <= 0) return@firstNotNullOfOrNull null
                    val key = pair.substring(0, eq).lowercase()
                    if (key == "filename" || key == "file_name" || key == "name") {
                        percentDecode(pair.substring(eq + 1)).takeIf { it.isNotBlank() }
                    } else {
                        null
                    }
                }
            val pathSegment = uri.rawPath
                ?.split('/')
                ?.lastOrNull { it.isNotBlank() }
                ?.let(::percentDecode)
            val candidate = queryName ?: pathSegment
            sanitizeFileName(candidate.orEmpty()).ifBlank { "download" }
        } catch (_: Exception) {
            "download"
        }
    }

    private fun sanitizeFileName(raw: String): String =
        raw.replace(CONTROL_OR_PATH_CHARS, "").trim()

    private fun percentDecode(value: String): String = try {
        URLDecoder.decode(value.replace("+", "%2B"), Charsets.UTF_8.name())
    } catch (_: Exception) {
        value
    }
}
