package com.linkswift.core.driver

import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import java.net.URI

object UrlGuard {
    val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")

    fun isDisallowedHostname(rawHostname: String): Boolean =
        com.linkswift.core.model.PublicAddress.blocked(rawHostname)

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
