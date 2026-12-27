package com.linkswift.core.driver

import com.linkswift.core.model.AuthKind
import com.linkswift.core.model.DownloadLinkResult
import com.linkswift.core.model.DriveCapabilities
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriveListPage
import com.linkswift.core.model.DriverAuthStatus
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanDriver
import com.linkswift.core.model.PanId
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URI
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * 蓝奏云选项。桌面端蓝奏云不支持账号目录列举，仅提供原生分享页解析；
 * `allowedShareHostSuffixes` 仅用于让离线 MockWebServer 测试主机通过分享域名校验，
 * 生产环境保持为空并严格匹配 `lanzou*.com` / `lanzou.cn` / `lanzn.com` / `lanzv.com` / `woozooo.com`。
 */
class LanzouDriverOptions(
    val httpClient: OkHttpClient = OkHttpClient(),
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedShareHostSuffixes: List<String> = emptyList(),
    val now: () -> Long = System::currentTimeMillis
) {
    companion object {
        const val LANZOU_USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"
        const val LANZOU_ACCEPT_LANGUAGE = "zh-CN,zh;q=0.9"
        const val CACHE_TTL_MS = 5 * 60 * 1000L
        const val MAX_CACHE_ENTRIES = 256
    }
}

/**
 * 蓝奏云驱动，逐项对齐桌面端 `desktop/src/main/drivers/lanzou-driver.ts` 与
 * `desktop/src/main/pan/lanzou-resolver.ts`：
 * - `capabilities.shareResolve = true`，提供公开挂起方法
 *   [resolveShareLink] 解析无密码（`<iframe src="/fn?...">`）与有密码（`ajaxm.php`）单文件分享页。
 * - 支持 `lanzou*.com` / `lanzou.cn` / `lanzn.com` / `lanzv.com` / `woozooo.com` 多域名。
 * - 分享页文件夹（`filemoreajax.php`）在当前单链接结果模型下返回 UNSUPPORTED。
 */
class LanzouDriver(private val options: LanzouDriverOptions = LanzouDriverOptions()) : PanDriver {
    override val id: String = "lanzou"
    override val panId: PanId = PanId.LANZOU
    override val displayName: String = "蓝奏云"
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = false,
        search = false,
        directDownload = true,
        shareResolve = true,
        authKind = AuthKind.NONE
    )

    private data class CachedLanzouEntry(
        val downloadUrl: String? = null,
        val filename: String? = null,
        val headers: Map<String, String> = emptyMap(),
        val password: String? = null,
        val expiresAt: Long = 0L
    )

    private data class ResolvedShareFile(
        val url: String,
        val filename: String,
        val headers: Map<String, String>
    )

    private data class PageResponse(
        val status: Int,
        val finalUrl: String,
        val origin: String,
        val body: String
    )

    private val client: OkHttpClient = options.httpClient.newBuilder()
        .apply {
            if (!options.allowCleartextTestHosts) dns(object : okhttp3.Dns {
                override fun lookup(hostname: String) =
                    com.linkswift.core.model.PublicAddress.checked(options.httpClient.dns.lookup(hostname))
            })
        }
        .apply { if (options.timeoutMs > 0L) callTimeout(options.timeoutMs, TimeUnit.MILLISECONDS) }
        .build()
    private val noRedirectClient: OkHttpClient = client.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()
    private val cache = object : LinkedHashMap<String, CachedLanzouEntry>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CachedLanzouEntry>?): Boolean =
            size > LanzouDriverOptions.MAX_CACHE_ENTRIES
    }

    override suspend fun checkAuth(): DriverAuthStatus =
        DriverAuthStatus(true, "支持粘贴分享链接原生解析")

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        // Desktop lanzou driver has no account-side directory listing.
        throw DriverError(
            DriverErrorCode.UNSUPPORTED,
            "蓝奏云请通过分享链接解析文件列表",
            retryable = false
        )
    }

    /**
     * 原生解析蓝奏云单文件分享链接，返回可直接用于传输的直链与请求头。
     * [password] 为空时解析无密码分享页；需要密码但未提供或密码错误时抛出
     * `DriverError(AUTH_EXPIRED, ...)`；链接失效抛出 `NOT_FOUND`；限流抛出 `RATE_LIMITED`。
     */
    suspend fun resolveShareLink(shareUrl: String, password: String? = null): DownloadLinkResult {
        val validatedShare = validateShareUrl(shareUrl)
        val trimmedPassword = password?.trim().orEmpty()
        val resolved = resolveSingleFile(validatedShare, trimmedPassword)
        val safeUrl = validateDirectDownloadUrl(resolved.url)
        val headers = resolved.headers.ifEmpty { defaultDownloadHeaders(originOf(validatedShare)) }
        putCache(
            validatedShare,
            CachedLanzouEntry(
                downloadUrl = safeUrl,
                filename = resolved.filename,
                headers = headers,
                password = trimmedPassword.ifEmpty { null },
                expiresAt = options.now() + LanzouDriverOptions.CACHE_TTL_MS
            )
        )
        return DownloadLinkResult(
            url = safeUrl,
            fileName = resolved.filename.trim().ifEmpty { "download" },
            headers = headers,
            recommendedThreads = PanId.LANZOU.defaultThreads
        )
    }

    override suspend fun resolveDownload(entry: DriveEntry): DownloadLinkResult {
        if (entry.isDir) {
            throw DriverError(
                DriverErrorCode.UNSUPPORTED,
                "不支持直接下载文件夹，请进入文件夹选择文件",
                retryable = false
            )
        }
        val shareUrl = validateShareUrl(entry.path.ifBlank { entry.id })
        val cached = getCache(shareUrl)
        if (cached?.downloadUrl != null) {
            val safeUrl = validateDirectDownloadUrl(cached.downloadUrl)
            val fileName = entry.name.trim()
                .ifEmpty { cached.filename?.trim().orEmpty() }
                .ifEmpty { "download" }
            val headers = cached.headers.ifEmpty { defaultDownloadHeaders(originOf(shareUrl)) }
            return DownloadLinkResult(
                url = safeUrl,
                fileName = fileName,
                sizeBytes = entry.sizeBytes.takeIf { it > 0L },
                headers = headers,
                recommendedThreads = PanId.LANZOU.defaultThreads
            )
        }
        val result = resolveShareLink(shareUrl, cached?.password)
        return result.copy(
            fileName = entry.name.trim().ifEmpty { result.fileName }.ifEmpty { "download" },
            sizeBytes = result.sizeBytes ?: entry.sizeBytes.takeIf { it > 0L }
        )
    }

    private suspend fun resolveSingleFile(shareUrl: String, password: String): ResolvedShareFile {
        val origin = originOf(shareUrl)
        val page = fetchPage(shareUrl, mapOf("Referer" to "$origin/"))
        ensurePageStatus(page.status, "蓝奏云页面加载失败")
        val effectiveOrigin = page.origin
        if (isWafChallengePage(page.body)) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云触发人机校验，请稍后重试", retryable = true)
        }
        val cleanHtml = stripHtmlComments(page.body)
        val cleanJs = stripJsComments(cleanHtml)
        val title = extractPageTitle(cleanHtml)
        if (EXPIRED_PAGE_RE.containsMatchIn(cleanHtml)) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "蓝奏云文件已取消分享或不存在", retryable = false)
        }
        if (FOLDER_AJAX_RE.containsMatchIn(cleanJs)) {
            throw DriverError(
                DriverErrorCode.UNSUPPORTED,
                "蓝奏云文件夹分享链接暂不支持，请使用单文件分享链接",
                retryable = false
            )
        }
        val isPasswordFile = PASSWORD_HINT_RE.containsMatchIn(cleanHtml) && AJAXM_RE.containsMatchIn(cleanJs)
        if (isPasswordFile) {
            if (password.isEmpty()) {
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "该蓝奏云文件需要提取密码", retryable = false)
            }
            return resolveAjaxFile(
                cleanJs = cleanJs,
                origin = effectiveOrigin,
                referer = page.finalUrl,
                fallbackTitle = title,
                password = password,
                isPassword = true
            )
        }
        val iframeMatch = IFRAME_RE.find(cleanHtml)
        if (iframeMatch != null) {
            val rawSrc = decodeHtmlEntities(iframeMatch.groupValues[1])
            val iframeUrl = resolveUrl(effectiveOrigin, rawSrc)
                ?: throw DriverError(
                    DriverErrorCode.UNKNOWN,
                    "未能识别该蓝奏云分享页面结构，请确认分享链接有效后在网盘台重新解析",
                    retryable = false
                )
            val iframePage = fetchPage(iframeUrl, mapOf("Referer" to page.finalUrl))
            ensurePageStatus(iframePage.status, "蓝奏云下载页加载失败")
            if (isWafChallengePage(iframePage.body)) {
                throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云触发人机校验，请稍后重试", retryable = true)
            }
            val iframeJs = stripJsComments(stripHtmlComments(iframePage.body))
            return resolveAjaxFile(
                cleanJs = iframeJs,
                origin = effectiveOrigin,
                referer = iframeUrl,
                fallbackTitle = title,
                password = null,
                isPassword = false
            )
        }
        throw DriverError(
            DriverErrorCode.UNKNOWN,
            "未能识别该蓝奏云分享页面结构，请确认分享链接有效后在网盘台重新解析",
            retryable = false
        )
    }

    private suspend fun resolveAjaxFile(
        cleanJs: String,
        origin: String,
        referer: String,
        fallbackTitle: String,
        password: String?,
        isPassword: Boolean
    ): ResolvedShareFile {
        val ajaxPath = findAjaxPath(cleanJs, "ajaxm.php") ?: "/ajaxm.php"
        val vars = extractJsVars(cleanJs)
        val dataFields = extractAjaxDataFields(cleanJs, vars, AJAXM_RE)
        if (dataFields["action"].isNullOrEmpty()) dataFields["action"] = "downprocess"
        if (dataFields["sign"].isNullOrEmpty()) {
            val signMatch = SIGN_FALLBACK_RE.find(cleanJs)
            if (signMatch != null) {
                dataFields["sign"] = resolveJsToken(signMatch.groupValues[1], vars)
            }
        }
        if (dataFields["sign"].isNullOrEmpty()) {
            throw DriverError(
                DriverErrorCode.UNKNOWN,
                if (isPassword) "未能提取蓝奏云密码验证参数" else "未能提取蓝奏云下载签名参数",
                retryable = false
            )
        }
        if (isPassword) {
            dataFields["p"] = password.orEmpty()
        }
        val ajaxUrl = resolveUrl("$origin/", ajaxPath) ?: (origin.trimEnd('/') + "/" + ajaxPath.trimStart('/'))
        val formBody = dataFields.entries.joinToString("&") { (key, value) ->
            "${encodeForm(key)}=${encodeForm(value)}"
        }
        val ajaxPage = fetchPostForm(
            ajaxUrl,
            formBody,
            mapOf(
                "Content-Type" to "application/x-www-form-urlencoded; charset=UTF-8",
                "X-Requested-With" to "XMLHttpRequest",
                "Origin" to origin,
                "Referer" to referer
            )
        )
        ensurePageStatus(ajaxPage.status, "蓝奏云直链解析失败")
        val json = parseJsonObject(ajaxPage.body)
        val zt = json?.get("zt")?.let { element ->
            val primitive = element as? JsonPrimitive
            if (primitive == null || primitive is JsonNull) null else primitive.content.trim().toLongOrNull()
        }
        val dom = json.string("dom")?.trim().orEmpty()
        val urlPart = json.string("url")?.trim().orEmpty()
        if (json == null || zt != 1L || dom.isEmpty() || urlPart.isEmpty()) {
            val fallback = if (isPassword) "蓝奏云密码不正确或已失效" else "解析蓝奏云直链失败"
            val reason = json.string("inf")?.trim().orEmpty().ifEmpty { fallback }
            throw mapUpstreamFailure(reason, "蓝奏云文件直链解析失败")
        }
        val inf = json.string("inf")?.trim().orEmpty().ifEmpty { fallbackTitle }
        val intermediateUrl = dom.trimEnd('/') + "/file/" + urlPart.trimStart('/')
        return followIntermediateDownload(intermediateUrl, origin, inf)
    }

    private suspend fun followIntermediateDownload(
        intermediateUrl: String,
        origin: String,
        filename: String
    ): ResolvedShareFile {
        val safeIntermediateUrl = validateDirectDownloadUrl(intermediateUrl)
        val headers = linkedMapOf(
            "User-Agent" to LanzouDriverOptions.LANZOU_USER_AGENT,
            "Accept-Language" to LanzouDriverOptions.LANZOU_ACCEPT_LANGUAGE,
            "Referer" to "$origin/"
        )
        val request = buildRequest(safeIntermediateUrl, "GET", headers, null)
        val response = try {
            noRedirectClient.newCall(request).awaitDriverResponse()
        } catch (e: CancellationException) {
            throw e
        } catch (e: IOException) {
            throw driverNetworkError(displayName, e)
        }
        response.use { resp ->
            val status = resp.code
            val location = resp.header("Location")?.trim().orEmpty()
            if (status in REDIRECT_STATUSES && location.isNotEmpty()) {
                val resolved = resolveUrl(safeIntermediateUrl, location)
                    ?: throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云返回的下载地址协议不受支持", retryable = false)
                val resolvedUrl = resolved.toHttpUrlOrNull()
                    ?: throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云返回的下载地址协议不受支持", retryable = false)
                val scheme = resolvedUrl.scheme
                if (scheme != "https" && !(scheme == "http" && isCleartextTestHost(resolvedUrl.host))) {
                    throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云返回的下载地址协议不受支持", retryable = false)
                }
                return ResolvedShareFile(validateDirectDownloadUrl(resolved), filename, headers)
            }
            if (status in 200..299) {
                return ResolvedShareFile(safeIntermediateUrl, filename, headers)
            }
            ensurePageStatus(status, "蓝奏云直链跳转失败")
            throw DriverError(
                DriverErrorCode.UNKNOWN,
                "蓝奏云直链跳转失败（HTTP $status）",
                retryable = false
            )
        }
    }

    private suspend fun fetchPage(url: String, extraHeaders: Map<String, String>): PageResponse {
        val headers = linkedMapOf(
            "User-Agent" to LanzouDriverOptions.LANZOU_USER_AGENT,
            "Accept-Language" to LanzouDriverOptions.LANZOU_ACCEPT_LANGUAGE,
            "Accept" to "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
        )
        headers.putAll(extraHeaders)
        return executePageRequest("GET", url, headers, null)
    }

    private suspend fun fetchPostForm(
        url: String,
        formBody: String,
        extraHeaders: Map<String, String>
    ): PageResponse {
        val headers = linkedMapOf(
            "User-Agent" to LanzouDriverOptions.LANZOU_USER_AGENT,
            "Accept-Language" to LanzouDriverOptions.LANZOU_ACCEPT_LANGUAGE
        )
        headers.putAll(extraHeaders)
        return executePageRequest("POST", url, headers, formBody)
    }

    private suspend fun executePageRequest(
        method: String,
        initialUrl: String,
        headers: Map<String, String>,
        body: String?
    ): PageResponse {
        var currentUrl = initialUrl
        var currentMethod = method
        var currentBody = body
        var hop = 0
        while (true) {
            val validatedUrl = validatePageUrl(currentUrl)
            val request = buildRequest(validatedUrl, currentMethod, headers, currentBody)
            val response = try {
                noRedirectClient.newCall(request).awaitDriverResponse()
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                throw driverNetworkError(displayName, e)
            }
            var redirectUrl: String? = null
            val result = response.use { resp ->
                val status = resp.code
                val location = resp.header("Location")?.trim().orEmpty()
                if (status in REDIRECT_STATUSES && location.isNotEmpty()) {
                    if (hop >= MAX_REDIRECT_HOPS) {
                        throw DriverError(
                            DriverErrorCode.UNKNOWN,
                            "蓝奏云页面跳转次数过多",
                            retryable = false
                        )
                    }
                    val resolved = resolveUrl(validatedUrl, location)
                        ?: throw DriverError(
                            DriverErrorCode.UNKNOWN,
                            "蓝奏云页面跳转地址无效",
                            retryable = false
                        )
                    val safeNext = validatePageUrl(resolved)
                    redirectUrl = safeNext
                    PageResponse(status, safeNext, originOf(safeNext), "")
                } else {
                    val bodyText = if (status >= 400) {
                        ""
                    } else {
                        try {
                            resp.readBodyText()
                        } catch (e: IOException) {
                            throw driverNetworkError(displayName, e)
                        }
                    }
                    PageResponse(status, validatedUrl, originOf(validatedUrl), bodyText)
                }
            }
            val next = redirectUrl
            if (next != null) {
                currentUrl = next
                if (!currentMethod.equals("GET", ignoreCase = true)) {
                    // Never forward a password-bearing form body across redirects.
                    currentMethod = "GET"
                    currentBody = null
                }
                hop++
                continue
            }
            return result
        }
    }

    private fun validatePageUrl(rawUrl: String): String {
        if (rawUrl.isBlank() || UrlGuard.CONTROL_CHARS.containsMatchIn(rawUrl)) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云页面地址无效", retryable = false)
        }
        val trimmed = rawUrl.trim()
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云页面地址无效", retryable = false)
        }
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase()
        if (host.isNullOrBlank() || scheme == null) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云页面地址无效", retryable = false)
        }
        if (uri.userInfo != null) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云页面地址包含非法凭据", retryable = false)
        }
        if (!isAllowedShareHost(host)) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云页面跳转地址不受信任", retryable = false)
        }
        if (scheme != "https" && !(scheme == "http" && isCleartextTestHost(host))) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云页面地址协议不受信任", retryable = false)
        }
        if (UrlGuard.isDisallowedHostname(host) && !isCleartextTestHost(host)) {
            throw DriverError(
                DriverErrorCode.UNKNOWN,
                "蓝奏云页面地址指向受限制的内网或本地地址",
                retryable = false
            )
        }
        return uri.toASCIIString()
    }

    private fun buildRequest(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String?
    ): Request {
        val builder = try {
            Request.Builder().url(url)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云服务地址无效", retryable = false)
        }
        headers.forEach { (key, value) -> builder.header(key, value) }
        return if (method.equals("POST", ignoreCase = true)) {
            builder.post((body ?: "").toRequestBody(FORM_MEDIA)).build()
        } else {
            builder.method(method, null).build()
        }
    }

    private fun ensurePageStatus(status: Int, label: String) {
        if (status == 429) {
            throw DriverError(DriverErrorCode.RATE_LIMITED, "蓝奏云请求过于频繁，请稍后重试", retryable = true)
        }
        if (status >= 400) {
            throw DriverError(
                DriverErrorCode.UNKNOWN,
                "$label（HTTP $status）",
                retryable = status >= 500
            )
        }
    }

    private fun validateShareUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(trimmed)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "不是有效的蓝奏云分享链接", retryable = false)
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "不是有效的蓝奏云分享链接", retryable = false)
        }
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase()
        if (host.isNullOrBlank() || scheme == null) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "不是有效的蓝奏云分享链接", retryable = false)
        }
        if (uri.userInfo != null) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "不是有效的蓝奏云分享链接", retryable = false)
        }
        if (!isAllowedShareHost(host)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "不是有效的蓝奏云分享链接", retryable = false)
        }
        if (scheme != "https" && !(scheme == "http" && isCleartextTestHost(host))) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "不是有效的蓝奏云分享链接", retryable = false)
        }
        val path = uri.rawPath.orEmpty().lowercase()
        if (path.startsWith("/account.php") || path.startsWith("/mydisk.php")) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "不是有效的蓝奏云分享链接", retryable = false)
        }
        return trimmed
    }

    private fun isAllowedShareHost(host: String): Boolean {
        val normalized = host.trim().lowercase().trimEnd('.')
        if (normalized.isEmpty()) return false
        if (LANZOU_HOST_RE.containsMatchIn(normalized)) return true
        if (options.allowedShareHostSuffixes.isEmpty()) return false
        return UrlGuard.hostMatchesSuffixes(normalized, options.allowedShareHostSuffixes)
    }

    private fun isCleartextTestHost(host: String): Boolean =
        options.allowCleartextTestHosts && isAllowedShareHost(host)

    private fun validateDirectDownloadUrl(rawUrl: String): String {
        if (rawUrl.isBlank() || UrlGuard.CONTROL_CHARS.containsMatchIn(rawUrl)) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云返回的下载直链格式无效", retryable = false)
        }
        val trimmed = rawUrl.trim()
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云返回的下载直链格式无效", retryable = false)
        }
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase()
        if (host.isNullOrBlank() || scheme == null) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云返回的下载直链格式无效", retryable = false)
        }
        if (scheme != "https" && !(scheme == "http" && isCleartextTestHost(host))) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云返回的下载直链格式无效", retryable = false)
        }
        if (uri.userInfo != null) {
            throw DriverError(DriverErrorCode.UNKNOWN, "蓝奏云返回的下载直链包含非法凭据", retryable = false)
        }
        if (UrlGuard.isDisallowedHostname(host) && !isCleartextTestHost(host)) {
            throw DriverError(
                DriverErrorCode.UNKNOWN,
                "蓝奏云返回的下载直链指向受限制的内网或本地地址",
                retryable = false
            )
        }
        return uri.toASCIIString()
    }

    private fun mapUpstreamFailure(reason: String, fallback: String): DriverError {
        val text = reason.trim()
        if (text.contains("密码") &&
            (text.contains("不正确") || text.contains("错误") || text.contains("失效"))
        ) {
            return DriverError(DriverErrorCode.AUTH_EXPIRED, "蓝奏云提取密码不正确或已失效", retryable = false)
        }
        if (text.contains("取消") || text.contains("不存在") || text.contains("已删除")) {
            return DriverError(DriverErrorCode.NOT_FOUND, "蓝奏云文件已取消分享或不存在", retryable = false)
        }
        if (text.contains("频繁") || text.contains("限流") || text.contains("稍后")) {
            return DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
        }
        if (text.contains("域名") || text.contains("仅支持")) {
            return DriverError(DriverErrorCode.INVALID_INPUT, "不是有效的蓝奏云分享链接", retryable = false)
        }
        return DriverError(DriverErrorCode.UNKNOWN, fallback, retryable = false)
    }

    private fun defaultDownloadHeaders(origin: String): Map<String, String> = linkedMapOf(
        "User-Agent" to LanzouDriverOptions.LANZOU_USER_AGENT,
        "Accept-Language" to LanzouDriverOptions.LANZOU_ACCEPT_LANGUAGE,
        "Referer" to "$origin/"
    )

    private fun originOf(rawUrl: String): String {
        val url = rawUrl.toHttpUrlOrNull() ?: return rawUrl.trimEnd('/')
        val portPart = if (url.port != HttpUrl.defaultPort(url.scheme)) ":${url.port}" else ""
        return "${url.scheme}://${url.host}$portPart"
    }

    private fun resolveUrl(base: String, relative: String): String? {
        if (relative.isBlank() || UrlGuard.CONTROL_CHARS.containsMatchIn(relative)) return null
        val baseUrl = base.toHttpUrlOrNull() ?: return null
        return baseUrl.resolve(relative)?.toString()
    }

    private fun getCache(key: String): CachedLanzouEntry? = synchronized(cache) {
        val entry = cache[key] ?: return@synchronized null
        if (options.now() > entry.expiresAt) {
            cache.remove(key)
            null
        } else {
            entry
        }
    }

    private fun putCache(key: String, entry: CachedLanzouEntry) {
        synchronized(cache) { cache[key] = entry }
    }

    private fun parseJsonObject(raw: String): JsonObject? = try {
        DriverJson.parseToJsonElement(raw).asObjectOrNull()
    } catch (_: Exception) {
        null
    }

    private fun encodeForm(value: String): String = URLEncoder.encode(value, Charsets.UTF_8.name())

    private fun isWafChallengePage(html: String): Boolean {
        if (html.isEmpty()) return false
        if (html.contains("acw_sc__v2")) return true
        return WAF_ARG1_RE.containsMatchIn(html) && !WAF_EXEMPT_RE.containsMatchIn(html)
    }

    private fun stripHtmlComments(html: String): String = HTML_COMMENT_RE.replace(html, "")

    private fun stripJsComments(code: String): String {
        val out = StringBuilder(code.length)
        var inSingle = false
        var inDouble = false
        var inTemplate = false
        var inLineComment = false
        var inBlockComment = false
        var i = 0
        while (i < code.length) {
            val ch = code[i]
            val next = code.getOrNull(i + 1)

            if (inLineComment) {
                if (ch == '\n' || ch == '\r') {
                    inLineComment = false
                    out.append(ch)
                }
                i++
                continue
            }
            if (inBlockComment) {
                if (ch == '*' && next == '/') {
                    inBlockComment = false
                    i += 2
                    continue
                }
                i++
                continue
            }
            if (inSingle) {
                out.append(ch)
                if (ch == '\\' && next != null) {
                    out.append(next)
                    i += 2
                    continue
                }
                if (ch == '\'') inSingle = false
                i++
                continue
            }
            if (inDouble) {
                out.append(ch)
                if (ch == '\\' && next != null) {
                    out.append(next)
                    i += 2
                    continue
                }
                if (ch == '"') inDouble = false
                i++
                continue
            }
            if (inTemplate) {
                out.append(ch)
                if (ch == '\\' && next != null) {
                    out.append(next)
                    i += 2
                    continue
                }
                if (ch == '`') inTemplate = false
                i++
                continue
            }
            if (ch == '/' && next == '/') {
                inLineComment = true
                i += 2
                continue
            }
            if (ch == '/' && next == '*') {
                inBlockComment = true
                i += 2
                continue
            }
            when (ch) {
                '\'' -> inSingle = true
                '"' -> inDouble = true
                '`' -> inTemplate = true
            }
            out.append(ch)
            i++
        }
        return out.toString()
    }

    private fun decodeHtmlEntities(text: String): String = text
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .trim()

    private fun extractPageTitle(html: String): String {
        for (pattern in TITLE_PATTERNS) {
            val match = pattern.find(html) ?: continue
            val raw = match.groupValues.getOrNull(1).orEmpty()
            val stripped = decodeHtmlEntities(TAG_RE.replace(raw, "").trim())
            if (stripped.isNotEmpty()) {
                val cleaned = TITLE_SUFFIX_RE.replace(stripped, "").trim()
                return cleaned.ifEmpty { stripped }
            }
        }
        return "蓝奏云文件"
    }

    private fun extractJsVars(js: String): Map<String, String> {
        val vars = LinkedHashMap<String, String>()
        for (match in JS_VAR_RE.findAll(js)) {
            val name = match.groupValues[1]
            val value = match.groupValues.getOrNull(2)?.takeIf { it.isNotEmpty() }
                ?: match.groupValues.getOrNull(3)?.takeIf { it.isNotEmpty() }
                ?: match.groupValues.getOrNull(4).orEmpty()
            vars[name] = value
        }
        return vars
    }

    private fun resolveJsToken(raw: String, vars: Map<String, String>): String {
        val trimmed = raw.trim()
        if (trimmed.length >= 2 &&
            ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
                (trimmed.startsWith("\"") && trimmed.endsWith("\"")))
        ) {
            return trimmed.substring(1, trimmed.length - 1)
        }
        if (Regex("^\\d+$").matches(trimmed)) return trimmed
        return vars[trimmed] ?: trimmed
    }

    private fun extractAjaxDataFields(
        js: String,
        vars: Map<String, String>,
        anchorPattern: Regex
    ): LinkedHashMap<String, String> {
        val fields = LinkedHashMap<String, String>()
        val anchor = anchorPattern.find(js)
        val scope = if (anchor != null) {
            val start = anchor.range.first
            val end = (start + 1800).coerceAtMost(js.length)
            js.substring(start, end)
        } else {
            js
        }
        val dataMatch = AJAX_DATA_RE.find(scope) ?: return fields
        val dataBody = dataMatch.groupValues.getOrNull(1).orEmpty()
        if (dataBody.isEmpty()) return fields
        for (match in DATA_PAIR_RE.findAll(dataBody)) {
            val key = match.groupValues[1]
            val rawValue = match.groupValues[2]
            if (key == "p" || key == "pwd") continue
            fields[key] = resolveJsToken(rawValue, vars)
        }
        return fields
    }

    private fun findAjaxPath(js: String, filename: String): String? {
        val escaped = filename.replace(".", "\\.")
        val match = Regex("['\"](/?$escaped[^'\"]*)['\"]", RegexOption.IGNORE_CASE).find(js) ?: return null
        val path = match.groupValues.getOrNull(1).orEmpty()
        if (path.isEmpty()) return null
        return if (path.startsWith("/")) path else "/$path"
    }

    private companion object {
        val REDIRECT_STATUSES = setOf(301, 302, 303, 307, 308)
        const val MAX_REDIRECT_HOPS = 6
        val FORM_MEDIA = "application/x-www-form-urlencoded; charset=UTF-8".toMediaType()
        val LANZOU_HOST_RE = Regex(
            "(?:^|\\.)(?:lanzou[a-z]?\\.com|lanzou\\.cn|lanzn\\.com|lanzv\\.com|woozooo\\.com)$",
            RegexOption.IGNORE_CASE
        )
        val WAF_ARG1_RE = Regex("var\\s+arg1\\s*=\\s*'[0-9A-Fa-f]{20,}'")
        val WAF_EXEMPT_RE = Regex("ajaxm\\.php|filemoreajax\\.php|/fn\\?", RegexOption.IGNORE_CASE)
        val EXPIRED_PAGE_RE = Regex("文件取消分享了|来晚啦.*文件取消|不存在或已删除")
        val FOLDER_AJAX_RE = Regex("filemoreajax\\.php", RegexOption.IGNORE_CASE)
        val AJAXM_RE = Regex("ajaxm\\.php", RegexOption.IGNORE_CASE)
        val PASSWORD_HINT_RE = Regex("(?:pwdload|请输入密码|id=[\"']pwd[\"'])", RegexOption.IGNORE_CASE)
        val IFRAME_RE = Regex("<iframe[^>]+src=[\"'](/fn\\?[^\"']+)[\"']", RegexOption.IGNORE_CASE)
        val SIGN_FALLBACK_RE = Regex(
            """['"]?sign['"]?\s*:\s*('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[A-Za-z_$][A-Za-z0-9_$]*)"""
        )
        val AJAX_DATA_RE = Regex("""\bdata\s*:\s*\{([^}]*)\}""")
        val DATA_PAIR_RE = Regex(
            """['"]?([A-Za-z0-9_$]+)['"]?\s*:\s*('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[A-Za-z0-9_$]+)"""
        )
        val JS_VAR_RE = Regex(
            """\b(?:var|let|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:'([^']*)'|"([^"]*)"|(\d+))"""
        )
        val HTML_COMMENT_RE = Regex("<!--[\\s\\S]*?-->")
        val TAG_RE = Regex("<[^>]+>")
        val TITLE_SUFFIX_RE = Regex("""\s*-\s*蓝奏云.*$""", RegexOption.IGNORE_CASE)
        val TITLE_PATTERNS = listOf(
            Regex("""<div[^>]*class=["'][^"']*\bb\b[^"']*["'][^>]*>([\s\S]*?)</div>""", RegexOption.IGNORE_CASE),
            Regex(
                """<div[^>]*class=["'][^"']*n_box_3fn[^"']*["'][^>]*>([\s\S]*?)</div>""",
                RegexOption.IGNORE_CASE
            ),
            Regex("""<div[^>]*id=["']filenajax["'][^>]*>([\s\S]*?)</div>""", RegexOption.IGNORE_CASE),
            Regex("""<title>([\s\S]*?)</title>""", RegexOption.IGNORE_CASE)
        )
    }
}
