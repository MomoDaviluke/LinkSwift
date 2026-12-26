package com.linkswift.app.auth

import com.linkswift.core.model.PanAccelerationPolicies
import com.linkswift.core.model.PanId
import java.net.URI

/** Whether every required cookie or any one of them satisfies login for a pan. */
enum class CookieMatchMode {
    ALL,
    ANY
}

/**
 * Declarative description of one pan's one-shot WebView login session: where to
 * load, which User-Agents to use, which cookie domain the captured header is
 * imported under, and which login cookies prove the session is authenticated.
 */
data class PanAuthSpec(
    val panId: PanId,
    val displayName: String,
    val loginUrl: String,
    val desktopUserAgent: String,
    val mobileUserAgent: String,
    val cookieDomain: String,
    val cookieDomains: List<String>,
    val cookieUrls: List<String>,
    val requiredCookieNames: List<String>,
    val cookieMatchMode: CookieMatchMode = CookieMatchMode.ALL
) {
    fun userAgent(useDesktop: Boolean): String =
        if (useDesktop) desktopUserAgent else mobileUserAgent

    fun hasLoginCookie(rawCookieHeader: String?): Boolean =
        PanAuthCookieRules.hasLoginCookie(this, rawCookieHeader)

    fun hasCompleteLoginCookie(rawCookieHeader: String?): Boolean =
        PanAuthCookieRules.isLoginSatisfied(this, rawCookieHeader)

    fun matchedLoginCookies(rawCookieHeader: String?): Set<String> =
        PanAuthCookieRules.matchedLoginCookies(this, rawCookieHeader)

    fun requirementLabel(): String =
        if (cookieMatchMode == CookieMatchMode.ANY) {
            requiredCookieNames.joinToString(" 或 ")
        } else {
            requiredCookieNames.joinToString(" / ")
        }
}

/**
 * Pure-Kotlin cookie header rules shared by the WebView bridge and unit tests.
 * No Cookie value is ever logged or embedded in an error message.
 */
object PanAuthCookieRules {
    const val MAX_COOKIE_HEADER_LENGTH = 128 * 1024
    private const val MAX_COOKIE_NAME_LENGTH = 256

    private val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")
    private const val INVALID_NAME_CHARS = "=;, \t"

    fun containsControlChars(value: String): Boolean = CONTROL_CHARS.containsMatchIn(value)

    fun isValidCookieName(name: String): Boolean =
        name.isNotEmpty() &&
            name.length <= MAX_COOKIE_NAME_LENGTH &&
            !containsControlChars(name) &&
            name.none { it in INVALID_NAME_CHARS }

    /** Parses a raw `Cookie` header into safe name/value pairs (last duplicate wins). */
    fun parseCookieHeader(rawHeader: String?): LinkedHashMap<String, String> {
        val result = LinkedHashMap<String, String>()
        if (rawHeader.isNullOrBlank() || rawHeader.length > MAX_COOKIE_HEADER_LENGTH) return result
        for (part in rawHeader.split(';')) {
            val pair = part.trim()
            if (pair.isEmpty() || pair.startsWith("$")) continue
            val eq = pair.indexOf('=')
            if (eq <= 0) continue
            val name = pair.substring(0, eq).trim()
            val value = pair.substring(eq + 1).trim()
            if (name.isEmpty() || value.isEmpty()) continue
            if (!isValidCookieName(name) || containsControlChars(value)) continue
            result[name] = value
        }
        return result
    }

    fun formatCookieHeader(cookies: Map<String, String>): String {
        if (cookies.isEmpty()) return ""
        val out = StringBuilder()
        for ((name, value) in cookies) {
            if (!isValidCookieName(name) || value.isEmpty() || containsControlChars(value)) continue
            val piece = "$name=$value"
            val extra = if (out.isEmpty()) piece.length else piece.length + 2
            if (out.length + extra > MAX_COOKIE_HEADER_LENGTH) break
            if (out.isNotEmpty()) out.append("; ")
            out.append(piece)
        }
        return out.toString()
    }

    /** Returns a normalized safe header, or null when nothing valid remains. */
    fun normalizeCookieHeader(rawHeader: String?): String? =
        formatCookieHeader(parseCookieHeader(rawHeader)).takeIf { it.isNotEmpty() }

    fun mergeCookieHeaders(headers: List<String?>): String {
        val merged = LinkedHashMap<String, String>()
        for (header in headers) {
            merged.putAll(parseCookieHeader(header))
        }
        return formatCookieHeader(merged)
    }

    fun matchedLoginCookies(requiredNames: List<String>, rawHeader: String?): Set<String> {
        if (requiredNames.isEmpty()) return emptySet()
        val cookies = parseCookieHeader(rawHeader)
        val matched = linkedSetOf<String>()
        for (name in requiredNames) {
            val value = cookies.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
            if (!value.isNullOrBlank()) matched.add(name)
        }
        return matched
    }

    fun matchedLoginCookies(spec: PanAuthSpec, rawHeader: String?): Set<String> =
        matchedLoginCookies(spec.requiredCookieNames, rawHeader)

    /** True when at least one key login cookie is present with a non-blank value. */
    fun hasLoginCookie(spec: PanAuthSpec, rawHeader: String?): Boolean =
        matchedLoginCookies(spec, rawHeader).isNotEmpty()

    /** True when every key login cookie for the pan is present. */
    fun hasAllRequiredCookies(spec: PanAuthSpec, rawHeader: String?): Boolean {
        if (spec.requiredCookieNames.isEmpty()) return false
        return matchedLoginCookies(spec, rawHeader).size == spec.requiredCookieNames.size
    }

    /** Unified login gate honoring the spec's ALL/ANY cookie match mode. */
    fun isLoginSatisfied(spec: PanAuthSpec, rawHeader: String?): Boolean {
        if (spec.requiredCookieNames.isEmpty()) return false
        return when (spec.cookieMatchMode) {
            CookieMatchMode.ALL -> hasAllRequiredCookies(spec, rawHeader)
            CookieMatchMode.ANY -> hasLoginCookie(spec, rawHeader)
        }
    }

    fun missingRequiredCookies(spec: PanAuthSpec, rawHeader: String?): Set<String> {
        val matched = matchedLoginCookies(spec, rawHeader)
        return spec.requiredCookieNames.filterNot { it in matched }.toCollection(linkedSetOf())
    }

    fun hostMatchesDomains(host: String?, domains: List<String>): Boolean {
        val normalizedHost = host?.trim()?.lowercase()?.trimEnd('.') ?: return false
        if (normalizedHost.isEmpty()) return false
        return domains.any { rawDomain ->
            val domain = rawDomain.trim().lowercase().trimStart('.').trimEnd('.')
            if (domain.isEmpty()) return@any false
            normalizedHost == domain || normalizedHost.endsWith(".$domain")
        }
    }

    /** Only URLs served by the pan's own cookie domains may contribute cookies. */
    fun isTargetCookieUrl(spec: PanAuthSpec, rawUrl: String?): Boolean {
        val trimmed = rawUrl?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed.length > 4096 || containsControlChars(trimmed)) return false
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return false
        if (uri.userInfo != null) return false
        return hostMatchesDomains(uri.host, spec.cookieDomains)
    }

    /** Builds the de-duplicated list of URLs whose CookieManager cookies are captured. */
    fun collectCookieUrls(spec: PanAuthSpec, currentUrl: String? = null): List<String> {
        val urls = linkedSetOf<String>()
        for (url in spec.cookieUrls) {
            if (isTargetCookieUrl(spec, url)) urls.add(url)
        }
        if (!currentUrl.isNullOrBlank() && isTargetCookieUrl(spec, currentUrl)) {
            urls.add(currentUrl.trim())
        }
        return urls.toList()
    }
}

/** Cookie-authenticated pans that support one-shot WebView login. */
object PanAuthSpecs {
    const val DESKTOP_USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
            "Chrome/130.0.0.0 Safari/537.36"
    const val MOBILE_USER_AGENT =
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) " +
            "Chrome/130.0.0.0 Mobile Safari/537.36"

    val QUARK: PanAuthSpec = PanAuthSpec(
        panId = PanId.QUARK,
        displayName = PanId.QUARK.displayName,
        loginUrl = "https://pan.quark.cn/",
        desktopUserAgent = PanAccelerationPolicies.QUARK_DOWNLOAD_UA,
        mobileUserAgent = MOBILE_USER_AGENT,
        cookieDomain = "quark.cn",
        cookieDomains = listOf("quark.cn"),
        cookieUrls = listOf(
            "https://pan.quark.cn/",
            "https://drive-pc.quark.cn/",
            "https://quark.cn/"
        ),
        requiredCookieNames = listOf("__puus")
    )

    val BAIDU: PanAuthSpec = PanAuthSpec(
        panId = PanId.BAIDU,
        displayName = PanId.BAIDU.displayName,
        loginUrl = "https://pan.baidu.com/",
        desktopUserAgent = DESKTOP_USER_AGENT,
        mobileUserAgent = MOBILE_USER_AGENT,
        cookieDomain = "baidu.com",
        cookieDomains = listOf("baidu.com"),
        cookieUrls = listOf(
            "https://pan.baidu.com/",
            "https://passport.baidu.com/",
            "https://baidu.com/"
        ),
        requiredCookieNames = listOf("BDUSS", "STOKEN")
    )

    val UC: PanAuthSpec = PanAuthSpec(
        panId = PanId.UC,
        displayName = PanId.UC.displayName,
        loginUrl = "https://drive.uc.cn/",
        desktopUserAgent = PanAccelerationPolicies.UC_DOWNLOAD_UA,
        mobileUserAgent = MOBILE_USER_AGENT,
        cookieDomain = "uc.cn",
        cookieDomains = listOf("uc.cn"),
        cookieUrls = listOf(
            "https://drive.uc.cn/",
            "https://pc-api.uc.cn/",
            "https://fast.uc.cn/",
            "https://uc.cn/"
        ),
        requiredCookieNames = listOf("__puus")
    )

    val TCLOUD: PanAuthSpec = PanAuthSpec(
        panId = PanId.TCLOUD,
        displayName = PanId.TCLOUD.displayName,
        loginUrl = "https://cloud.189.cn/web/login.html",
        desktopUserAgent = DESKTOP_USER_AGENT,
        mobileUserAgent = MOBILE_USER_AGENT,
        cookieDomain = "189.cn",
        cookieDomains = listOf("189.cn"),
        cookieUrls = listOf(
            "https://cloud.189.cn/",
            "https://cloud.189.cn/web/login.html",
            "https://api.cloud.189.cn/",
            "https://e.189.cn/",
            "https://open.e.189.cn/",
            "https://189.cn/"
        ),
        requiredCookieNames = listOf("COOKIE_LOGIN_USER", "SSON"),
        cookieMatchMode = CookieMatchMode.ANY
    )

    val MCLOUD: PanAuthSpec = PanAuthSpec(
        panId = PanId.MCLOUD,
        displayName = PanId.MCLOUD.displayName,
        loginUrl = "https://yun.139.com/",
        desktopUserAgent = DESKTOP_USER_AGENT,
        mobileUserAgent = MOBILE_USER_AGENT,
        cookieDomain = "139.com",
        cookieDomains = listOf("139.com"),
        cookieUrls = listOf(
            "https://yun.139.com/",
            "https://caiyun.139.com/",
            "https://personal-kd-njs.yun.139.com/",
            "https://139.com/"
        ),
        requiredCookieNames = listOf("authorization")
    )

    val ALL: List<PanAuthSpec> = listOf(QUARK, BAIDU, UC, TCLOUD, MCLOUD)
    val supportedPanIds: List<PanId> = ALL.map { it.panId }

    fun forPan(panId: PanId): PanAuthSpec? = ALL.firstOrNull { it.panId == panId }

    fun requireSpec(panId: PanId): PanAuthSpec =
        forPan(panId) ?: throw IllegalArgumentException("该网盘暂不支持一键登录：${panId.name}")

    fun isSupported(panId: PanId): Boolean = forPan(panId) != null

    fun desktopUaFor(panId: PanId): String? = forPan(panId)?.desktopUserAgent

    fun mobileUaFor(panId: PanId): String? = forPan(panId)?.mobileUserAgent

    fun loginUrlFor(panId: PanId): String? = forPan(panId)?.loginUrl

    fun cookieDomainFor(panId: PanId): String? = forPan(panId)?.cookieDomain
}
