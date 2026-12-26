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
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit

@Serializable
data class XunleiCredentials(
    val accessToken: String,
    val tokenType: String? = null,
    val refreshToken: String? = null,
    val clientId: String? = null,
    val userId: String? = null,
    val expiresAt: Long? = null,
    val captchaToken: String? = null,
    val captchaExpiresAt: Long? = null,
    val deviceId: String? = null
)

class XunleiDriverOptions(
    val getCredentials: () -> XunleiCredentials?,
    val saveCredentials: (suspend (XunleiCredentials) -> Unit)? = null,
    val clearCredentials: (suspend () -> Unit)? = null,
    val httpClient: OkHttpClient = OkHttpClient(),
    val apiBaseUrl: String = DEFAULT_API_BASE,
    val captchaBaseUrl: String = DEFAULT_CAPTCHA_BASE,
    val now: () -> Long = System::currentTimeMillis,
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDownloadHostSuffixes: List<String> = DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES
) {
    companion object {
        const val DEFAULT_API_BASE = "https://api-pan.xunlei.com"
        const val DEFAULT_CAPTCHA_BASE = "https://xluser-ssl.xunlei.com"
        const val FILES_PATH = "/drive/v1/files"
        const val CAPTCHA_INIT_PATH = "/v1/shield/captcha/init"
        const val CLIENT_VERSION = "1.92.62"
        const val PACKAGE_NAME = "pan.xunlei.com"
        const val AUTH_EXPIRED_MESSAGE =
            "迅雷云盘登录已过期，请在网盘台重新配置迅雷 Token"
        val CAPTCHA_SALTS = listOf(
            "o6b11ImBwJA1KSNMTALjL0xMkMjTP",
            "oVHCQaox9N6+R91GY63sbxci9K9ymFl",
            "XReS2zbwYB/+vUnYDwZ",
            "O56ssQHYiK5enUTKaV",
            "sGKNxaX7aUzpjJ2n+/2f1I0",
            "1oyQWde2s4zvz",
            "ziq13Yyc6HUXr3477c20PJfwBjg7ux",
            "xKMXTJmlEqamEpkWfp6WeP1qZezdCA",
            "rUA",
            "XVIzRTbY7MGdUXn0+qLjw",
            "aGrpbD3EUDGo0wmvaKPDGxVRaNVN6",
            "ieQk/"
        )
        val DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES = listOf(
            ".xunlei.com",
            ".sandai.net",
            ".xlpan.com",
            ".aliyuncs.com"
        )
    }
}

class XunleiDriver(private val options: XunleiDriverOptions) : PanDriver {
    override val id: String = "xunlei"
    override val panId: PanId = PanId.XUNLEI
    override val displayName: String = "迅雷云盘"
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = true,
        search = false,
        directDownload = true,
        shareResolve = false,
        authKind = AuthKind.OAUTH
    )

    private val client: OkHttpClient = options.httpClient.newBuilder()
        .apply { if (options.timeoutMs > 0L) callTimeout(options.timeoutMs, TimeUnit.MILLISECONDS) }
        .build()
    private val captchaMutex = Mutex()

    override suspend fun checkAuth(): DriverAuthStatus {
        val creds = try {
            options.getCredentials()
        } catch (_: Exception) {
            null
        }
        val authenticated = creds != null && isValidToken(creds.accessToken)
        return DriverAuthStatus(
            authenticated = authenticated,
            detail = if (authenticated) "已登录迅雷云盘" else "迅雷云盘未登录，请先登录"
        )
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val dirIdValue = dirId?.trim().orEmpty()
        if (!DIR_ID_RE.matches(dirIdValue)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "迅雷云盘目录标识不合法", retryable = false)
        }
        val basePath = basePathFor(dirIdValue)
        requireCredentials()

        val pageSize = DEFAULT_PAGE_SIZE
        val cursorValue = cursor?.trim().orEmpty()
        val filtersJson = buildJsonObject {
            put(
                "trashed",
                buildJsonObject { put("eq", false) }
            )
        }.toString()
        val rawBase = options.apiBaseUrl.trimEnd('/') + XunleiDriverOptions.FILES_PATH
        val parsedBase = rawBase.toHttpUrlOrNull()
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "迅雷云盘服务地址无效", retryable = false)
        val url = parsedBase.newBuilder()
            .addQueryParameter("parent_id", dirIdValue)
            .addQueryParameter("limit", pageSize.toString())
            .addQueryParameter("filters", filtersJson)
            .apply { if (cursorValue.isNotEmpty()) addQueryParameter("page_token", cursorValue) }
            .build()
            .toString()
        val record = fetchAuthedGet(url)
        val rawFiles = record["files"].asArrayOrNull() ?: JsonArray(emptyList())

        val entries = mutableListOf<DriveEntry>()
        for (raw in rawFiles) {
            val item = raw.asObjectOrNull() ?: continue
            val fileId = strictStringOf(item["id"]).orEmpty()
            val name = strictStringOf(item["name"]).orEmpty()
            if (fileId.isEmpty() || name.isEmpty()) continue
            val isDir = strictStringOf(item["kind"]) == "drive#folder"
            val sizeBytes = if (isDir) 0L else parseNonNegativeInt(item["size"])
            val parentId = strictStringOf(item["parent_id"]) ?: dirIdValue
            entries.add(
                DriveEntry(
                    id = fileId,
                    name = name,
                    path = if (basePath == "/") "/$name" else "$basePath/$name",
                    isDir = isDir,
                    sizeBytes = sizeBytes,
                    updatedAtEpochMs = parseTimestamp(item["modified_time"]),
                    parentId = parentId,
                    panId = PanId.XUNLEI,
                    driverId = id
                )
            )
        }
        entries.sortWith(compareBy<DriveEntry> { !it.isDir })

        val nextPageToken = strictStringOf(record["next_page_token"])?.trim().orEmpty()
        val hasMore = nextPageToken.isNotEmpty()
        val breadcrumbs = mutableListOf(Breadcrumb("全部文件", "/", ""))
        if (dirIdValue.isNotEmpty()) {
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
            nextCursor = if (hasMore) nextPageToken else null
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
        if (entry.id.isEmpty() || !DIR_ID_RE.matches(entry.id)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "迅雷云盘文件标识不合法", retryable = false)
        }
        requireCredentials()
        val detailUrl = options.apiBaseUrl.trimEnd('/') +
            XunleiDriverOptions.FILES_PATH + "/" + entry.id
        val record = fetchAuthedGet(detailUrl)
        val rawUrl = strictStringOf(record["web_content_link"])?.trim().orEmpty()
        if (rawUrl.isEmpty()) {
            throw DriverError(
                DriverErrorCode.NOT_FOUND,
                "未找到可下载的迅雷云盘文件直链",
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

        val mirrorUrls = mutableListOf<String>()
        val mirrors = record["mirrors"]
        if (mirrors is JsonArray) {
            for (candidate in mirrors) {
                val rawMirror = when {
                    candidate is JsonPrimitive && candidate !is JsonNull && candidate.isString -> candidate.content
                    candidate is JsonObject -> strictStringOf(candidate["url"])
                    else -> null
                } ?: continue
                try {
                    val validMirror = UrlGuard.validateDownloadUrl(
                        rawUrl = rawMirror,
                        panLabel = displayName,
                        allowedHostSuffixes = options.allowedDownloadHostSuffixes,
                        allowCleartextTestHosts = options.allowCleartextTestHosts
                    )
                    if (validMirror.url != validated.url && validMirror.url !in mirrorUrls) {
                        mirrorUrls.add(validMirror.url)
                    }
                } catch (_: DriverError) {
                    // Drop untrusted or malformed mirror candidates silently.
                }
            }
        }

        val parsedSize = parseNonNegativeInt(record["size"])
        val sizeBytes = when {
            parsedSize > 0L -> parsedSize
            entry.sizeBytes > 0L -> entry.sizeBytes
            else -> null
        }
        return DownloadLinkResult(
            url = validated.url,
            mirrorUrls = mirrorUrls,
            fileName = entry.name.trim().ifEmpty { "download" },
            sizeBytes = sizeBytes,
            // Never forward Authorization, X-Captcha-Token, or X-Device-Id to download CDNs.
            headers = emptyMap(),
            recommendedThreads = PanId.XUNLEI.defaultThreads
        )
    }

    suspend fun logout(): Boolean {
        options.clearCredentials?.invoke()
        return true
    }

    private fun requireCredentials(): XunleiCredentials {
        val raw = try {
            options.getCredentials()
        } catch (_: Exception) {
            null
        }
        if (raw == null || !isValidToken(raw.accessToken)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "迅雷云盘未登录，请先登录", retryable = false)
        }
        val tokenTypeRaw = raw.tokenType?.trim()
        val tokenType = if (!tokenTypeRaw.isNullOrEmpty() &&
            !UrlGuard.CONTROL_CHARS.containsMatchIn(tokenTypeRaw)
        ) {
            tokenTypeRaw
        } else {
            "Bearer"
        }
        val captchaToken = raw.captchaToken?.takeIf { isValidToken(it) }?.trim()
        val deviceId = raw.deviceId?.takeIf { isValidToken(it) }?.trim()
        return raw.copy(
            accessToken = raw.accessToken.trim(),
            tokenType = tokenType,
            captchaToken = captchaToken,
            deviceId = deviceId
        )
    }

    private suspend fun refreshCaptchaToken(creds: XunleiCredentials): XunleiCredentials {
        val deviceId = creds.deviceId?.trim().orEmpty()
        val clientId = creds.clientId?.trim().orEmpty()
        if (!isValidToken(deviceId) || !isValidToken(clientId)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, retryable = false)
        }
        return captchaMutex.withLock {
            val latestBefore = try {
                options.getCredentials()
            } catch (_: Exception) {
                null
            }
            if (latestBefore != null &&
                latestBefore.captchaToken != creds.captchaToken &&
                isValidToken(latestBefore.captchaToken)
            ) {
                return@withLock latestBefore
            }
            val nowMs = options.now()
            val timestamp = nowMs.toString()
            val captchaSign = computeXunleiCaptchaSign(
                clientId,
                XunleiDriverOptions.CLIENT_VERSION,
                XunleiDriverOptions.PACKAGE_NAME,
                deviceId,
                timestamp,
                XunleiDriverOptions.CAPTCHA_SALTS
            )
            val requestBody = buildJsonObject {
                put("client_id", clientId)
                put("action", "get:/drive/v1/about")
                put("device_id", deviceId)
                put(
                    "meta",
                    buildJsonObject {
                        put("username", "")
                        put("phone_number", "")
                        put("email", "")
                        put("package_name", XunleiDriverOptions.PACKAGE_NAME)
                        put("client_version", XunleiDriverOptions.CLIENT_VERSION)
                        put("captcha_sign", captchaSign)
                        put("timestamp", timestamp)
                        put("user_id", creds.userId?.trim().orEmpty())
                    }
                )
            }.toString()
            val captchaUrl = options.captchaBaseUrl.trimEnd('/') + XunleiDriverOptions.CAPTCHA_INIT_PATH
            val raw = fetchRawJson(
                captchaUrl,
                "POST",
                mapOf(
                    "Content-Type" to "application/json",
                    "Accept" to "application/json"
                ),
                requestBody
            )
            val body = raw.body
            val bodyUrl = strictStringOf(body?.get("url"))?.trim().orEmpty()
            if (bodyUrl.isNotEmpty()) {
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, retryable = false)
            }
            val captchaToken = strictStringOf(body?.get("captcha_token"))
            if (!raw.ok || body == null || !isValidToken(captchaToken)) {
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, retryable = false)
            }
            val expiresIn = strictNumberValue(body["expires_in"])
                ?.takeIf { it.isFinite() && it > 0.0 }
                ?.let { (it * 1000.0).toLong() }
            val latest = try {
                options.getCredentials()
            } catch (_: Exception) {
                null
            } ?: creds
            var updated = latest.copy(captchaToken = captchaToken!!.trim())
            if (expiresIn != null) {
                updated = updated.copy(captchaExpiresAt = nowMs + expiresIn)
            }
            options.saveCredentials?.invoke(updated)
            updated
        }
    }

    private suspend fun fetchAuthedGet(
        url: String,
        allowCaptchaRetry: Boolean = true,
        overrideCreds: XunleiCredentials? = null
    ): JsonObject {
        val baseCreds = overrideCreds ?: requireCredentials()
        if (!isValidToken(baseCreds.accessToken)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "迅雷云盘未登录，请先登录", retryable = false)
        }
        val tokenTypeRaw = baseCreds.tokenType?.trim()
        val tokenType = if (!tokenTypeRaw.isNullOrEmpty() &&
            !UrlGuard.CONTROL_CHARS.containsMatchIn(tokenTypeRaw)
        ) {
            tokenTypeRaw
        } else {
            "Bearer"
        }
        val headers = linkedMapOf(
            "Authorization" to "$tokenType ${baseCreds.accessToken.trim()}",
            "Accept" to "application/json"
        )
        val captchaToken = baseCreds.captchaToken?.trim()
        if (isValidToken(captchaToken)) {
            headers["X-Captcha-Token"] = captchaToken!!
        }
        val deviceId = baseCreds.deviceId?.trim()
        if (isValidToken(deviceId)) {
            headers["X-Device-Id"] = deviceId!!
        }

        val raw = fetchRawJson(url, "GET", headers, null)
        val errorCode = parseErrorCode(raw.body?.get("error_code"))
        if (errorCode == 9L) {
            if (allowCaptchaRetry && isValidToken(baseCreds.deviceId)) {
                val refreshed = refreshCaptchaToken(baseCreds)
                return fetchAuthedGet(url, false, refreshed)
            }
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, retryable = false)
        }
        if (raw.status == 401 ||
            errorCode == 401L ||
            errorCode == 16L ||
            strictStringOf(raw.body?.get("error")) == "unauthenticated"
        ) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, XunleiDriverOptions.AUTH_EXPIRED_MESSAGE, retryable = false)
        }
        if (raw.status == 403) {
            throw DriverError(DriverErrorCode.UNKNOWN, "无权限访问该迅雷云盘资源", retryable = false)
        }
        if (raw.status == 404) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到目标迅雷云盘文件或目录", retryable = false)
        }
        if (raw.status == 429) {
            throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
        }
        if (!raw.ok) {
            throw DriverError(DriverErrorCode.UNKNOWN, "迅雷云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        val body = raw.body
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "迅雷云盘返回数据异常", retryable = true)
        if (errorCode != null && errorCode != 0L) {
            throw DriverError(DriverErrorCode.UNKNOWN, "迅雷云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        return body
    }

    private suspend fun fetchRawJson(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String?
    ): RawResponse {
        val builder = try {
            Request.Builder().url(url)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "迅雷云盘服务地址无效", retryable = false)
        }
        headers.forEach { (key, value) -> builder.header(key, value) }
        val request = if (method.equals("POST", ignoreCase = true)) {
            builder.post((body ?: "").toByteArray(Charsets.UTF_8).toRequestBody(JSON_MEDIA)).build()
        } else {
            builder.get().build()
        }
        val response = try {
            client.newCall(request).awaitDriverResponse()
        } catch (e: CancellationException) {
            throw e
        } catch (e: IOException) {
            throw driverNetworkError(displayName, e)
        }
        var status = 0
        var ok = false
        var text = ""
        response.use { resp ->
            status = resp.code
            ok = resp.isSuccessful
            text = try {
                resp.readBodyText()
            } catch (e: IOException) {
                throw DriverError(
                    DriverErrorCode.NETWORK,
                    "迅雷云盘网络请求失败，请稍后重试",
                    retryable = true,
                    cause = e
                )
            }
        }
        val trimmed = text.trim()
        var parsedBody: JsonObject? = null
        if (trimmed.isEmpty()) {
            if (ok) {
                throw DriverError(DriverErrorCode.UNKNOWN, "迅雷云盘返回数据异常", retryable = true)
            }
        } else {
            val parsed = try {
                DriverJson.parseToJsonElement(trimmed)
            } catch (_: Exception) {
                if (ok) {
                    throw DriverError(DriverErrorCode.UNKNOWN, "迅雷云盘返回数据异常", retryable = true)
                }
                null
            }
            parsedBody = parsed.asObjectOrNull()
        }
        return RawResponse(status, ok, parsedBody)
    }

    private fun computeXunleiCaptchaSign(
        clientId: String,
        clientVersion: String,
        packageName: String,
        deviceId: String,
        timestamp: String,
        salts: List<String>
    ): String {
        var current = "$clientId$clientVersion$packageName$deviceId$timestamp"
        for (salt in salts) {
            current = md5Hex(current + salt)
        }
        return "1.$current"
    }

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

    private fun isValidToken(value: String?): Boolean {
        if (value == null) return false
        val trimmed = value.trim()
        return trimmed.isNotEmpty() &&
            trimmed.length <= MAX_TOKEN_LENGTH &&
            !UrlGuard.CONTROL_CHARS.containsMatchIn(trimmed)
    }

    private fun parseErrorCode(element: JsonElement?): Long? {
        if (element == null || element is JsonNull) return null
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive.isString) {
            val trimmed = primitive.content.trim()
            if (!Regex("^-?\\d+$").matches(trimmed)) return null
            return trimmed.toLongOrNull()
        }
        val number = primitive.doubleOrNull ?: return null
        if (!number.isFinite()) return null
        return number.toLong()
    }

    private fun parseNonNegativeInt(element: JsonElement?): Long {
        if (element == null || element is JsonNull) return 0L
        val primitive = element as? JsonPrimitive ?: return 0L
        if (!primitive.isString) {
            val number = primitive.doubleOrNull ?: return 0L
            return if (number.isFinite() && number >= 0.0) number.toLong() else 0L
        }
        val trimmed = primitive.content.trim()
        if (trimmed.isEmpty()) return 0L
        val number = trimmed.toDoubleOrNull() ?: return 0L
        return if (number.isFinite() && number >= 0.0) number.toLong() else 0L
    }

    private fun parseTimestamp(element: JsonElement?): Long {
        if (element == null || element is JsonNull) return 0L
        val primitive = element as? JsonPrimitive ?: return 0L
        if (primitive.isString) {
            val trimmed = primitive.content.trim()
            if (trimmed.isEmpty()) return 0L
            return parseDateMillis(trimmed) ?: 0L
        }
        val number = primitive.doubleOrNull ?: return 0L
        if (!number.isFinite() || number <= 0.0) return 0L
        return number.toLong()
    }

    private fun parseDateMillis(input: String): Long? {
        val trimmed = input.trim()
        if (trimmed.isEmpty()) return null
        if (Regex("^\\d+$").matches(trimmed)) {
            val digits = trimmed.toLongOrNull() ?: return null
            if (digits <= 0L) return null
            return if (digits < 1_000_000_000_000L) digits * 1000L else digits
        }
        val normalized = trimmed.replaceFirst(" ", "T")
        val candidates = listOf(
            runCatching { Instant.parse(normalized).toEpochMilli() },
            runCatching { OffsetDateTime.parse(normalized, DateTimeFormatter.ISO_OFFSET_DATE_TIME).toInstant().toEpochMilli() },
            runCatching {
                LocalDateTime.parse(normalized, DateTimeFormatter.ISO_LOCAL_DATE_TIME)
                    .toInstant(ZoneOffset.ofHours(8)).toEpochMilli()
            },
            runCatching {
                LocalDate.parse(normalized, DateTimeFormatter.ISO_LOCAL_DATE)
                    .atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
            }
        )
        return candidates.firstOrNull { it.isSuccess && (it.getOrNull() ?: 0L) > 0L }?.getOrNull()
    }

    private fun strictStringOf(element: JsonElement?): String? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is JsonNull || !primitive.isString) return null
        return primitive.content
    }

    private fun strictNumberValue(element: JsonElement?): Double? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is JsonNull || primitive.isString) return null
        return primitive.doubleOrNull
    }

    private fun basePathFor(dirId: String): String {
        if (dirId.isEmpty()) return "/"
        val segments = dirId.split('/').filter { it.isNotEmpty() }
        return if (segments.isEmpty()) "/" else "/" + segments.joinToString("/")
    }

    private data class RawResponse(val status: Int, val ok: Boolean, val body: JsonObject?)

    private companion object {
        const val DEFAULT_PAGE_SIZE = 100
        const val MAX_PAGE_SIZE = 200
        const val MAX_TOKEN_LENGTH = 4096
        const val HEX_DIGITS = "0123456789abcdef"
        val DIR_ID_RE = Regex("^[A-Za-z0-9_-]{0,64}$")
        val JSON_MEDIA = "application/json".toMediaType()
    }
}
