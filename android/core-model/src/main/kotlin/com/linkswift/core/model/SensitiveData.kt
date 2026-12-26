package com.linkswift.core.model

import java.net.URI

/**
 * Single scrubbing utility used before persisting portable config and before writing
 * diagnostic logs. It never exposes Cookie / Token / WebDAV password values.
 */
object SensitiveData {
    private val SENSITIVE_QUERY_PARAMS = setOf(
        "access_token", "token", "stoken", "bduss", "sig", "sign", "signature", "auth",
        "authorization", "st", "sessionid", "session", "refresh_token", "id_token",
        "api_key", "apikey", "key", "secret", "password", "pwd", "passcode", "cookie",
        "auth_key", "src_auth_key", "x-amz-signature", "x-amz-security-token",
        "x-amz-credential", "x-oss-signature", "x-oss-security-token", "x-oss-access-key-id",
        "x-oss-credential", "x-goog-signature", "x-cos-signature", "x-cos-security-token",
        "q-signature"
    )
    private val SENSITIVE_PARAM_PREFIXES = listOf("x-oss-", "x-cos-", "x-amz-", "x-goog-")
    private val SENSITIVE_HEADER_KEYS = setOf(
        "authorization", "proxy-authorization", "cookie", "set-cookie", "x-auth-token",
        "x-api-key", "x-captcha-token", "accesstoken", "access_token", "refresh_token",
        "loginuuid", "mcloud-sign", "signature"
    )
    private val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")
    private val URL_IN_TEXT = Regex("(?i)https?://[^\\s\"'<>]+")
    private val HEADER_ASSIGNMENT = Regex(
        "(?i)\\b(cookie|set-cookie|authorization|proxy-authorization|x-auth-token|x-api-key|__puus|__pus|bduss|stoken|access_token|refresh_token)\\b\\s*[:=]\\s*([^\\s;,]+)"
    )
    private val AUTH_HEADER_ASSIGNMENT = Regex(
        "(?i)\\b(authorization|proxy-authorization)\\b\\s*[:=]\\s*(?:bearer|basic)?\\s*[^\\s;,]+"
    )
    private val COOKIE_HEADER_ASSIGNMENT = Regex(
        "(?i)\\b(cookie|set-cookie)\\b\\s*[:=]\\s*[^\\r\\n]+"
    )
    private val QUERY_ASSIGNMENT = Regex(
        "(?i)([?&](?:access_token|token|sig|sign|auth|st|pwd|passcode|password|secret|key)=)([^&#\\s]+)"
    )
    private val USER_INFO = Regex("(?i)(https?://)[^/@\\s]+@")

    fun isSensitiveParamKey(key: String): Boolean {
        val lower = key.lowercase()
        return lower in SENSITIVE_QUERY_PARAMS ||
            SENSITIVE_PARAM_PREFIXES.any { lower.startsWith(it) } ||
            lower.endsWith("_token") || lower.endsWith("-token") ||
            lower.endsWith("_auth_key") || lower.endsWith("-auth-key")
    }

    private fun scrubRawQuery(rawQuery: String?): String? {
        if (rawQuery.isNullOrEmpty()) return rawQuery
        val kept = rawQuery.split('&').filter { pair ->
            val key = pair.substringBefore('=', pair)
            val decodedKey = percentDecode(key)
            !isSensitiveParamKey(decodedKey)
        }
        return kept.takeIf { it.isNotEmpty() }?.joinToString("&")
    }

    private fun scrubFragment(rawFragment: String?): String? {
        if (rawFragment.isNullOrEmpty()) return rawFragment
        val q = rawFragment.indexOf('?')
        return if (q >= 0) {
            val prefix = rawFragment.substring(0, q)
            val scrubbed = scrubRawQuery(rawFragment.substring(q + 1))
            if (scrubbed.isNullOrEmpty()) prefix else "$prefix?$scrubbed"
        } else if (rawFragment.contains('=')) {
            scrubRawQuery(rawFragment).orEmpty()
        } else {
            rawFragment
        }
    }

    private fun percentDecode(value: String): String = try {
        java.net.URLDecoder.decode(value.replace("+", "%2B"), Charsets.UTF_8.name())
    } catch (_: Exception) {
        value
    }

    /** Removes embedded credentials and sensitive query/hash parameters from a URL. */
    fun scrubUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return ""
        val filtered = try {
            val uri = URI(trimmed)
            val scheme = uri.scheme?.lowercase()
            if (scheme == "http" || scheme == "https") {
                val host = uri.host ?: return scrubFallback(trimmed)
                val port = if (uri.port >= 0) ":${uri.port}" else ""
                val path = uri.rawPath.orEmpty()
                val query = scrubRawQuery(uri.rawQuery)
                val fragment = scrubFragment(uri.rawFragment)
                buildString {
                    append(scheme).append("://").append(host).append(port).append(path)
                    if (!query.isNullOrEmpty()) append('?').append(query)
                    if (!fragment.isNullOrEmpty()) append('#').append(fragment)
                }
            } else {
                scrubFallback(trimmed)
            }
        } catch (_: Exception) {
            scrubFallback(trimmed)
        }
        return filtered
    }

    /** Returns null for non-http(s) URLs, control characters, or embedded credentials. */
    fun stripSensitiveQueryParams(rawUrl: String): String? {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty() || CONTROL_CHARS.containsMatchIn(trimmed)) return null
        if (USER_INFO.containsMatchIn(trimmed)) return null
        return try {
            val uri = URI(trimmed)
            val scheme = uri.scheme?.lowercase()
            if (scheme != "http" && scheme != "https") return null
            if (uri.host.isNullOrBlank()) return null
            if (uri.userInfo != null) return null
            val port = if (uri.port >= 0) ":${uri.port}" else ""
            val path = uri.rawPath.orEmpty()
            val query = scrubRawQuery(uri.rawQuery)
            val fragment = scrubFragment(uri.rawFragment)
            buildString {
                append(scheme).append("://").append(uri.host).append(port).append(path)
                if (!query.isNullOrEmpty()) append('?').append(query)
                if (!fragment.isNullOrEmpty()) append('#').append(fragment)
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun scrubFallback(raw: String): String {
        var out = USER_INFO.replace(raw, "$1")
        out = QUERY_ASSIGNMENT.replace(out, "$1***")
        return out
    }

    fun redactHeaders(headers: Map<String, String>): Map<String, String> =
        headers.mapValues { (key, value) ->
            if (key.lowercase() in SENSITIVE_HEADER_KEYS) "***" else redactText(value)
        }

    /** Scrubs a diagnostic log line: URLs, sensitive query params and header assignments. */
    fun redactForLog(message: String): String {
        var out = URL_IN_TEXT.replace(message) { match ->
            val raw = match.value.trimEnd('.', ',', ';', ')', ']', '}')
            val suffix = match.value.substring(raw.length)
            scrubUrl(raw) + suffix
        }
        out = AUTH_HEADER_ASSIGNMENT.replace(out, "$1=***")
        out = COOKIE_HEADER_ASSIGNMENT.replace(out, "$1=***")
        out = HEADER_ASSIGNMENT.replace(out, "$1=***")
        out = QUERY_ASSIGNMENT.replace(out, "$1***")
        out = USER_INFO.replace(out, "$1")
        return out
    }

    fun redactText(text: String): String {
        if (text.startsWith("http://", ignoreCase = true) || text.startsWith("https://", ignoreCase = true)) {
            return scrubUrl(text)
        }
        return redactForLog(text)
    }
}
