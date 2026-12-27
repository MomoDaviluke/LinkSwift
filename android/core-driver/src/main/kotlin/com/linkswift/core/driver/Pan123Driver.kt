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
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Base64
import java.util.concurrent.TimeUnit

/**
 * 123 云盘凭据：主认证为 `Authorization: Bearer <authorToken>`，
 * 并附带桌面端一致的 `LoginUuid` 头。
 */
@Serializable
data class Pan123Credentials(
    val authorToken: String,
    val loginUuid: String? = null
)

/**
 * 对齐桌面端 `desktop/src/main/drivers/pan123-driver.ts`。
 * `getCookieHeader` 为可选 Cookie 回调（为空时不下发 Cookie 头），
 * 默认仍严格使用 Bearer Token 认证。
 */
class Pan123DriverOptions(
    val getCredentials: suspend () -> Pan123Credentials?,
    val clearCredentials: suspend () -> Unit = {},
    val getCookieHeader: suspend (String) -> String = { "" },
    val httpClient: OkHttpClient = OkHttpClient(),
    val listBaseUrl: String = DEFAULT_LIST_BASE,
    val apiBaseUrl: String = DEFAULT_API_BASE,
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDownloadHostSuffixes: List<String> = DEFAULT_ALLOWED_DL_SUFFIXES
) {
    companion object {
        const val DEFAULT_LIST_BASE = "https://www.123pan.com"
        const val DEFAULT_API_BASE = "https://api.123pan.cn"
        const val PAN123_USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
        const val PAN123_APP_VERSION = "323"
        val DEFAULT_ALLOWED_DL_SUFFIXES = listOf(
            ".123pan.com",
            ".123pan.cn",
            ".123684.com",
            ".123865.com",
            ".123952.com",
            ".123912.com",
            ".123pan.vip",
            ".cjjd19.com",
            ".aliyuncs.com",
            ".myqcloud.com",
            ".b-cdn.net"
        )
    }
}

class Pan123Driver(private val options: Pan123DriverOptions) : PanDriver {
    override val id: String = "pan123"
    override val panId: PanId = PanId.PAN123
    override val displayName: String = "123 云盘"
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = true,
        search = false,
        directDownload = true,
        shareResolve = false,
        authKind = AuthKind.OAUTH
    )

    private data class CachedMeta(
        val etag: String,
        val s3KeyFlag: String,
        val type: Int,
        val size: Long,
        val fileName: String
    )

    private data class RawResponse(val status: Int, val body: JsonObject?)

    private val client: OkHttpClient = options.httpClient.newBuilder()
        .apply { if (options.timeoutMs > 0L) callTimeout(options.timeoutMs, TimeUnit.MILLISECONDS) }
        .build()
    private val metaCache = object : LinkedHashMap<String, CachedMeta>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CachedMeta>?): Boolean =
            size > MAX_CACHE_ENTRIES
    }

    private data class ResolvedCredentials(val authorToken: String, val loginUuid: String)

    override suspend fun checkAuth(): DriverAuthStatus {
        val creds = readCredentials()
        return if (creds != null && isValidToken(creds.authorToken)) {
            DriverAuthStatus(true, "已登录 123 云盘")
        } else {
            DriverAuthStatus(false, "123 云盘未登录，请先登录")
        }
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val dirIdValue = dirId?.trim()?.takeIf { it.isNotEmpty() } ?: "0"
        if (!DIR_ID_RE.matches(dirIdValue)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "123 云盘目录标识不合法", retryable = false)
        }
        val creds = requireCredentials()
        val rawCursor = cursor?.trim().orEmpty()
        val cursorParts = rawCursor.split(':', limit = 2)
        val page = cursorParts.getOrNull(0)?.trim()?.toIntOrNull()?.takeIf { it >= 1 } ?: 1
        val nextParam = cursorParts.getOrNull(1)?.trim().orEmpty().ifEmpty { "0" }
        val endpoint = buildUrl(
            options.listBaseUrl,
            "/b/api/file/list/new",
            "123 云盘服务地址无效",
            listOf(
                "driveId" to "0",
                "limit" to DEFAULT_PAGE_SIZE.toString(),
                "next" to nextParam,
                "orderBy" to "file_name",
                "orderDirection" to "asc",
                "parentFileId" to dirIdValue,
                "trashed" to "false",
                "SearchData" to "",
                "Page" to page.toString(),
                "OnlyLookAbnormalFile" to "0"
            )
        )
        val record = fetchAuthedJson(endpoint, "GET", buildHeaders(creds, endpoint, isJson = false))
        val data = record["data"].asObjectOrNull() ?: JsonObject(emptyMap())
        val rawList = data["InfoList"].asArrayOrNull() ?: data["infoList"].asArrayOrNull() ?: JsonArray(emptyList())
        val basePath = if (dirIdValue == "0") "/" else "/$dirIdValue"
        val entries = mutableListOf<DriveEntry>()
        for (raw in rawList) {
            val item = raw.asObjectOrNull() ?: continue
            val id = (item["FileId"] ?: item["fileId"]).rawText()
            val name = (item["FileName"] ?: item["fileName"]).rawText()
            if (id.isEmpty() || !DIR_ID_RE.matches(id) || name.isEmpty()) continue

            val typeText = (item["Type"] ?: item["type"]).rawText()
            val typeNum = typeText.toDoubleOrNull()?.takeIf { it.isFinite() }
            val isDir = typeNum == 1.0
            val sizeBytes = (item["Size"] ?: item["size"]).rawLong()?.takeIf { it >= 0L } ?: 0L
            val updatedAt = parseTimestamp(
                item["UpdateAt"] ?: item["updateAt"] ?: item["CreateAt"] ?: item["createAt"]
            )
            val parentId = (item["ParentFileId"] ?: item["parentFileId"]).rawText().ifEmpty { dirIdValue }
            val etag = (item["Etag"] ?: item["etag"]).rawText()
            val s3KeyFlag = (
                item["S3KeyFlag"] ?: item["s3KeyFlag"] ?: item["s3keyFlag"]
                ).rawText()

            setCachedMeta(
                id,
                CachedMeta(
                    etag = etag,
                    s3KeyFlag = s3KeyFlag,
                    type = typeNum?.toInt() ?: if (isDir) 1 else 0,
                    size = sizeBytes,
                    fileName = name
                )
            )

            val entryPath = if (basePath == "/") "/$name" else "$basePath/$name"
            entries.add(
                DriveEntry(
                    id = id,
                    name = name,
                    path = entryPath,
                    isDir = isDir,
                    sizeBytes = if (isDir) 0L else sizeBytes,
                    updatedAtEpochMs = updatedAt,
                    parentId = parentId,
                    panId = PanId.PAN123,
                    driverId = this.id
                )
            )
        }
        entries.sortWith(compareBy<DriveEntry> { !it.isDir })

        val rawNext = data["Next"]?.takeUnless { it is JsonNull } ?: data["next"]?.takeUnless { it is JsonNull }
        val hasExplicitNext = rawNext != null
        val nextStr = rawNext.rawText()
        val hasNext = hasExplicitNext && nextStr.isNotEmpty() && nextStr != "-1" && nextStr != "0"
        val hasMore = if (hasExplicitNext) hasNext else rawList.size >= DEFAULT_PAGE_SIZE

        val breadcrumbs = mutableListOf(Breadcrumb("全部文件", "/", "0"))
        if (dirIdValue != "0") {
            breadcrumbs.add(Breadcrumb("当前目录", basePath, dirIdValue))
        }
        return DriveListPage(
            driverId = id,
            path = basePath,
            dirId = dirIdValue,
            breadcrumbs = breadcrumbs,
            entries = entries,
            hasMore = hasMore,
            nextCursor = if (hasMore) "${page + 1}:$nextStr" else null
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
            throw DriverError(DriverErrorCode.INVALID_INPUT, "123 云盘文件标识不合法", retryable = false)
        }
        val creds = requireCredentials()
        val cached = getCachedMeta(entry.id)
        val meta = cached ?: CachedMeta(
            etag = "",
            s3KeyFlag = "",
            type = 0,
            size = entry.sizeBytes.takeIf { it > 0L } ?: 0L,
            fileName = entry.name
        )

        val numericId = entry.id.toLongOrNull()
        val fileIdElement: JsonElement =
            if (numericId != null && numericId >= -MAX_SAFE_INTEGER && numericId <= MAX_SAFE_INTEGER) {
                JsonPrimitive(numericId)
            } else {
                JsonPrimitive(entry.id)
            }
        val payload = buildJsonObject {
            put("driveId", 0)
            put("etag", meta.etag)
            put("fileId", fileIdElement)
            put("s3keyFlag", meta.s3KeyFlag)
            put("type", meta.type)
            put("fileName", meta.fileName)
            put("size", meta.size)
        }
        val endpoint = buildUrl(options.apiBaseUrl, "/api/v2/file/download_info", "123 云盘直链服务地址无效")
        val record = fetchAuthedJson(endpoint, "POST", buildHeaders(creds, endpoint, isJson = true), payload.toString())
        val data = record["data"].asObjectOrNull() ?: JsonObject(emptyMap())
        val rawUrl = extractRawDownloadUrl(data)
        if (rawUrl == null) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到可下载的 123 云盘文件直链", retryable = false)
        }
        val validated = try {
            UrlGuard.validateDownloadUrl(
                rawUrl = rawUrl,
                panLabel = displayName,
                allowedHostSuffixes = options.allowedDownloadHostSuffixes,
                allowCleartextTestHosts = options.allowCleartextTestHosts
            )
        } catch (e: DriverError) {
            throw DriverError(DriverErrorCode.UNKNOWN, e.message, retryable = false)
        }
        val sizeBytes = meta.size.takeIf { it > 0L }
            ?: entry.sizeBytes.takeIf { it > 0L }
        val fileName = entry.name.trim().ifEmpty { meta.fileName.trim() }.ifEmpty { "download" }
        return DownloadLinkResult(
            url = validated.url,
            fileName = fileName,
            sizeBytes = sizeBytes,
            // Never forward Authorization or LoginUuid headers to CDN download URLs.
            headers = emptyMap(),
            recommendedThreads = PanId.PAN123.defaultThreads
        )
    }

    suspend fun logout(): Boolean {
        synchronized(metaCache) { metaCache.clear() }
        options.clearCredentials()
        return true
    }

    private suspend fun readCredentials(): Pan123Credentials? = try {
        options.getCredentials()
    } catch (_: Exception) {
        null
    }

    private suspend fun requireCredentials(): ResolvedCredentials {
        val creds = readCredentials()
        if (creds == null || !isValidToken(creds.authorToken)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "123 云盘未登录，请先登录", retryable = false)
        }
        return ResolvedCredentials(
            authorToken = creds.authorToken.trim(),
            loginUuid = sanitizeHeaderValue(creds.loginUuid)
        )
    }

    private suspend fun buildHeaders(
        creds: ResolvedCredentials,
        requestUrl: String,
        isJson: Boolean
    ): Map<String, String> {
        val headers = linkedMapOf(
            "Authorization" to "Bearer ${creds.authorToken}",
            "Platform" to "web",
            "App-Version" to Pan123DriverOptions.PAN123_APP_VERSION,
            "LoginUuid" to creds.loginUuid,
            "User-Agent" to Pan123DriverOptions.PAN123_USER_AGENT,
            "Accept" to "application/json"
        )
        if (isJson) {
            headers["Content-Type"] = "application/json; charset=UTF-8"
        }
        val cookie = sanitizeHeaderValue(cookieFor(requestUrl))
        if (cookie.isNotEmpty()) {
            headers["Cookie"] = cookie
        }
        return headers
    }

    private suspend fun cookieFor(url: String): String = try {
        options.getCookieHeader(url)
    } catch (_: Exception) {
        ""
    }

    private fun sanitizeHeaderValue(value: String?): String {
        val trimmed = value?.trim().orEmpty()
        if (trimmed.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(trimmed)) return ""
        return trimmed
    }

    private fun setCachedMeta(id: String, meta: CachedMeta) {
        synchronized(metaCache) { metaCache[id] = meta }
    }

    private fun getCachedMeta(id: String): CachedMeta? = synchronized(metaCache) { metaCache[id] }

    private fun extractRawDownloadUrl(data: JsonObject): String? {
        val directCandidate = (
            data["DownloadUrl"] ?: data["downloadUrl"] ?: data["DownloadURL"]
            ).rawText()
        if (directCandidate.isNotEmpty()) {
            return decodeBase64ParamsUrl(directCandidate)
        }
        val dispatchList = data["dispatchList"].asArrayOrNull() ?: JsonArray(emptyList())
        val downloadPath = data.string("downloadPath")?.trim().orEmpty()
        if (dispatchList.isNotEmpty() && downloadPath.isNotEmpty()) {
            val first = dispatchList.first().asObjectOrNull()
            val prefix = first.string("prefix")?.trim().orEmpty()
            val combined = prefix + downloadPath
            if (combined.isNotEmpty()) {
                return decodeBase64ParamsUrl(combined)
            }
        }
        return null
    }

    private fun decodeBase64ParamsUrl(rawUrl: String): String {
        return try {
            val parsed = rawUrl.toHttpUrlOrNull() ?: return rawUrl
            val params = parsed.queryParameter("params") ?: return rawUrl
            if (params.isEmpty()) return rawUrl
            val normalized = params.replace('-', '+').replace('_', '/')
            val padded = normalized.padEnd(((normalized.length + 3) / 4) * 4, '=')
            val decoded = String(Base64.getDecoder().decode(padded), Charsets.UTF_8).trim()
            if (decoded.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(decoded)) return rawUrl
            val decodedUrl = decoded.toHttpUrlOrNull() ?: return rawUrl
            if (decodedUrl.scheme == "https") decodedUrl.toString() else rawUrl
        } catch (_: Exception) {
            rawUrl
        }
    }

    private suspend fun fetchAuthedJson(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String? = null
    ): JsonObject {
        val raw = fetchRawJson(url, method, headers, body)
        val apiCode = toNumericCode(raw.body?.get("code"))
        if (raw.status == 401 || apiCode == 401L || apiCode == 5112L) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "123 云盘登录已过期，请重新登录", retryable = false)
        }
        if (apiCode == 5113L) {
            throw DriverError(DriverErrorCode.RATE_LIMITED, "123 云盘本月免费流量已用尽", retryable = false)
        }
        if (raw.status == 403) {
            throw DriverError(DriverErrorCode.UNKNOWN, "无权限访问该 123 云盘资源", retryable = false)
        }
        if (raw.status == 429) {
            throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
        }
        if (raw.status == 404) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到目标 123 云盘文件或目录", retryable = false)
        }
        if (raw.status !in 200..299) {
            throw DriverError(DriverErrorCode.UNKNOWN, "123 云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        val parsed = raw.body
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "123 云盘返回数据异常", retryable = true)
        if (apiCode != null && apiCode != 0L) {
            throw DriverError(DriverErrorCode.UNKNOWN, "123 云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        return parsed
    }

    private suspend fun fetchRawJson(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String? = null
    ): RawResponse {
        val builder = try {
            Request.Builder().url(url)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "123 云盘服务地址无效", retryable = false)
        }
        headers.forEach { (key, value) -> builder.header(key, value) }
        val request = if (method.equals("POST", ignoreCase = true)) {
            // Content-Type is set explicitly by buildHeaders so the desktop casing is preserved.
            builder.post((body ?: "").toRequestBody(null)).build()
        } else {
            builder.method(method, null).build()
        }
        val response = try {
            client.newCall(request).awaitDriverResponse()
        } catch (e: CancellationException) {
            throw e
        } catch (e: IOException) {
            throw driverNetworkError(displayName, e)
        }
        response.use { resp ->
            val status = resp.code
            val text = try {
                resp.readBodyText()
            } catch (e: IOException) {
                if (status in 200..299) {
                    throw DriverError(
                        DriverErrorCode.NETWORK,
                        "123 云盘网络请求失败，请稍后重试",
                        retryable = true,
                        cause = e
                    )
                }
                ""
            }
            val parsed = if (text.isBlank()) {
                null
            } else {
                try {
                    DriverJson.parseToJsonElement(text).asObjectOrNull()
                } catch (_: Exception) {
                    null
                }
            }
            if (status in 200..299 && parsed == null) {
                throw DriverError(DriverErrorCode.UNKNOWN, "123 云盘返回数据异常", retryable = true)
            }
            return RawResponse(status, parsed)
        }
    }

    private fun buildUrl(
        baseUrl: String,
        path: String,
        invalidMessage: String,
        query: List<Pair<String, String>> = emptyList()
    ): String {
        val raw = baseUrl.trimEnd('/') + path
        val parsed = raw.toHttpUrlOrNull()
            ?: throw DriverError(DriverErrorCode.UNKNOWN, invalidMessage, retryable = false)
        if (query.isEmpty()) return parsed.toString()
        return parsed.newBuilder().apply {
            query.forEach { (key, value) -> addQueryParameter(key, value) }
        }.build().toString()
    }

    private fun toNumericCode(value: JsonElement?): Long? {
        val primitive = value as? JsonPrimitive ?: return null
        if (primitive is JsonNull) return null
        val raw = primitive.content.trim()
        if (raw.isEmpty()) return null
        if (primitive.isString && !Regex("^\\d+$").matches(raw)) return null
        return raw.toLongOrNull()
    }

    private fun JsonElement?.rawText(): String {
        val primitive = this as? JsonPrimitive ?: return ""
        if (primitive is JsonNull) return ""
        return primitive.content.trim()
    }

    private fun JsonElement?.rawLong(): Long? {
        val primitive = this as? JsonPrimitive ?: return null
        if (primitive is JsonNull) return null
        val raw = primitive.content.trim()
        return raw.toLongOrNull() ?: raw.toDoubleOrNull()?.takeIf { it.isFinite() }?.toLong()
    }

    private fun parseTimestamp(value: JsonElement?): Long {
        val primitive = value as? JsonPrimitive ?: return 0L
        if (primitive is JsonNull) return 0L
        val raw = primitive.content.trim()
        if (raw.isEmpty()) return 0L
        raw.toLongOrNull()?.let { numeric ->
            if (numeric <= 0L) return 0L
            return if (numeric < 1_000_000_000_000L) numeric * 1000L else numeric
        }
        return parseIsoTimestamp(raw)
    }

    private fun parseIsoTimestamp(raw: String): Long {
        val value = raw.trim()
        if (value.isEmpty()) return 0L
        return try {
            OffsetDateTime.parse(value).toInstant().toEpochMilli().takeIf { it > 0L } ?: 0L
        } catch (_: Exception) {
            try {
                Instant.parse(value).toEpochMilli().takeIf { it > 0L } ?: 0L
            } catch (_: Exception) {
                0L
            }
        }
    }

    private fun isValidToken(value: String?): Boolean {
        val trimmed = value?.trim().orEmpty()
        return trimmed.isNotEmpty() && trimmed.length <= MAX_TOKEN_LENGTH &&
            !UrlGuard.CONTROL_CHARS.containsMatchIn(trimmed)
    }

    private companion object {
        val DIR_ID_RE = Regex("^\\d{1,32}$")
        const val DEFAULT_PAGE_SIZE = 100
        const val MAX_TOKEN_LENGTH = 4096
        const val MAX_CACHE_ENTRIES = 2000
        const val MAX_SAFE_INTEGER = 9007199254740991L
    }
}
