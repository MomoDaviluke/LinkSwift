package com.linkswift.core.auth

import java.net.URI
import java.util.Base64

/**
 * Shared WebDAV URL/path rules: strict percent-decoding, traversal rejection,
 * same-origin URL construction and Basic auth header generation.
 */
object WebDavPath {
    const val MAX_RAW_PATH_LENGTH = 1024
    const val MAX_ROOT_PATH_LENGTH = 512
    private const val MAX_DECODE_PASSES = 3
    private val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")
    private val HEX_COLOR = Regex("^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$")

    data class ParsedSegment(val raw: String, val decoded: String)

    private fun isUnsafeDecodedSegment(segment: String): Boolean =
        segment == "." || segment == ".." || segment.contains('/') || segment.contains('\\') ||
            CONTROL_CHARS.containsMatchIn(segment)

    private fun strictDecode(segment: String): String? = try {
        java.net.URLDecoder.decode(segment.replace("+", "%2B"), Charsets.UTF_8.name())
    } catch (_: Exception) {
        null
    }

    /**
     * Parses a raw percent-encoded URL path (href / URL.pathname / rootPath).
     * Malformed escapes are rejected; later decode passes probe for hidden traversal
     * while allowing legitimate literal `%` after the first pass.
     */
    fun parseRawEncodedPathEntries(rawPath: String, errorLabel: String = "路径"): List<ParsedSegment> {
        if (rawPath.length > MAX_RAW_PATH_LENGTH) throw IllegalArgumentException("${errorLabel}长度超出上限")
        if (CONTROL_CHARS.containsMatchIn(rawPath)) throw IllegalArgumentException("${errorLabel}包含非法控制字符")
        if (rawPath.contains('\\')) throw IllegalArgumentException("${errorLabel}不允许包含反斜杠")
        val trimmed = rawPath.trim()
        if (trimmed.isEmpty() || trimmed == "/") return emptyList()
        val entries = mutableListOf<ParsedSegment>()
        for (segment in trimmed.split('/')) {
            if (segment.isEmpty() || segment == ".") continue
            if (segment == "..") throw IllegalArgumentException("${errorLabel}不允许包含上级目录跳转")
            val firstDecoded = strictDecode(segment)
                ?: throw IllegalArgumentException("${errorLabel}包含无效的百分比编码")
            if (isUnsafeDecodedSegment(firstDecoded)) {
                throw IllegalArgumentException("${errorLabel}包含不安全的路径片段")
            }
            var probe = firstDecoded
            for (pass in 1 until MAX_DECODE_PASSES) {
                val next = strictDecode(probe) ?: break
                if (next == probe) break
                if (isUnsafeDecodedSegment(next)) {
                    throw IllegalArgumentException("${errorLabel}包含不安全的路径片段")
                }
                probe = next
            }
            if (isUnsafeDecodedSegment(probe) || Regex("%2e|%2f|%5c", RegexOption.IGNORE_CASE).containsMatchIn(probe)) {
                throw IllegalArgumentException("${errorLabel}包含不安全的路径片段")
            }
            entries.add(ParsedSegment(segment, firstDecoded))
        }
        return entries
    }

    /** Validates an already-decoded virtual path; never percent-decodes it again. */
    fun parseDecodedVirtualPathSegments(rawPath: String, errorLabel: String = "路径"): List<String> {
        if (rawPath.length > MAX_RAW_PATH_LENGTH) throw IllegalArgumentException("${errorLabel}长度超出上限")
        if (CONTROL_CHARS.containsMatchIn(rawPath)) throw IllegalArgumentException("${errorLabel}包含非法控制字符")
        if (rawPath.contains('\\')) throw IllegalArgumentException("${errorLabel}不允许包含反斜杠")
        val trimmed = rawPath.trim()
        if (trimmed.isEmpty() || trimmed == "/") return emptyList()
        val segments = mutableListOf<String>()
        for (segment in trimmed.split('/')) {
            if (segment.isEmpty()) continue
            if (segment == "." || segment == "..") throw IllegalArgumentException("${errorLabel}不允许包含上级或当前目录跳转")
            if (CONTROL_CHARS.containsMatchIn(segment) || segment.contains('\\')) {
                throw IllegalArgumentException("${errorLabel}包含不安全的路径片段")
            }
            segments.add(segment)
        }
        return segments
    }

    fun normalizeWebDavBaseUrl(raw: String?): String {
        if (raw == null) throw IllegalArgumentException("WebDAV 地址不能为空")
        if (CONTROL_CHARS.containsMatchIn(raw)) throw IllegalArgumentException("WebDAV 地址包含非法控制字符")
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > 2048) throw IllegalArgumentException("WebDAV 地址为空或过长")
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw IllegalArgumentException("WebDAV 地址格式无效")
        }
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            throw IllegalArgumentException("WebDAV 地址仅支持 http:// 或 https:// 协议")
        }
        if (uri.userInfo != null) throw IllegalArgumentException("请勿在 WebDAV 地址中内嵌用户名或密码")
        val host = uri.host?.lowercase()?.takeIf { it.isNotBlank() }
            ?: throw IllegalArgumentException("WebDAV 地址格式无效")
        val port = formatPort(scheme, uri.port)
        val rawPath = uri.rawPath.orEmpty()
        if (CONTROL_CHARS.containsMatchIn(rawPath)) throw IllegalArgumentException("WebDAV 地址包含非法控制字符")
        parseRawEncodedPathEntries(rawPath, "WebDAV 挂载路径")
        val collapsed = rawPath.replace(Regex("/+"), "/").trimEnd('/')
        return "$scheme://$host$port$collapsed"
    }

    fun normalizeWebDavRootPath(raw: String?): String {
        if (raw == null || raw.isEmpty()) return "/"
        val entries = parseRawEncodedPathEntries(raw, "根目录路径")
        val normalized = if (entries.isEmpty()) "/" else "/" + entries.joinToString("/") { it.raw }
        if (normalized.length > MAX_ROOT_PATH_LENGTH) {
            throw IllegalArgumentException("根目录路径长度超出上限")
        }
        return normalized
    }

    fun buildWebDavAuthHeader(username: String, password: String): Map<String, String> {
        if (username.isEmpty() && password.isEmpty()) return emptyMap()
        val token = Base64.getEncoder().encodeToString("$username:$password".toByteArray(Charsets.UTF_8))
        return mapOf("Authorization" to "Basic $token")
    }

    private fun encodeSegment(segment: String): String {
        val bytes = segment.toByteArray(Charsets.UTF_8)
        val sb = StringBuilder(bytes.size * 3)
        for (byte in bytes) {
            val value = byte.toInt() and 0xff
            val ch = value.toChar()
            if (ch.isLetterOrDigit() && value < 128 || ch == '-' || ch == '_' || ch == '.' || ch == '~') {
                sb.append(ch)
            } else {
                sb.append('%').append(HEX[value ushr 4]).append(HEX[value and 0x0f])
            }
        }
        return sb.toString()
    }

    /**
     * Builds a verified same-origin request URL from a raw-encoded mount base URL,
     * raw root path and an already-decoded virtual relative path.
     */
    fun buildWebDavRequestUrl(mountBaseUrl: String, rootPath: String, relativePath: String): String {
        val normalizedBase: String
        val mountUri: URI
        val mountRootSegments: List<String>
        val relSegments: List<String>
        try {
            normalizedBase = normalizeWebDavBaseUrl(mountBaseUrl)
            mountUri = URI(normalizedBase)
            val normalizedRoot = normalizeWebDavRootPath(rootPath)
            val baseSegments = parseRawEncodedPathEntries(mountUri.rawPath.orEmpty(), "WebDAV 挂载路径").map { it.decoded }
            val rootSegments = parseRawEncodedPathEntries(normalizedRoot, "根目录路径").map { it.decoded }
            mountRootSegments = baseSegments + rootSegments
            relSegments = parseDecodedVirtualPathSegments(relativePath, "路径")
        } catch (error: IllegalArgumentException) {
            throw IllegalArgumentException(error.message ?: "WebDAV 地址或路径配置无效")
        }
        val fullSegments = mountRootSegments + relSegments
        val encodedPath = if (fullSegments.isEmpty()) "/" else "/" + fullSegments.joinToString("/") { encodeSegment(it) }
        val port = formatPort(mountUri.scheme?.lowercase().orEmpty(), mountUri.port)
        val origin = "${mountUri.scheme.lowercase()}://${mountUri.host.lowercase()}$port"
        val finalUrl = "$origin$encodedPath"
        val parsed = try {
            URI(finalUrl)
        } catch (_: Exception) {
            throw IllegalArgumentException("目标路径超出 WebDAV 挂载范围")
        }
        if ((parsed.scheme != "http" && parsed.scheme != "https") || parsed.userInfo != null || parsed.host == null) {
            throw IllegalArgumentException("目标路径超出 WebDAV 挂载范围")
        }
        val encodedMountRoot = if (mountRootSegments.isEmpty()) "" else "/" + mountRootSegments.joinToString("/") { encodeSegment(it) }
        if (encodedMountRoot.isNotEmpty() &&
            parsed.rawPath != encodedMountRoot &&
            !parsed.rawPath.startsWith("$encodedMountRoot/")
        ) {
            throw IllegalArgumentException("目标路径超出 WebDAV 挂载范围")
        }
        return finalUrl
    }

    fun originOf(url: String): String {
        val uri = URI(url)
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase()
        require((scheme == "http" || scheme == "https") && host != null && uri.userInfo == null) { "无效的 URL" }
        val port = formatPort(scheme, uri.port)
        return "$scheme://$host$port"
    }

    fun isValidAccentColor(value: String?): Boolean = value != null && HEX_COLOR.matches(value.trim())

    /** Mirrors desktop `URL.origin`: explicit default ports (http:80 / https:443) are omitted. */
    private fun formatPort(scheme: String, port: Int): String {
        if (port < 0) return ""
        if (scheme == "http" && port == 80) return ""
        if (scheme == "https" && port == 443) return ""
        return ":$port"
    }

    private const val HEX = "0123456789ABCDEF"
}
