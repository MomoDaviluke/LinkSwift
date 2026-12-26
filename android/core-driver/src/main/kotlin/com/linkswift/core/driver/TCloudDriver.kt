package com.linkswift.core.driver

import com.linkswift.core.model.AuthKind
import com.linkswift.core.model.Breadcrumb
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
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.net.URLDecoder
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit

class TCloudDriverOptions(
    val getCookieHeader: suspend (String) -> String,
    val hasAuthCookies: suspend () -> Boolean,
    val clearAuthCookies: (suspend () -> Unit)? = null,
    val getCachedToken: (suspend () -> String?)? = null,
    val saveCachedToken: suspend (String) -> Unit = {},
    val clearCachedToken: suspend () -> Unit = {},
    val httpClient: OkHttpClient = OkHttpClient(),
    val apiBaseUrl: String = DEFAULT_API_BASE,
    val ssoBaseUrl: String = DEFAULT_API_BASE,
    val now: () -> Long = System::currentTimeMillis,
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDownloadHostSuffixes: List<String> = DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES,
    val allowedSsoHostSuffixes: List<String> = DEFAULT_SSO_SUFFIXES
) {
    companion object {
        const val DEFAULT_API_BASE = "https://api.cloud.189.cn"
        const val TCLOUD_ORIGIN = "https://api.cloud.189.cn/"
        const val SSO_PATH = "/open/oauth2/ssoH5.action"
        const val LIST_PATH = "/open/file/listFiles.action"
        const val SEARCH_PATH = "/open/file/searchFiles.action"
        const val DOWNLOAD_PATH = "/open/file/getFileDownloadUrl.action"
        val DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES = listOf(
            ".189.cn",
            ".ctyunxs.cn",
            ".ctyun.cn",
            ".chinatelecom.cn",
            ".aliyuncs.com"
        )
        val DEFAULT_SSO_SUFFIXES = listOf(".189.cn")
    }
}

class TCloudDriver(private val options: TCloudDriverOptions) : PanDriver {
    override val id: String = "tcloud"
    override val panId: PanId = PanId.TCLOUD
    override val displayName: String = "天翼云盘"
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = true,
        search = false,
        directDownload = true,
        shareResolve = false,
        authKind = AuthKind.COOKIE
    )

    private val client: OkHttpClient = options.httpClient.newBuilder()
        .apply { if (options.timeoutMs > 0L) callTimeout(options.timeoutMs, TimeUnit.MILLISECONDS) }
        .build()
    private val ssoClient: OkHttpClient = options.httpClient.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .apply { if (options.timeoutMs > 0L) callTimeout(options.timeoutMs, TimeUnit.MILLISECONDS) }
        .build()
    private val tokenMutex = Mutex()

    @Volatile
    private var inMemoryToken: String? = null

    override suspend fun checkAuth(): DriverAuthStatus {
        val hasToken = readCachedToken() != null
        val authenticated = if (hasToken) {
            true
        } else {
            try {
                options.hasAuthCookies()
            } catch (_: Exception) {
                false
            }
        }
        return DriverAuthStatus(
            authenticated = authenticated,
            detail = if (authenticated) "已登录天翼云盘" else "天翼云盘未登录，请先登录"
        )
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val dirIdValue = dirId?.trim()?.takeIf { it.isNotEmpty() } ?: ROOT_DIR_ID
        if (!DIR_ID_RE.matches(dirIdValue)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "天翼云盘目录标识不合法", retryable = false)
        }
        val page = cursor?.trim()?.toIntOrNull()?.takeIf { it >= 1 } ?: 1
        val pageSize = DEFAULT_PAGE_SIZE
        val record = fetchSignedJson(
            TCloudDriverOptions.LIST_PATH,
            listOf(
                "folderId" to dirIdValue,
                "pageNum" to page.toString(),
                "pageSize" to pageSize.toString(),
                "orderBy" to "filename",
                "descending" to "false",
                "mediaType" to "0",
                "iconOption" to "5"
            )
        )

        val fileListAO = record["fileListAO"].asObjectOrNull() ?: JsonObject(emptyMap())
        val folderList = fileListAO["folderList"].asArrayOrNull() ?: JsonArray(emptyList())
        val fileList = fileListAO["fileList"].asArrayOrNull() ?: JsonArray(emptyList())
        val basePath = if (dirIdValue == ROOT_DIR_ID) "/" else "/$dirIdValue"

        val entries = mutableListOf<DriveEntry>()
        for (raw in folderList) {
            val item = raw.asObjectOrNull() ?: continue
            val entryId = parseEntryId(firstNonNullElement(item, listOf("id", "fileId")))
            val name = strictStringOf(item["name"]).orEmpty()
            if (entryId.isEmpty() || !DIR_ID_RE.matches(entryId) || name.isEmpty()) continue
            entries.add(
                DriveEntry(
                    id = entryId,
                    name = name,
                    path = entryPath(basePath, name),
                    isDir = true,
                    sizeBytes = 0L,
                    updatedAtEpochMs = parseTcloudTimestamp(
                        firstNonNullElement(item, listOf("lastOpTime", "createDate"))
                    ),
                    parentId = parseParentId(item, dirIdValue),
                    panId = PanId.TCLOUD,
                    driverId = id
                )
            )
        }
        for (raw in fileList) {
            val item = raw.asObjectOrNull() ?: continue
            val entryId = parseEntryId(firstNonNullElement(item, listOf("id", "fileId")))
            val name = strictStringOf(item["name"]).orEmpty()
            if (entryId.isEmpty() || !DIR_ID_RE.matches(entryId) || name.isEmpty()) continue
            entries.add(
                DriveEntry(
                    id = entryId,
                    name = name,
                    path = entryPath(basePath, name),
                    isDir = false,
                    sizeBytes = parseNonNegativeStrictNumber(item["size"]),
                    updatedAtEpochMs = parseTcloudTimestamp(
                        firstNonNullElement(item, listOf("lastOpTime", "createDate"))
                    ),
                    parentId = parseParentId(item, dirIdValue),
                    panId = PanId.TCLOUD,
                    driverId = id
                )
            )
        }

        val totalCount = parseCount(fileListAO["count"])
        val hasMore = totalCount > 0L && page.toLong() * pageSize < totalCount
        val breadcrumbs = mutableListOf(Breadcrumb("全部文件", "/", ROOT_DIR_ID))
        if (dirIdValue != ROOT_DIR_ID) {
            val label = if (basePath != "/") {
                basePath.split('/').filter { it.isNotEmpty() }.lastOrNull() ?: "当前目录"
            } else {
                "当前目录"
            }
            breadcrumbs.add(Breadcrumb(label, basePath, dirIdValue))
        }
        return DriveListPage(
            driverId = id,
            path = basePath,
            dirId = dirIdValue,
            breadcrumbs = breadcrumbs,
            entries = entries,
            hasMore = hasMore,
            nextCursor = if (hasMore) (page + 1).toString() else null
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
        if (!DIR_ID_RE.matches(entry.id)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "天翼云盘文件标识不合法", retryable = false)
        }
        val record = fetchSignedJson(
            TCloudDriverOptions.DOWNLOAD_PATH,
            listOf("fileId" to entry.id)
        )
        val rawUrl = strictStringOf(record["fileDownloadUrl"])?.trim().orEmpty()
        if (rawUrl.isEmpty()) {
            throw DriverError(
                DriverErrorCode.NOT_FOUND,
                "未找到可下载的天翼云盘文件直链",
                retryable = false
            )
        }
        val validated = try {
            UrlGuard.validateDownloadUrl(
                rawUrl = rawUrl,
                panLabel = displayName,
                allowedHostSuffixes = options.allowedDownloadHostSuffixes,
                allowCleartextTestHosts = options.allowCleartextTestHosts
            )
        } catch (e: DriverError) {
            throw DriverError(
                DriverErrorCode.UNKNOWN,
                e.message,
                retryable = false
            )
        }
        return DownloadLinkResult(
            url = validated.url,
            fileName = entry.name.trim().ifEmpty { "download" },
            sizeBytes = entry.sizeBytes.takeIf { it > 0L },
            // Never forward Accesstoken or Cookie headers to CDN download URLs.
            headers = emptyMap(),
            recommendedThreads = PanId.TCLOUD.defaultThreads
        )
    }

    suspend fun logout(): Boolean {
        dropCachedToken()
        options.clearAuthCookies?.invoke()
        return true
    }

    private suspend fun readCachedToken(): String? {
        val getter = options.getCachedToken
        val raw = if (getter != null) {
            try {
                getter.invoke()
            } catch (_: Exception) {
                null
            }
        } else {
            inMemoryToken
        }
        return if (isValidAccessToken(raw)) raw!!.trim() else null
    }

    private suspend fun persistCachedToken(token: String) {
        inMemoryToken = token
        options.saveCachedToken(token)
    }

    private suspend fun dropCachedToken() {
        inMemoryToken = null
        options.clearCachedToken()
    }

    private suspend fun resolveAccessToken(forceRefresh: Boolean): String {
        if (!forceRefresh) {
            readCachedToken()?.let { return it }
        }
        return tokenMutex.withLock {
            if (!forceRefresh) {
                readCachedToken()?.let { return@withLock it }
            }
            val token = fetchAccessTokenFromSso()
            persistCachedToken(token)
            token
        }
    }

    private suspend fun fetchAccessTokenFromSso(): String {
        val hasCookies = try {
            options.hasAuthCookies()
        } catch (_: Exception) {
            false
        }
        if (!hasCookies) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "天翼云盘未登录，请先登录", retryable = false)
        }
        val cookieHeader = try {
            options.getCookieHeader(TCloudDriverOptions.TCLOUD_ORIGIN).trim()
        } catch (_: Exception) {
            ""
        }
        if (cookieHeader.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(cookieHeader)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "天翼云盘未登录，请先登录", retryable = false)
        }

        var currentUrl = options.ssoBaseUrl.trimEnd('/') + TCloudDriverOptions.SSO_PATH
        var lastStatus = 0
        var extracted: String? = null
        var hop = 0
        while (hop <= MAX_SSO_REDIRECT_HOPS) {
            val parsedUrl = currentUrl.toHttpUrlOrNull()
                ?: throw DriverError(
                    DriverErrorCode.AUTH_EXPIRED,
                    "天翼云盘登录跳转地址异常，请重新登录",
                    retryable = false
                )
            if (!isTrustedSsoUrl(parsedUrl)) {
                throw DriverError(
                    DriverErrorCode.AUTH_EXPIRED,
                    "天翼云盘登录跳转地址不受信任，请重新登录",
                    retryable = false
                )
            }
            val request = Request.Builder()
                .url(parsedUrl)
                .header("Cookie", cookieHeader)
                .header("Accept", "application/json;charset=UTF-8")
                .get()
                .build()
            val response = try {
                ssoClient.newCall(request).awaitDriverResponse()
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                throw driverNetworkError(displayName, e)
            }

            var continueRedirect = false
            response.use { resp ->
                lastStatus = resp.code
                if (extracted == null) {
                    extracted = extractAccessTokenFromUrl(currentUrl, currentUrl)
                }
                val location = resp.header("Location")
                if (extracted == null && !location.isNullOrBlank()) {
                    extracted = extractAccessTokenFromUrl(location, currentUrl)
                }
                if (extracted == null) {
                    if (resp.code in 300..399 && !location.isNullOrBlank()) {
                        if (hop < MAX_SSO_REDIRECT_HOPS) {
                            val next = currentUrl.toHttpUrlOrNull()?.resolve(location.trim())
                                ?: throw DriverError(
                                    DriverErrorCode.AUTH_EXPIRED,
                                    "天翼云盘登录跳转地址异常，请重新登录",
                                    retryable = false
                                )
                            if (!isTrustedSsoUrl(next)) {
                                throw DriverError(
                                    DriverErrorCode.AUTH_EXPIRED,
                                    "天翼云盘登录跳转地址不受信任，请重新登录",
                                    retryable = false
                                )
                            }
                            currentUrl = next.toString()
                            continueRedirect = true
                        }
                    } else if (resp.code != 401) {
                        val text = try {
                            resp.readBodyText()
                        } catch (_: IOException) {
                            ""
                        }
                        val parsedBody = try {
                            DriverJson.parseToJsonElement(text).asObjectOrNull()
                        } catch (_: Exception) {
                            null
                        }
                        val bodyToken = strictStringOf(parsedBody?.get("accessToken"))
                        if (bodyToken != null) extracted = bodyToken.trim()
                    }
                }
            }
            if (extracted != null) break
            if (!continueRedirect) break
            hop++
        }

        val token = extracted?.trim()
        if (lastStatus == 401 || !isValidAccessToken(token)) {
            throw DriverError(
                DriverErrorCode.AUTH_EXPIRED,
                "天翼云盘登录已过期，请重新登录",
                retryable = false
            )
        }
        return token!!
    }

    private suspend fun fetchSignedJson(
        path: String,
        queryParams: List<Pair<String, String>>,
        allowRetry: Boolean = true
    ): JsonObject {
        val token = resolveAccessToken(false)
        val timestamp = options.now().toString()
        val signature = computeTcloudSignature(token, timestamp, queryParams)
        val rawBase = options.apiBaseUrl.trimEnd('/') + path
        val parsed = rawBase.toHttpUrlOrNull()
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "天翼云盘服务地址无效", retryable = false)
        val url = parsed.newBuilder().apply {
            queryParams.forEach { (key, value) -> addQueryParameter(key, value) }
        }.build().toString()
        val request = Request.Builder()
            .url(url)
            .header("Accept", "application/json;charset=UTF-8")
            .header("Sign-Type", "1")
            .header("Accesstoken", token)
            .header("Timestamp", timestamp)
            .header("Signature", signature)
            .get()
            .build()
        val response = try {
            client.newCall(request).awaitDriverResponse()
        } catch (e: CancellationException) {
            throw e
        } catch (e: IOException) {
            throw driverNetworkError(displayName, e)
        }

        var status = 0
        var body: JsonObject? = null
        var parseFailedOnOk = false
        response.use { resp ->
            status = resp.code
            val text = try {
                resp.readBodyText()
            } catch (e: IOException) {
                throw DriverError(
                    DriverErrorCode.NETWORK,
                    "天翼云盘网络请求失败，请稍后重试",
                    retryable = true,
                    cause = e
                )
            }
            val trimmed = text.trim()
            if (trimmed.isEmpty()) {
                parseFailedOnOk = resp.isSuccessful
            } else {
                try {
                    body = DriverJson.parseToJsonElement(trimmed).asObjectOrNull()
                    if (body == null && resp.isSuccessful) parseFailedOnOk = true
                } catch (_: Exception) {
                    if (resp.isSuccessful) parseFailedOnOk = true
                }
            }
        }

        val parsedBody = body
        if (parseFailedOnOk) {
            throw DriverError(DriverErrorCode.UNKNOWN, "天翼云盘返回数据异常", retryable = true)
        }
        if (status == 401 || isInvalidSessionBody(parsedBody)) {
            if (allowRetry) {
                dropCachedToken()
                resolveAccessToken(true)
                return fetchSignedJson(path, queryParams, false)
            }
            throw DriverError(
                DriverErrorCode.AUTH_EXPIRED,
                "天翼云盘登录已过期，请重新登录",
                retryable = false
            )
        }
        if (status == 403) {
            throw DriverError(DriverErrorCode.UNKNOWN, "无权限访问该天翼云盘资源", retryable = false)
        }
        if (status == 429) {
            throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
        }
        val resCode = resCodeValue(parsedBody)
        if (status == 404 || resCode == "ShareNotFoundFlatDir" || resCode == "FileNotFound") {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到目标天翼云盘文件或目录", retryable = false)
        }
        if (status !in 200..299) {
            throw DriverError(DriverErrorCode.UNKNOWN, "天翼云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        if (parsedBody == null) {
            throw DriverError(DriverErrorCode.UNKNOWN, "天翼云盘返回数据异常", retryable = true)
        }
        if (resCode != null && resCode != "0") {
            throw DriverError(DriverErrorCode.UNKNOWN, "天翼云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        return parsedBody
    }

    private fun isInvalidSessionBody(body: JsonObject?): Boolean {
        if (body == null) return false
        val codes = listOf("errorcode", "errorCode", "res_code")
        return codes.any { strictStringOf(body[it]) == "InvalidSessionKey" }
    }

    private fun resCodeValue(body: JsonObject?): String? {
        val element = body?.get("res_code") ?: return null
        if (element is JsonNull) return "null"
        val primitive = element as? JsonPrimitive ?: return "invalid"
        return primitive.content
    }

    private fun isTrustedSsoUrl(url: HttpUrl): Boolean {
        val schemeAllowed = url.scheme == "https" || (options.allowCleartextTestHosts && url.scheme == "http")
        if (!schemeAllowed) return false
        if (url.encodedUsername.isNotEmpty() || url.encodedPassword.isNotEmpty()) return false
        return UrlGuard.hostMatchesSuffixes(url.host, options.allowedSsoHostSuffixes)
    }

    private fun extractAccessTokenFromUrl(rawUrl: String, baseUrl: String?): String? {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(rawUrl)) return null
        val resolved = if (baseUrl != null) {
            baseUrl.toHttpUrlOrNull()?.resolve(trimmed)
        } else {
            trimmed.toHttpUrlOrNull()
        } ?: return null
        if (!isTrustedSsoUrl(resolved)) return null
        var candidate = resolved.queryParameter("accessToken")
        if (candidate.isNullOrEmpty()) {
            val fragment = resolved.fragment
            if (!fragment.isNullOrEmpty()) {
                val queryIndex = fragment.indexOf('?')
                val queryBody = if (queryIndex >= 0) fragment.substring(queryIndex + 1) else fragment
                candidate = queryParamFromRaw(queryBody, "accessToken")
            }
        }
        return if (isValidAccessToken(candidate)) candidate!!.trim() else null
    }

    private fun queryParamFromRaw(rawQuery: String, targetName: String): String? {
        for (pair in rawQuery.split('&')) {
            val eq = pair.indexOf('=')
            if (eq <= 0) continue
            val name = try {
                URLDecoder.decode(pair.substring(0, eq), Charsets.UTF_8.name())
            } catch (_: Exception) {
                pair.substring(0, eq)
            }
            if (name != targetName) continue
            return try {
                URLDecoder.decode(pair.substring(eq + 1), Charsets.UTF_8.name())
            } catch (_: Exception) {
                pair.substring(eq + 1)
            }
        }
        return null
    }

    private fun isValidAccessToken(value: String?): Boolean {
        if (value == null) return false
        val trimmed = value.trim()
        return trimmed.isNotEmpty() &&
            ACCESS_TOKEN_RE.matches(trimmed) &&
            !UrlGuard.CONTROL_CHARS.containsMatchIn(trimmed)
    }

    private fun computeTcloudSignature(
        token: String,
        timestamp: String,
        queryParams: List<Pair<String, String>>
    ): String {
        val sorted = sortedMapOf<String, String>()
        sorted["AccessToken"] = token
        sorted["Timestamp"] = timestamp
        for ((key, value) in queryParams) sorted[key] = value
        val canonical = sorted.entries.joinToString("&") { "${it.key}=${it.value}" }
        return md5Hex(canonical)
    }

    private fun parseEntryId(element: JsonElement?): String {
        val primitive = element as? JsonPrimitive ?: return ""
        if (primitive is JsonNull) return ""
        if (primitive.isString) return primitive.content.trim()
        val number = primitive.doubleOrNull ?: return ""
        if (!number.isFinite()) return ""
        val asLong = primitive.longOrNull
        return asLong?.toString() ?: number.toLong().toString()
    }

    private fun parseParentId(item: JsonObject, fallback: String): String {
        val element = item["parentId"] ?: return fallback
        if (element is JsonNull) return fallback
        val primitive = element as? JsonPrimitive ?: return fallback
        if (primitive.isString) {
            val trimmed = primitive.content.trim()
            return if (trimmed.isNotEmpty()) trimmed else fallback
        }
        val number = primitive.doubleOrNull ?: return fallback
        if (!number.isFinite()) return fallback
        return primitive.longOrNull?.toString() ?: number.toLong().toString()
    }

    private fun parseCount(element: JsonElement?): Long {
        if (element == null || element is JsonNull) return 0L
        val primitive = element as? JsonPrimitive ?: return 0L
        if (primitive.isString) {
            val trimmed = primitive.content.trim()
            if (!Regex("^\\d+$").matches(trimmed)) return 0L
            return trimmed.toLongOrNull() ?: 0L
        }
        val number = primitive.doubleOrNull ?: return 0L
        if (!number.isFinite()) return 0L
        return number.toLong()
    }

    private fun parseNonNegativeStrictNumber(element: JsonElement?): Long {
        if (element == null || element is JsonNull) return 0L
        val primitive = element as? JsonPrimitive ?: return 0L
        if (primitive.isString) return 0L
        val number = primitive.doubleOrNull ?: return 0L
        if (!number.isFinite() || number < 0.0) return 0L
        return number.toLong()
    }

    private fun parseTcloudTimestamp(element: JsonElement?): Long {
        if (element == null || element is JsonNull) return 0L
        val primitive = element as? JsonPrimitive ?: return 0L
        if (!primitive.isString) {
            val number = primitive.doubleOrNull ?: return 0L
            if (!number.isFinite() || number <= 0.0) return 0L
            return if (number < 1_000_000_000_000.0) (number * 1000.0).toLong() else number.toLong()
        }
        val trimmed = primitive.content.trim()
        if (trimmed.isEmpty()) return 0L
        val normalized = trimmed.replaceFirst(" ", "T")
        return parseDateMillis(normalized) ?: parseDateMillis(trimmed) ?: 0L
    }

    private fun parseDateMillis(input: String): Long? {
        val trimmed = input.trim()
        if (trimmed.isEmpty()) return null
        if (Regex("^\\d+$").matches(trimmed)) {
            val digits = trimmed.toLongOrNull() ?: return null
            if (digits <= 0L) return null
            return if (digits < 1_000_000_000_000L) digits * 1000L else digits
        }
        val candidates = listOf(
            runCatching { Instant.parse(trimmed).toEpochMilli() },
            runCatching { OffsetDateTime.parse(trimmed, DateTimeFormatter.ISO_OFFSET_DATE_TIME).toInstant().toEpochMilli() },
            runCatching {
                LocalDateTime.parse(trimmed, DateTimeFormatter.ISO_LOCAL_DATE_TIME)
                    .toInstant(ZoneOffset.ofHours(8)).toEpochMilli()
            },
            runCatching {
                LocalDate.parse(trimmed, DateTimeFormatter.ISO_LOCAL_DATE)
                    .atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
            }
        )
        return candidates.firstOrNull { it.isSuccess && (it.getOrNull() ?: 0L) > 0L }?.getOrNull()
    }

    private fun firstNonNullElement(obj: JsonObject?, keys: List<String>): JsonElement? {
        if (obj == null) return null
        for (key in keys) {
            val element = obj[key] ?: continue
            if (element is JsonNull) continue
            return element
        }
        return null
    }

    private fun strictStringOf(element: JsonElement?): String? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is JsonNull || !primitive.isString) return null
        return primitive.content
    }

    private fun entryPath(basePath: String, name: String): String =
        if (basePath == "/") "/$name" else "$basePath/$name"

    private fun md5Hex(input: String): String {
        val digest = MessageDigest.getInstance("MD5").digest(input.toByteArray(Charsets.UTF_8))
        return buildString(digest.size * 2) {
            for (byte in digest) {
                val value = byte.toInt() and 0xff
                append(HEX_DIGITS[value ushr 4])
                append(HEX_DIGITS[value and 0x0f])
            }
        }
    }

    private companion object {
        const val ROOT_DIR_ID = "-11"
        const val MAX_SSO_REDIRECT_HOPS = 5
        const val DEFAULT_PAGE_SIZE = 100
        const val MAX_PAGE_SIZE = 200
        const val HEX_DIGITS = "0123456789abcdef"
        val DIR_ID_RE = Regex("^-?\\d{1,32}$")
        val ACCESS_TOKEN_RE = Regex("^[A-Za-z0-9_-]{1,512}$")
    }
}
