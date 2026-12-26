package com.linkswift.core.driver

import com.linkswift.core.auth.WebDavPath
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanId
import java.net.URI
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException

data class ParseWebDavPropfindOptions(
    val driverId: String,
    val mountBaseUrl: String,
    val rootPath: String,
    val currentPath: String
)

object WebDavXml {
    const val MAX_WEBDAV_XML_BYTES = 4 * 1024 * 1024

    private val XXE_OR_DTD = Regex("<!\\s*(?:DOCTYPE|ENTITY)\\b", RegexOption.IGNORE_CASE)
    private val RESPONSE_BLOCK = Regex(
        "<(?:[A-Za-z_][\\w.-]*:)?response(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?response\\s*>",
        RegexOption.IGNORE_CASE
    )
    private val PROPSTAT_BLOCK = Regex(
        "<(?:[A-Za-z_][\\w.-]*:)?propstat(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?propstat\\s*>",
        RegexOption.IGNORE_CASE
    )
    private val COLLECTION_TAG = Regex(
        "<(?:[A-Za-z_][\\w.-]*:)?collection(?:\\s[^>]*)?/?>",
        RegexOption.IGNORE_CASE
    )
    private val CDATA = Regex("<!\\[CDATA\\[([\\s\\S]*?)]]>")
    private val ANY_TAG = Regex("<[^>]+>")
    private val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")

    fun decodeXmlEntities(text: String): String {
        val entity = Regex("&(amp|lt|gt|quot|apos|#(\\d+)|#x([0-9a-fA-F]+));")
        return entity.replace(text) { match ->
            val named = match.groupValues[1]
            when (named) {
                "amp" -> "&"
                "lt" -> "<"
                "gt" -> ">"
                "quot" -> "\""
                "apos" -> "'"
                else -> {
                    val dec = match.groups[2]?.value
                    val hex = match.groups[3]?.value
                    val codePoint = if (dec != null) dec.toIntOrNull(10) else hex?.toIntOrNull(16)
                    if (codePoint == null || codePoint < 0 || codePoint > 0x10ffff ||
                        (codePoint in 0xd800..0xdfff)
                    ) {
                        match.value
                    } else {
                        try {
                            String(Character.toChars(codePoint))
                        } catch (_: Exception) {
                            match.value
                        }
                    }
                }
            }
        }
    }

    private fun extractXmlNodeText(rawInner: String): String {
        val out = StringBuilder()
        var cursor = 0
        for (match in CDATA.findAll(rawInner)) {
            val between = rawInner.substring(cursor, match.range.first)
            out.append(decodeXmlEntities(ANY_TAG.replace(between, "")))
            out.append(match.groupValues[1])
            cursor = match.range.last + 1
        }
        if (cursor < rawInner.length) {
            out.append(decodeXmlEntities(ANY_TAG.replace(rawInner.substring(cursor), "")))
        }
        return out.toString()
    }

    private fun extractFirstTagRaw(xml: String, localName: String): String? {
        val pattern = Regex(
            "<(?:[A-Za-z_][\\w.-]*:)?${Regex.escape(localName)}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?${Regex.escape(localName)}\\s*>",
            RegexOption.IGNORE_CASE
        )
        return pattern.find(xml)?.groupValues?.get(1)
    }

    private fun extractFirstTagText(xml: String, localName: String): String {
        val raw = extractFirstTagRaw(xml, localName) ?: return ""
        return extractXmlNodeText(raw)
    }

    private fun selectPropScope(responseBody: String): String {
        val propstats = PROPSTAT_BLOCK.findAll(responseBody).map { it.groupValues[1] }.toList()
        if (propstats.isEmpty()) return responseBody
        val okBlocks = propstats.filter { block ->
            val statusText = extractFirstTagText(block, "status")
            statusText.isEmpty() || Regex("\\b2\\d\\d\\b").containsMatchIn(statusText)
        }
        return if (okBlocks.isNotEmpty()) okBlocks.joinToString("\n") else propstats.first()
    }

    private fun extractRawPathFromHref(rawHref: String): String {
        val schemeMatch = Regex("^[A-Za-z][A-Za-z\\d+.-]*://[^/?#]*").find(rawHref)
        val rest = if (schemeMatch != null) rawHref.substring(schemeMatch.value.length) else rawHref
        val cut = rest.indexOfFirst { it == '?' || it == '#' }
        return if (cut == -1) rest else rest.substring(0, cut)
    }

    private fun stripXmlComments(xml: String): String {
        if (!xml.contains("<!--")) return xml
        val out = StringBuilder()
        var cursor = 0
        while (cursor < xml.length) {
            val start = xml.indexOf("<!--", cursor)
            if (start == -1) {
                out.append(xml.substring(cursor))
                break
            }
            out.append(xml.substring(cursor, start))
            val end = xml.indexOf("-->", start + 4)
            if (end == -1) break
            cursor = end + 3
        }
        return out.toString()
    }

    private fun parseSizeBytes(raw: String): Long {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || !Regex("^\\d+$").matches(trimmed)) return 0L
        return trimmed.toLongOrNull()?.takeIf { it >= 0L } ?: 0L
    }

    private fun parseLastModified(raw: String): Long {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return 0L
        return try {
            ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
        } catch (_: DateTimeParseException) {
            0L
        } catch (_: Exception) {
            0L
        }
    }

    private fun cleanDisplayName(raw: String, fallback: String): String {
        val cleaned = raw.replace(Regex("[\\x00-\\x1f\\x7f/\\\\]"), "").trim()
        return cleaned.ifEmpty { fallback }
    }

    private fun originOf(uri: URI): String? {
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val port = if (uri.port >= 0) ":${uri.port}" else ""
        return "$scheme://$host$port"
    }

    fun parseWebDavPropfindXml(xml: String, options: ParseWebDavPropfindOptions): List<DriveEntry> {
        if (xml.toByteArray(Charsets.UTF_8).size > MAX_WEBDAV_XML_BYTES) {
            throw DriverError(DriverErrorCode.UNKNOWN, "WebDAV 响应体积超出安全上限，已拒绝解析", retryable = false)
        }
        if (XXE_OR_DTD.containsMatchIn(xml)) {
            throw DriverError(DriverErrorCode.UNKNOWN, "WebDAV 响应包含不安全的 XML 声明，已拒绝解析", retryable = false)
        }

        val mountUri: URI
        val mountRootSegments: List<String>
        val currentSegments: List<String>
        try {
            mountUri = URI(WebDavPath.normalizeWebDavBaseUrl(options.mountBaseUrl))
            val normalizedRoot = WebDavPath.normalizeWebDavRootPath(options.rootPath)
            val baseSegments = WebDavPath.parseRawEncodedPathEntries(mountUri.rawPath.orEmpty(), "WebDAV 挂载路径")
                .map { it.decoded }
            val rootSegments = WebDavPath.parseRawEncodedPathEntries(normalizedRoot, "根目录路径")
                .map { it.decoded }
            mountRootSegments = baseSegments + rootSegments
            currentSegments = WebDavPath.parseDecodedVirtualPathSegments(options.currentPath, "目录路径")
        } catch (e: IllegalArgumentException) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, e.message ?: "WebDAV 挂载地址或根目录配置无效", retryable = false)
        }
        val mountOrigin = originOf(mountUri)
            ?: throw DriverError(DriverErrorCode.INVALID_INPUT, "WebDAV 挂载地址无效", retryable = false)
        val resolutionBaseUrl = try {
            WebDavPath.buildWebDavRequestUrl(options.mountBaseUrl, options.rootPath, options.currentPath)
                .trimEnd('/') + "/"
        } catch (e: IllegalArgumentException) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, e.message ?: "WebDAV 路径无效", retryable = false)
        }
        val baseUri = try {
            URI(resolutionBaseUrl)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "WebDAV 路径无效", retryable = false)
        }

        val sanitized = stripXmlComments(xml)
        val entries = mutableListOf<DriveEntry>()
        val seen = mutableSetOf<String>()
        for (match in RESPONSE_BLOCK.findAll(sanitized)) {
            val responseBody = match.groupValues[1]
            val rawHref = extractFirstTagText(responseBody, "href").trim()
            if (rawHref.isEmpty() || CONTROL_CHARS.containsMatchIn(rawHref) || rawHref.contains('\\')) continue
            val rawHrefPath = extractRawPathFromHref(rawHref)
            try {
                WebDavPath.parseRawEncodedPathEntries(rawHrefPath, "href 路径")
            } catch (_: Exception) {
                continue
            }
            val resolved: URI = try {
                baseUri.resolve(rawHref)
            } catch (_: Exception) {
                continue
            }
            if (originOf(resolved) != mountOrigin || resolved.userInfo != null) continue
            val resolvedSegments: List<String> = try {
                WebDavPath.parseRawEncodedPathEntries(resolved.rawPath.orEmpty(), "href 路径").map { it.decoded }
            } catch (_: Exception) {
                continue
            }
            if (resolvedSegments.size < mountRootSegments.size) continue
            var withinRoot = true
            for (i in mountRootSegments.indices) {
                if (resolvedSegments[i] != mountRootSegments[i]) {
                    withinRoot = false
                    break
                }
            }
            if (!withinRoot) continue
            val relativeSegments = resolvedSegments.drop(mountRootSegments.size)
            if (relativeSegments.size <= currentSegments.size) continue
            var underCurrent = true
            for (i in currentSegments.indices) {
                if (relativeSegments[i] != currentSegments[i]) {
                    underCurrent = false
                    break
                }
            }
            if (!underCurrent) continue
            val virtualPath = "/" + relativeSegments.joinToString("/")
            if (!seen.add(virtualPath)) continue

            val propScope = selectPropScope(responseBody)
            val resourceType = extractFirstTagRaw(propScope, "resourcetype").orEmpty()
            val isDir = COLLECTION_TAG.containsMatchIn(resourceType)
            val fallbackName = relativeSegments.last()
            val name = cleanDisplayName(extractFirstTagText(propScope, "displayname"), fallbackName)
            val sizeBytes = if (isDir) 0L else parseSizeBytes(extractFirstTagText(propScope, "getcontentlength"))
            val updatedAt = parseLastModified(extractFirstTagText(propScope, "getlastmodified"))
            val mime = if (isDir) {
                null
            } else {
                extractFirstTagText(propScope, "getcontenttype")
                    .replace(Regex("[\\x00-\\x1f\\x7f]"), "")
                    .trim()
                    .takeIf { it.isNotEmpty() }
            }
            entries.add(
                DriveEntry(
                    id = virtualPath,
                    name = name,
                    path = virtualPath,
                    isDir = isDir,
                    sizeBytes = sizeBytes,
                    updatedAtEpochMs = updatedAt,
                    mimeType = mime,
                    panId = PanId.WEBDAV,
                    driverId = options.driverId
                )
            )
        }
        return entries.sortedWith(
            compareBy<DriveEntry> { !it.isDir }
                .thenBy(String.CASE_INSENSITIVE_ORDER) { it.name }
        )
    }
}
