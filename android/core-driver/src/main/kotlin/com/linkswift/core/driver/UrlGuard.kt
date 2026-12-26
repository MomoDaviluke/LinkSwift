package com.linkswift.core.driver

import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import java.net.URI

object UrlGuard {
    val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")

    fun isDisallowedHostname(rawHostname: String): Boolean {
        val host = rawHostname.trim().lowercase().removePrefix("[").removeSuffix("]").trimEnd('.')
        if (host.isEmpty()) return true
        if (host == "localhost" || host.endsWith(".localhost") || host == "0.0.0.0" || host == "::" || host == "::1") {
            return true
        }
        if (Regex("^(?:0|10|127)\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$").matches(host)) return true
        if (Regex("^192\\.168\\.\\d{1,3}\\.\\d{1,3}$").matches(host)) return true
        if (Regex("^169\\.254\\.\\d{1,3}\\.\\d{1,3}$").matches(host)) return true
        if (Regex("^172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}$").matches(host)) return true
        if (host.startsWith("fe80:") || (host.contains(':') && (host.startsWith("fc") || host.startsWith("fd")))) {
            return true
        }
        if (host.startsWith("::ffff:")) {
            val mapped = host.removePrefix("::ffff:")
            if (mapped.contains('.')) return isDisallowedHostname(mapped)
            val hex = Regex("^([0-9a-f]{1,4}):([0-9a-f]{1,4})$").find(mapped)
            if (hex != null) {
                val hi = hex.groupValues[1].toInt(16)
                val lo = hex.groupValues[2].toInt(16)
                val dotted = "${(hi shr 8) and 0xff}.${hi and 0xff}.${(lo shr 8) and 0xff}.${lo and 0xff}"
                return isDisallowedHostname(dotted)
            }
        }
        return false
    }

    fun hostMatchesSuffixes(hostname: String, suffixes: List<String>): Boolean {
        val host = hostname.trim().lowercase().trimEnd('.')
        if (host.isEmpty()) return false
        return suffixes.any { raw ->
            val suffix = raw.trim().lowercase().trimEnd('.')
            if (suffix.isEmpty()) return@any false
            val bare = suffix.removePrefix(".")
            val dotted = if (suffix.startsWith(".")) suffix else ".$suffix"
            host == bare || host.endsWith(dotted)
        }
    }

    data class DownloadUrlResult(val url: String, val forwardCredential: Boolean)

    fun validateDownloadUrl(
        rawUrl: String,
        panLabel: String,
        allowedHostSuffixes: List<String>,
        credentialHostSuffixes: List<String> = emptyList(),
        allowCleartextTestHosts: Boolean = false
    ): DownloadUrlResult {
        if (rawUrl.isBlank() || CONTROL_CHARS.containsMatchIn(rawUrl)) {
            throw DriverError(DriverErrorCode.UNKNOWN, "$panLabel 返回的下载直链格式无效", retryable = false)
        }
        val uri = try {
            URI(rawUrl.trim())
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "$panLabel 返回的下载直链格式无效", retryable = false)
        }
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase()
        if (host.isNullOrBlank() || (scheme != "https" && !(allowCleartextTestHosts && scheme == "http"))) {
            throw DriverError(DriverErrorCode.UNKNOWN, "$panLabel 返回的下载直链格式无效", retryable = false)
        }
        if (uri.userInfo != null) {
            throw DriverError(DriverErrorCode.UNKNOWN, "$panLabel 返回的下载直链包含非法凭据", retryable = false)
        }
        if (!allowCleartextTestHosts && isDisallowedHostname(host)) {
            throw DriverError(DriverErrorCode.UNKNOWN, "$panLabel 返回的下载直链指向受限制的内网或本地地址", retryable = false)
        }
        if (!hostMatchesSuffixes(host, allowedHostSuffixes)) {
            throw DriverError(DriverErrorCode.UNKNOWN, "$panLabel 返回的下载直链域名不受信任", retryable = false)
        }
        val forward = credentialHostSuffixes.isNotEmpty() && hostMatchesSuffixes(host, credentialHostSuffixes)
        return DownloadUrlResult(uri.toASCIIString(), forward)
    }

    fun normalizeDrivePath(rawPath: String?, panLabel: String): String {
        val input = rawPath?.trim().orEmpty()
        if (input.isEmpty() || input == "/") return "/"
        if (CONTROL_CHARS.containsMatchIn(input) || input.contains('\\')) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "$panLabel 目录路径不合法", retryable = false)
        }
        val withLeading = if (input.startsWith("/")) input else "/$input"
        val segments = mutableListOf<String>()
        for (segment in withLeading.split('/')) {
            if (segment.isEmpty() || segment == ".") continue
            if (segment == "..") {
                throw DriverError(DriverErrorCode.INVALID_INPUT, "$panLabel 目录路径不合法", retryable = false)
            }
            segments.add(segment)
        }
        return if (segments.isEmpty()) "/" else "/" + segments.joinToString("/")
    }
}
