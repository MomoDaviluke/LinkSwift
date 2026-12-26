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
import com.linkswift.core.model.PanAccelerationPolicies
import com.linkswift.core.model.PanDriver
import com.linkswift.core.model.PanId
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit

@Serializable
data class GuangyaCredentials(
    val accessToken: String,
    val tokenType: String? = null,
    val captchaToken: String? = null,
    val deviceId: String? = null
)

class GuangyaDriverOptions(
    val getCredentials: () -> GuangyaCredentials?,
    val clearCredentials: (suspend () -> Unit)? = null,
    val httpClient: OkHttpClient = OkHttpClient(),
    val apiBaseUrl: String = DEFAULT_API_BASE,
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDownloadHostSuffixes: List<String> = DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES
) {
    companion object {
        const val DEFAULT_API_BASE = "https://api.guangyapan.com"
        const val LIST_PATH = "/nd.bizuserres.s/v1/get_res_list"
        const val DOWNLOAD_PATH = "/nd.bizuserres.s/v1/get_res_download_url"
        const val DOWNLOAD_UA =
            "Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/34.0.1847.131 Safari/537.36"
        val DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES = listOf(
            ".guangyapan.com",
            ".aliyuncs.com",
            ".myqcloud.com",
            ".qiniucdn.com",
            ".bytecdn.cn"
        )
    }
}

class GuangyaDriver(private val options: GuangyaDriverOptions) : PanDriver {
    override val id: String = "guangya"
    override val panId: PanId = PanId.GUANGYA
    override val displayName: String = "光鸭云盘"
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

    override suspend fun checkAuth(): DriverAuthStatus {
        val creds = try {
            options.getCredentials()
        } catch (_: Exception) {
            null
        }
        val authenticated = creds != null && isValidToken(creds.accessToken)
        return DriverAuthStatus(
            authenticated = authenticated,
            detail = if (authenticated) "已登录光鸭云盘" else "光鸭云盘未登录，请先登录"
        )
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val dirIdValue = dirId?.trim()?.takeIf { it.isNotEmpty() } ?: "0"
        if (!DIR_ID_RE.matches(dirIdValue)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "光鸭云盘目录标识不合法", retryable = false)
        }
        requireCredentials()
        val pageSize = DEFAULT_PAGE_SIZE
        val page = parsePage(cursor)
        val payload = buildJsonObject {
            put("parentId", dirIdValue)
            put("pageNum", page)
            put("pageSize", pageSize)
        }
        val record = fetchAuthedPost(GuangyaDriverOptions.LIST_PATH, payload)
        val data = record["data"].asObjectOrNull()
        val dataList = data?.get("list")
        val dataItems = data?.get("items")
        val recordList = record["list"]
        val rawItems: JsonArray = when {
            dataList is JsonArray -> dataList
            dataItems is JsonArray -> dataItems
            recordList is JsonArray -> recordList
            else -> JsonArray(emptyList())
        }
        val basePath = if (dirIdValue == "0") "/" else basePathFor(dirIdValue)

        val entries = mutableListOf<DriveEntry>()
        for (raw in rawItems) {
            val item = raw.asObjectOrNull() ?: continue
            val fileId = extractStringId(firstNonNullElement(item, listOf("fileId", "id")))
            val rawName = firstNonNullElement(item, listOf("fileName", "name"))
            val name = strictStringOf(rawName).orEmpty()
            if (fileId.isEmpty() || name.isEmpty()) continue
            val rawSize = parseNonNegativeInt(firstNonNullElement(item, listOf("size", "fileSize")))
            val isDir = isFolder(item)
            val updatedAt = parseTimestampMs(
                firstNonNullElement(item, listOf("updateTime", "updatedAt", "modifyTime", "modifiedAt"))
            )
            val parentId = extractStringId(item["parentId"]).ifEmpty { dirIdValue }
            entries.add(
                DriveEntry(
                    id = fileId,
                    name = name,
                    path = if (basePath == "/") "/$name" else "$basePath/$name",
                    isDir = isDir,
                    sizeBytes = if (isDir) 0L else rawSize,
                    updatedAtEpochMs = updatedAt,
                    parentId = parentId,
                    panId = PanId.GUANGYA,
                    driverId = id
                )
            )
        }
        entries.sortWith(compareBy<DriveEntry> { !it.isDir })

        val total = parseCode(firstNonNullElement(data, listOf("total")) ?: record["total"])
        val booleanHasMore = strictBooleanValue(data?.get("hasMore"))
        val hasMore = when {
            booleanHasMore != null -> booleanHasMore
            total != null && total >= 0L -> page.toDouble() * pageSize < total.toDouble()
            else -> rawItems.size >= pageSize
        }
        val breadcrumbs = mutableListOf(Breadcrumb("全部文件", "/", "0"))
        if (dirIdValue != "0") {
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
            throw DriverError(DriverErrorCode.INVALID_INPUT, "光鸭云盘文件标识不合法", retryable = false)
        }
        requireCredentials()
        val record = fetchAuthedPost(
            GuangyaDriverOptions.DOWNLOAD_PATH,
            buildJsonObject { put("fileId", entry.id) }
        )
        val data = record["data"].asObjectOrNull()
        val rawUrl = sequenceOf(
            data?.get("downloadUrl"),
            data?.get("signedURL"),
            data?.get("url"),
            record["downloadUrl"],
            record["signedURL"],
            record["url"]
        ).mapNotNull { element ->
            strictStringOf(element)?.trim()?.takeIf { it.isNotEmpty() }
        }.firstOrNull().orEmpty()
        if (rawUrl.isEmpty()) {
            throw DriverError(
                DriverErrorCode.NOT_FOUND,
                "未找到可下载的光鸭云盘文件直链",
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
        val sizeElement = firstNonNullElement(data, listOf("size")) ?: record["size"]
        val parsedSize = parseNonNegativeInt(sizeElement)
        val sizeBytes = when {
            parsedSize > 0L -> parsedSize
            entry.sizeBytes > 0L -> entry.sizeBytes
            else -> null
        }
        return DownloadLinkResult(
            url = validated.url,
            fileName = entry.name.trim().ifEmpty { "download" },
            sizeBytes = sizeBytes,
            // Never forward Authorization, X-Captcha-Token, or X-Device-Id to download CDNs.
            headers = mapOf("User-Agent" to PanAccelerationPolicies.GUANGYA_DOWNLOAD_UA),
            recommendedThreads = PanId.GUANGYA.defaultThreads
        )
    }

    suspend fun logout(): Boolean {
        options.clearCredentials?.invoke()
        return true
    }

    private fun requireCredentials(): GuangyaCredentials {
        val raw = try {
            options.getCredentials()
        } catch (_: Exception) {
            null
        }
        if (raw == null || !isValidToken(raw.accessToken)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "光鸭云盘未登录，请先登录", retryable = false)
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

    private suspend fun fetchAuthedPost(path: String, payload: JsonObject): JsonObject {
        val creds = requireCredentials()
        val headers = linkedMapOf(
            "Authorization" to "${creds.tokenType ?: "Bearer"} ${creds.accessToken}",
            "Content-Type" to "application/json",
            "Accept" to "application/json"
        )
        creds.captchaToken?.let { headers["X-Captcha-Token"] = it }
        creds.deviceId?.let { headers["X-Device-Id"] = it }
        val rawBase = options.apiBaseUrl.trimEnd('/') + path
        val raw = fetchRawJson(rawBase, "POST", headers, payload.toString())
        val code = parseCode(raw.body?.get("code"))
        if (raw.status == 401 || code == 9L || code == 401L) {
            throw DriverError(
                DriverErrorCode.AUTH_EXPIRED,
                "光鸭云盘登录或人机校验已过期，请在网盘台重新配置光鸭 Token 或更新 captcha_token",
                retryable = false
            )
        }
        if (code == 254L) {
            throw DriverError(
                DriverErrorCode.UNKNOWN,
                "光鸭云盘当前文件超出非会员限制",
                retryable = false
            )
        }
        if (code == 103L) {
            throw DriverError(
                DriverErrorCode.NETWORK,
                "光鸭云盘后端响应超时，请稍后重试",
                retryable = true
            )
        }
        if (raw.status == 403) {
            throw DriverError(DriverErrorCode.UNKNOWN, "无权限访问该光鸭云盘资源", retryable = false)
        }
        if (raw.status == 404) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到目标光鸭云盘文件或目录", retryable = false)
        }
        if (raw.status == 429) {
            throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
        }
        if (!raw.ok) {
            throw DriverError(DriverErrorCode.UNKNOWN, "光鸭云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        val body = raw.body
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "光鸭云盘返回数据异常", retryable = true)
        if (code != null && code != 0L && code != 200L) {
            throw DriverError(DriverErrorCode.UNKNOWN, "光鸭云盘服务暂时不可用，请稍后重试", retryable = true)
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
            throw DriverError(DriverErrorCode.UNKNOWN, "光鸭云盘服务地址无效", retryable = false)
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
                    "光鸭云盘网络请求失败，请稍后重试",
                    retryable = true,
                    cause = e
                )
            }
        }
        val trimmed = text.trim()
        var parsedBody: JsonObject? = null
        if (trimmed.isEmpty()) {
            if (ok) {
                throw DriverError(DriverErrorCode.UNKNOWN, "光鸭云盘返回数据异常", retryable = true)
            }
        } else {
            val parsed = try {
                DriverJson.parseToJsonElement(trimmed)
            } catch (_: Exception) {
                if (ok) {
                    throw DriverError(DriverErrorCode.UNKNOWN, "光鸭云盘返回数据异常", retryable = true)
                }
                null
            }
            parsedBody = parsed.asObjectOrNull()
        }
        return RawResponse(status, ok, parsedBody)
    }

    private fun isValidToken(value: String?): Boolean {
        if (value == null) return false
        val trimmed = value.trim()
        return trimmed.isNotEmpty() &&
            trimmed.length <= MAX_TOKEN_LENGTH &&
            !UrlGuard.CONTROL_CHARS.containsMatchIn(trimmed)
    }

    private fun parsePage(cursor: String?): Long {
        if (cursor == null) return 1L
        val trimmed = cursor.trim()
        if (!Regex("^\\d+$").matches(trimmed)) return 1L
        val parsed = trimmed.toLongOrNull() ?: return 1L
        if (parsed < 1L || parsed > MAX_SAFE_INTEGER) return 1L
        return parsed
    }

    private fun parseCode(element: JsonElement?): Long? {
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
        if (primitive.isString) {
            val trimmed = primitive.content.trim()
            if (trimmed.isEmpty()) return 0L
            val number = trimmed.toDoubleOrNull() ?: return 0L
            return if (number.isFinite() && number >= 0.0) number.toLong() else 0L
        }
        val number = primitive.doubleOrNull ?: return 0L
        return if (number.isFinite() && number >= 0.0) number.toLong() else 0L
    }

    private fun parseTimestampMs(element: JsonElement?): Long {
        if (element == null || element is JsonNull) return 0L
        val primitive = element as? JsonPrimitive ?: return 0L
        if (!primitive.isString) {
            val number = primitive.doubleOrNull ?: return 0L
            if (!number.isFinite() || number <= 0.0) return 0L
            return if (number < 1_000_000_000_000.0) (number * 1000.0).toLong() else number.toLong()
        }
        val trimmed = primitive.content.trim()
        if (trimmed.isEmpty()) return 0L
        if (Regex("^\\d+$").matches(trimmed)) {
            val number = trimmed.toDoubleOrNull() ?: return 0L
            if (!number.isFinite() || number <= 0.0) return 0L
            return if (number < 1_000_000_000_000.0) (number * 1000.0).toLong() else number.toLong()
        }
        return parseDateMillis(trimmed) ?: 0L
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

    private fun extractStringId(element: JsonElement?): String {
        val primitive = element as? JsonPrimitive ?: return ""
        if (primitive is JsonNull) return ""
        if (primitive.isString) return primitive.content.trim()
        val number = primitive.doubleOrNull ?: return ""
        if (!number.isFinite() || number < 0.0 || number > MAX_SAFE_INTEGER) return ""
        if (number != kotlin.math.floor(number)) return ""
        return number.toLong().toString()
    }

    private fun isFolder(item: JsonObject): Boolean {
        if (strictBooleanValue(item["isDir"]) == true) return true
        if (strictNumberValue(item["type"]) == 1.0) return true
        if (strictNumberValue(item["resType"]) == 2.0) return true
        return strictStringOf(item["kind"]) == "folder"
    }

    private fun strictStringOf(element: JsonElement?): String? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is JsonNull || !primitive.isString) return null
        return primitive.content
    }

    private fun strictBooleanValue(element: JsonElement?): Boolean? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is JsonNull || primitive.isString) return null
        return primitive.booleanOrNull
    }

    private fun strictNumberValue(element: JsonElement?): Double? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive is JsonNull || primitive.isString) return null
        return primitive.doubleOrNull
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

    private fun basePathFor(dirId: String): String {
        val segments = dirId.split('/').filter { it.isNotEmpty() }
        return if (segments.isEmpty()) "/" else "/" + segments.joinToString("/")
    }

    private data class RawResponse(val status: Int, val ok: Boolean, val body: JsonObject?)

    private companion object {
        const val DEFAULT_PAGE_SIZE = 100
        const val MAX_PAGE_SIZE = 200
        const val MAX_TOKEN_LENGTH = 4096
        const val MAX_SAFE_INTEGER = 9_007_199_254_740_991.0
        val DIR_ID_RE = Regex("^[A-Za-z0-9_-]{1,64}$")
        val JSON_MEDIA = "application/json".toMediaType()
    }
}
