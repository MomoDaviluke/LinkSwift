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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.time.Instant
import java.time.OffsetDateTime
import java.util.concurrent.TimeUnit

/**
 * 阿里云盘 OAuth 凭据。调用方通过回调与 `DriverAuthStore` 读写
 * （例如 `getCredentials = { store.getOAuth(PanId.ALIYUN)?.toAliyunCredentials() }`）。
 */
@Serializable
data class AliyunCredentials(
    val accessToken: String,
    val tokenType: String = "Bearer",
    val refreshToken: String? = null,
    val defaultDriveId: String? = null,
    val resourceDriveId: String? = null,
    val expireTime: String? = null
)

/**
 * 对齐桌面端 `desktop/src/main/drivers/aliyun-driver.ts` 的选项与端点。
 * `authBaseUrl` / `userBaseUrl` / `apiBaseUrl` 均可覆盖以便 MockWebServer 离线测试。
 */
class AliyunDriverOptions(
    val getCredentials: suspend () -> AliyunCredentials?,
    val saveCredentials: suspend (AliyunCredentials) -> Unit,
    val clearCredentials: suspend () -> Unit = {},
    val httpClient: OkHttpClient = OkHttpClient(),
    val authBaseUrl: String = DEFAULT_AUTH_BASE,
    val userBaseUrl: String = DEFAULT_USER_BASE,
    val apiBaseUrl: String = DEFAULT_API_BASE,
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDownloadHostSuffixes: List<String> = DEFAULT_ALLOWED_DL_SUFFIXES
) {
    companion object {
        const val DEFAULT_AUTH_BASE = "https://auth.alipan.com"
        const val DEFAULT_USER_BASE = "https://user.alipan.com"
        const val DEFAULT_API_BASE = "https://api.alipan.com"
        const val ALIYUN_REFERER = "https://www.alipan.com/"
        const val ALIYUN_CANARY = "client=windows,app=adrive,version=v6.0.0"
        val DEFAULT_ALLOWED_DL_SUFFIXES = listOf(
            ".alipan.com",
            ".aliyundrive.com",
            ".aliyundrive.net",
            ".aliyuncs.com",
            ".alicdn.com"
        )
    }
}

class AliyunDriver(private val options: AliyunDriverOptions) : PanDriver {
    override val id: String = "aliyun"
    override val panId: PanId = PanId.ALIYUN
    override val displayName: String = "阿里云盘"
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
    private val refreshMutex = Mutex()
    private val driveIdMutex = Mutex()

    private data class RawResponse(val status: Int, val body: JsonObject?)

    override suspend fun checkAuth(): DriverAuthStatus {
        val creds = readCredentials()
        return if (creds != null && isValidToken(creds.accessToken)) {
            DriverAuthStatus(true, "已登录阿里云盘")
        } else {
            DriverAuthStatus(false, "阿里云盘未登录，请先登录")
        }
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val dirIdValue = dirId?.trim()?.takeIf { it.isNotEmpty() } ?: "root"
        if (!DIR_ID_RE.matches(dirIdValue)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "阿里云盘目录标识不合法", retryable = false)
        }
        val creds = requireCredentials()
        val driveId = resolveDriveId(creds)
        val marker = cursor?.trim().orEmpty()
        val payload = buildJsonObject {
            put("drive_id", driveId)
            put("parent_file_id", dirIdValue)
            put("limit", DEFAULT_PAGE_SIZE)
            put("marker", marker)
            put("order_by", "name")
            put("order_direction", "ASC")
        }
        val record = fetchAuthedJson(
            buildUrl(options.apiBaseUrl, "/adrive/v3/file/list", "阿里云盘服务地址无效"),
            payload
        )
        val rawList = record["items"].asArrayOrNull() ?: JsonArray(emptyList())
        val basePath = if (dirIdValue == "root") "/" else "/$dirIdValue"
        val entries = mutableListOf<DriveEntry>()
        for (raw in rawList) {
            val item = raw.asObjectOrNull() ?: continue
            val fileId = item.string("file_id")?.takeIf { it.isNotBlank() } ?: continue
            val name = item.string("name")?.takeIf { it.isNotEmpty() } ?: continue
            val isDir = item.string("type") == "folder"
            val sizeBytes = item.long("size")?.takeIf { it >= 0L } ?: 0L
            val updatedAt = parseIsoTimestamp(item.string("updated_at"))
            val parentId = item.string("parent_file_id") ?: dirIdValue
            val entryPath = if (basePath == "/") "/$name" else "$basePath/$name"
            entries.add(
                DriveEntry(
                    id = fileId,
                    name = name,
                    path = entryPath,
                    isDir = isDir,
                    sizeBytes = if (isDir) 0L else sizeBytes,
                    updatedAtEpochMs = updatedAt,
                    parentId = parentId,
                    panId = PanId.ALIYUN,
                    driverId = id
                )
            )
        }
        entries.sortWith(compareBy<DriveEntry> { !it.isDir })
        val nextMarker = record.string("next_marker")?.trim().orEmpty()
        val hasMore = nextMarker.isNotEmpty()
        val breadcrumbs = mutableListOf(Breadcrumb("全部文件", "/", "root"))
        if (dirIdValue != "root") {
            breadcrumbs.add(Breadcrumb("当前目录", basePath, dirIdValue))
        }
        return DriveListPage(
            driverId = id,
            path = basePath,
            dirId = dirIdValue,
            breadcrumbs = breadcrumbs,
            entries = entries,
            hasMore = hasMore,
            nextCursor = if (hasMore) nextMarker else null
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
            throw DriverError(DriverErrorCode.INVALID_INPUT, "阿里云盘文件标识不合法", retryable = false)
        }
        val creds = requireCredentials()
        val driveId = resolveDriveId(creds)
        val record = fetchAuthedJson(
            buildUrl(options.apiBaseUrl, "/v2/file/get_download_url", "阿里云盘直链服务地址无效"),
            buildJsonObject {
                put("drive_id", driveId)
                put("file_id", entry.id)
            }
        )
        val rawUrl = record.string("url")?.trim().orEmpty()
        if (rawUrl.isEmpty()) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到可下载的阿里云盘文件直链", retryable = false)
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
        val sizeBytes = record.long("size")?.takeIf { it > 0L }
            ?: entry.sizeBytes.takeIf { it > 0L }
        val fileName = entry.name.trim().ifEmpty { "download" }
        return DownloadLinkResult(
            url = validated.url,
            fileName = fileName,
            sizeBytes = sizeBytes,
            headers = mapOf("Referer" to AliyunDriverOptions.ALIYUN_REFERER),
            recommendedThreads = PanId.ALIYUN.defaultThreads
        )
    }

    suspend fun logout(): Boolean {
        options.clearCredentials()
        return true
    }

    private suspend fun readCredentials(): AliyunCredentials? = try {
        options.getCredentials()
    } catch (_: Exception) {
        null
    }

    private suspend fun requireCredentials(): AliyunCredentials {
        val creds = readCredentials()
        if (creds == null || !isValidToken(creds.accessToken)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "阿里云盘未登录，请先登录", retryable = false)
        }
        val tokenType = creds.tokenType.trim().takeIf {
            it.isNotEmpty() && !UrlGuard.CONTROL_CHARS.containsMatchIn(it)
        } ?: "Bearer"
        return creds.copy(accessToken = creds.accessToken.trim(), tokenType = tokenType)
    }

    private suspend fun resolveDriveId(initialCreds: AliyunCredentials): String {
        cachedDriveId(initialCreds)?.let { return it }
        return driveIdMutex.withLock {
            val latestBefore = readCredentials() ?: initialCreds
            cachedDriveId(latestBefore)?.let { return@withLock it }
            val record = fetchAuthedJson(
                buildUrl(options.userBaseUrl, "/v2/user/get", "阿里云盘服务地址无效"),
                JsonObject(emptyMap())
            )
            val defaultDriveId = record.string("default_drive_id")?.trim()?.takeIf { it.isNotEmpty() }
            val resourceDriveId = record.string("resource_drive_id")?.trim()?.takeIf { it.isNotEmpty() }
            val chosen = defaultDriveId ?: resourceDriveId
            if (chosen.isNullOrBlank() || !DIR_ID_RE.matches(chosen)) {
                throw DriverError(DriverErrorCode.UNKNOWN, "未能获取阿里云盘空间标识", retryable = false)
            }
            val latest = readCredentials() ?: initialCreds
            options.saveCredentials(
                latest.copy(
                    defaultDriveId = defaultDriveId ?: latest.defaultDriveId,
                    resourceDriveId = resourceDriveId ?: latest.resourceDriveId
                )
            )
            chosen
        }
    }

    private fun cachedDriveId(creds: AliyunCredentials): String? {
        val cached = creds.defaultDriveId?.trim()?.takeIf { it.isNotEmpty() }
            ?: creds.resourceDriveId?.trim()?.takeIf { it.isNotEmpty() }
        return cached?.takeIf { DIR_ID_RE.matches(it) }
    }

    private suspend fun refreshAccessToken(creds: AliyunCredentials): AliyunCredentials {
        val refreshToken = creds.refreshToken?.trim().orEmpty()
        if (refreshToken.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(refreshToken)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "阿里云盘登录已过期，请重新登录", retryable = false)
        }
        return refreshMutex.withLock {
            val latest = readCredentials()
            if (latest != null && isValidToken(latest.accessToken) &&
                latest.accessToken.trim() != creds.accessToken
            ) {
                return@withLock latest
            }
            val raw = fetchRawJson(
                buildUrl(options.authBaseUrl, "/v2/account/token", "阿里云盘认证服务地址无效"),
                "POST",
                mapOf(
                    "X-Canary" to AliyunDriverOptions.ALIYUN_CANARY,
                    "Referer" to AliyunDriverOptions.ALIYUN_REFERER,
                    "Content-Type" to "application/json",
                    "Accept" to "application/json"
                ),
                buildJsonObject {
                    put("grant_type", "refresh_token")
                    put("refresh_token", refreshToken)
                }.toString()
            )
            val body = raw.body
            val newAccessToken = body.string("access_token")?.trim().orEmpty()
            if (raw.status !in 200..299 || body == null || !isValidToken(newAccessToken)) {
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "阿里云盘登录已过期，请重新登录", retryable = false)
            }
            val nextTokenType = body.string("token_type")?.trim()?.takeIf {
                it.isNotEmpty() && !UrlGuard.CONTROL_CHARS.containsMatchIn(it)
            } ?: creds.tokenType.takeIf { it.isNotBlank() } ?: "Bearer"
            val rawRefreshToken = body.string("refresh_token")?.trim().orEmpty()
            val nextRefreshToken = if (isValidToken(rawRefreshToken)) rawRefreshToken else refreshToken
            val nextExpireTime = body.string("expire_time")?.trim()?.takeIf { it.isNotEmpty() }
                ?: creds.expireTime
            val baseline = readCredentials() ?: creds
            val updated = baseline.copy(
                accessToken = newAccessToken,
                tokenType = nextTokenType,
                refreshToken = nextRefreshToken,
                expireTime = nextExpireTime
            )
            options.saveCredentials(updated)
            updated
        }
    }

    private suspend fun fetchAuthedJson(
        url: String,
        payload: JsonObject,
        allowRefresh: Boolean = true
    ): JsonObject {
        val creds = requireCredentials()
        val raw = fetchRawJson(
            url,
            "POST",
            mapOf(
                "Authorization" to "${creds.tokenType} ${creds.accessToken}",
                "X-Canary" to AliyunDriverOptions.ALIYUN_CANARY,
                "Referer" to AliyunDriverOptions.ALIYUN_REFERER,
                "Content-Type" to "application/json",
                "Accept" to "application/json"
            ),
            payload.toString()
        )
        val body = raw.body
        val upstreamCode = body.string("code").orEmpty()
        val isTokenExpired = raw.status == 401 || upstreamCode in TOKEN_EXPIRED_CODES
        if (isTokenExpired) {
            if (allowRefresh) {
                val latest = readCredentials()
                if (latest != null && isValidToken(latest.accessToken) &&
                    latest.accessToken.trim() != creds.accessToken
                ) {
                    return fetchAuthedJson(url, payload, false)
                }
                if (!creds.refreshToken.isNullOrBlank()) {
                    refreshAccessToken(creds)
                    return fetchAuthedJson(url, payload, false)
                }
            }
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "阿里云盘登录已过期，请重新登录", retryable = false)
        }
        if (raw.status == 403 || upstreamCode.startsWith("Forbidden") || upstreamCode.startsWith("AccessDenied")) {
            throw DriverError(DriverErrorCode.UNKNOWN, "无权限访问该阿里云盘资源", retryable = false)
        }
        if (raw.status == 429) {
            throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
        }
        if (raw.status == 404 || upstreamCode.startsWith("NotFound")) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到目标阿里云盘文件或目录", retryable = false)
        }
        if (raw.status !in 200..299) {
            throw DriverError(DriverErrorCode.UNKNOWN, "阿里云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        if (body == null) {
            throw DriverError(DriverErrorCode.UNKNOWN, "阿里云盘返回数据异常", retryable = true)
        }
        if (upstreamCode.isNotEmpty() && upstreamCode != "OK") {
            throw DriverError(DriverErrorCode.UNKNOWN, "阿里云盘服务暂时不可用，请稍后重试", retryable = true)
        }
        return body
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
            throw DriverError(DriverErrorCode.UNKNOWN, "阿里云盘服务地址无效", retryable = false)
        }
        headers.forEach { (key, value) -> builder.header(key, value) }
        val request = if (method.equals("POST", ignoreCase = true)) {
            builder.post((body ?: "").toRequestBody(JSON_MEDIA)).build()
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
                        "阿里云盘网络请求失败，请稍后重试",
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
                throw DriverError(DriverErrorCode.UNKNOWN, "阿里云盘返回数据异常", retryable = true)
            }
            return RawResponse(status, parsed)
        }
    }

    private fun buildUrl(baseUrl: String, path: String, invalidMessage: String): String {
        val raw = baseUrl.trimEnd('/') + path
        return raw.toHttpUrlOrNull()?.toString()
            ?: throw DriverError(DriverErrorCode.UNKNOWN, invalidMessage, retryable = false)
    }

    private fun isValidToken(value: String?): Boolean {
        val trimmed = value?.trim().orEmpty()
        return trimmed.isNotEmpty() && trimmed.length <= MAX_TOKEN_LENGTH &&
            !UrlGuard.CONTROL_CHARS.containsMatchIn(trimmed)
    }

    private fun parseIsoTimestamp(raw: String?): Long {
        val value = raw?.trim().orEmpty()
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

    private companion object {
        val DIR_ID_RE = Regex("^[A-Za-z0-9_-]{1,64}$")
        val TOKEN_EXPIRED_CODES = setOf("AccessTokenInvalid", "AccessTokenExpired")
        const val DEFAULT_PAGE_SIZE = 100
        const val MAX_TOKEN_LENGTH = 4096
        val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    }
}
