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
import com.linkswift.core.model.ServerSpeedCapDetector
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
import java.util.concurrent.TimeUnit

class QuarkDriverOptions(
    val getCookieHeader: suspend (String) -> String,
    val hasAuthCookies: suspend () -> Boolean,
    val clearAuthCookies: suspend () -> Unit = {},
    val httpClient: OkHttpClient = OkHttpClient(),
    val apiBaseUrl: String = DEFAULT_API_BASE,
    val socialBaseUrl: String = DEFAULT_SOCIAL_BASE,
    val now: () -> Long = System::currentTimeMillis,
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDownloadHostSuffixes: List<String> = DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES,
    val credentialHostSuffixes: List<String> = DEFAULT_CREDENTIAL_SUFFIXES
) {
    companion object {
        const val DEFAULT_API_BASE = "https://drive-pc.quark.cn"
        const val DEFAULT_SOCIAL_BASE = "https://drive-social-api.quark.cn"
        val DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES = listOf(".quark.cn", ".uc.cn", ".myquark.cn", ".aliyuncs.com")
        val DEFAULT_CREDENTIAL_SUFFIXES = listOf(".quark.cn", ".uc.cn")
        const val QUARK_REFERER = "https://pan.quark.cn/"
    }
}

class QuarkDriver(private val options: QuarkDriverOptions) : PanDriver {
    override val id: String = "quark"
    override val panId: PanId = PanId.QUARK
    override val displayName: String = "夸克网盘"
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = true,
        // Phase 1 interface only exposes listDir; no search endpoint is wired yet.
        search = false,
        directDownload = true,
        shareResolve = false,
        authKind = AuthKind.COOKIE
    )

    private data class CachedToken(val token: String, val expiresAtEpochMs: Long)

    private val client: OkHttpClient = options.httpClient.newBuilder()
        .apply { if (options.timeoutMs > 0L) callTimeout(options.timeoutMs, TimeUnit.MILLISECONDS) }
        .build()
    private val tokenMutex = Mutex()
    @Volatile
    private var tokenCache: CachedToken? = null

    override suspend fun checkAuth(): DriverAuthStatus {
        val hasAuth = try {
            options.hasAuthCookies()
        } catch (_: Exception) {
            false
        }
        if (!hasAuth) return DriverAuthStatus(false, "夸克网盘未登录，请先登录")
        val cookieHeader = try {
            options.getCookieHeader(options.apiBaseUrl)
        } catch (_: Exception) {
            ""
        }
        return if (hasPuus(cookieHeader)) {
            DriverAuthStatus(true, "已登录夸克网盘")
        } else {
            DriverAuthStatus(false, "夸克网盘未登录，请先登录")
        }
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val dirIdValue = dirId?.trim()?.takeIf { it.isNotEmpty() } ?: "0"
        if (!DIR_ID_RE.matches(dirIdValue)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "夸克网盘目录标识不合法", retryable = false)
        }
        val cookieHeader = requireCookieHeader()
        val page = cursor?.trim()?.toIntOrNull()?.takeIf { it >= 1 } ?: 1
        val endpointUrl = buildUrl(
            options.apiBaseUrl,
            "/1/clouddrive/file/sort",
            listOf(
                "pr" to "ucpro",
                "fr" to "pc",
                "uc_param_str" to "",
                "pdir_fid" to dirIdValue,
                "_page" to page.toString(),
                "_size" to DEFAULT_PAGE_SIZE.toString(),
                "_fetch_total" to "1",
                "_fetch_sub_dirs" to "0",
                "_sort" to "file_type:asc,file_name:asc"
            )
        )
        val record = fetchJson(endpointUrl, "GET", baseHeaders(cookieHeader))
        val data = record["data"].asObjectOrNull() ?: JsonObject(emptyMap())
        val rawList = data["list"].asArrayOrNull() ?: JsonArray(emptyList())
        val basePath = if (dirIdValue == "0") "/" else "/$dirIdValue"
        val entries = mutableListOf<DriveEntry>()
        for (raw in rawList) {
            val item = raw.asObjectOrNull() ?: continue
            val fid = item.string("fid")?.takeIf { it.isNotBlank() }
                ?: item.long("fid")?.toString()
                ?: continue
            val name = item.string("file_name")?.takeIf { it.isNotEmpty() } ?: continue
            val isDir = item.bool("dir") ?: false
            val sizeBytes = item.long("size")?.takeIf { it >= 0L } ?: 0L
            val updatedAt = item.long("updated_at")?.takeIf { it > 0L } ?: 0L
            val parentId = item.string("pdir_fid") ?: dirIdValue
            val entryPath = if (basePath == "/") "/$name" else "$basePath/$name"
            entries.add(
                DriveEntry(
                    id = fid,
                    name = name,
                    path = entryPath,
                    isDir = isDir,
                    sizeBytes = if (isDir) 0L else sizeBytes,
                    updatedAtEpochMs = updatedAt,
                    parentId = parentId,
                    panId = PanId.QUARK,
                    driverId = id
                )
            )
        }
        entries.sortWith(compareBy<DriveEntry> { !it.isDir })
        val metadata = record["metadata"].asObjectOrNull()
        val total = metadata.long("_total")
        val hasMore = if (total != null && total >= 0L) {
            page.toLong() * DEFAULT_PAGE_SIZE < total
        } else {
            rawList.size >= DEFAULT_PAGE_SIZE
        }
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
            throw DriverError(DriverErrorCode.INVALID_INPUT, "夸克网盘文件标识不合法", retryable = false)
        }
        val cookieHeader = requireCookieHeader()
        val token = acquireSocialToken(cookieHeader)
        val downloadUrl = buildUrl(
            options.apiBaseUrl,
            "/1/clouddrive/file/download",
            listOf("pr" to "ucpro", "fr" to "pc", "sys" to "win32", "ve" to "6.9.7.761")
        )
        val body = buildJsonObject {
            put("fids", JsonArray(listOf(JsonPrimitive(entry.id))))
            put("speedup_session", "")
            put("token", token)
        }.toString()
        val record = try {
            fetchJson(
                downloadUrl,
                "POST",
                baseHeaders(cookieHeader) + ("Content-Type" to "application/json"),
                body
            )
        } catch (e: CancellationException) {
            clearTokenCache()
            throw e
        } catch (e: Exception) {
            clearTokenCache()
            throw e
        }
        val dataList = record["data"].asArrayOrNull() ?: JsonArray(emptyList())
        val objectItems = dataList.mapNotNull { it.asObjectOrNull() }
        var matched = objectItems.firstOrNull { it.string("fid") == entry.id }
        if (matched == null && objectItems.isNotEmpty()) {
            val first = objectItems.first()
            val firstFid = first.string("fid")
            if (firstFid.isNullOrEmpty()) {
                matched = first
            } else {
                throw DriverError(DriverErrorCode.UNKNOWN, "夸克网盘返回的下载文件标识不匹配", retryable = false)
            }
        }
        val rawDownloadUrl = matched?.string("download_url")?.trim().orEmpty()
        if (rawDownloadUrl.isEmpty()) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到可下载的夸克文件直链", retryable = false)
        }
        val validated = try {
            UrlGuard.validateDownloadUrl(
                rawUrl = rawDownloadUrl,
                panLabel = displayName,
                allowedHostSuffixes = options.allowedDownloadHostSuffixes,
                credentialHostSuffixes = options.credentialHostSuffixes,
                allowCleartextTestHosts = options.allowCleartextTestHosts
            )
        } catch (e: DriverError) {
            throw DriverError(DriverErrorCode.UNKNOWN, e.message ?: "夸克网盘返回的下载直链无效", retryable = false)
        }
        val sizeBytes = matched.long("size")?.takeIf { it > 0L }
            ?: entry.sizeBytes.takeIf { it > 0L }
        val fileName = entry.name.trim().ifEmpty {
            matched.string("file_name")?.trim().orEmpty()
        }.ifEmpty { "download" }
        val headers = linkedMapOf(
            "User-Agent" to PanAccelerationPolicies.QUARK_DOWNLOAD_UA,
            "Referer" to QuarkDriverOptions.QUARK_REFERER
        )
        if (validated.forwardCredential) headers["Cookie"] = cookieHeader
        return DownloadLinkResult(
            url = validated.url,
            fileName = fileName,
            sizeBytes = sizeBytes,
            headers = headers,
            recommendedThreads = PanId.QUARK.defaultThreads,
            serverSpeedCapHint = ServerSpeedCapDetector.hint(PanId.QUARK, validated.url)
        )
    }

    suspend fun logout(): Boolean {
        clearTokenCache()
        options.clearAuthCookies()
        return true
    }

    private suspend fun requireCookieHeader(): String {
        val authenticated = try {
            options.hasAuthCookies()
        } catch (_: Exception) {
            false
        }
        if (!authenticated) {
            clearTokenCache()
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "夸克网盘未登录，请先登录", retryable = false)
        }
        val cookieHeader = try {
            options.getCookieHeader(options.apiBaseUrl).trim()
        } catch (_: Exception) {
            ""
        }
        if (cookieHeader.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(cookieHeader) || !hasPuus(cookieHeader)) {
            clearTokenCache()
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "夸克网盘未登录，请先登录", retryable = false)
        }
        return cookieHeader
    }

    private fun hasPuus(cookieHeader: String): Boolean {
        if (cookieHeader.isBlank()) return false
        return cookieHeader.split(';').any { pair ->
            val eq = pair.indexOf('=')
            if (eq <= 0) return@any false
            val name = pair.substring(0, eq).trim()
            val value = pair.substring(eq + 1).trim()
            name == "__puus" && value.isNotEmpty()
        }
    }

    private suspend fun acquireSocialToken(cookieHeader: String): String {
        val bufferMs = 60_000L
        tokenCache?.let { cached ->
            if (cached.expiresAtEpochMs > options.now() + bufferMs) return cached.token
        }
        return tokenMutex.withLock {
            tokenCache?.let { cached ->
                if (cached.expiresAtEpochMs > options.now() + bufferMs) return@withLock cached.token
            }
            tokenCache = null
            val time = options.now() / 1000L
            val body = buildJsonObject {
                put("conversation_id", "300000$time")
                put("conversation_type", 3)
                put("msg_id", "${time}000")
            }.toString()
            val endpoint = buildUrl(
                options.socialBaseUrl,
                "/1/clouddrive/chat/conv/file/acquire_dl_token",
                listOf(
                    "pr" to "ucpro",
                    "fr" to "pc",
                    "sys" to "win32",
                    "ve" to "6.9.7.761",
                    "fr" to "win",
                    "la" to "zh-CN",
                    "ch" to "pckk@product_guanwan"
                )
            )
            val record = try {
                fetchJson(
                    endpoint,
                    "POST",
                    baseHeaders(cookieHeader) + ("Content-Type" to "application/json"),
                    body
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: DriverError) {
                clearTokenCache()
                if (e.code == DriverErrorCode.AUTH_EXPIRED) throw e
                return@withLock ""
            } catch (_: Exception) {
                clearTokenCache()
                return@withLock ""
            }
            val data = record["data"].asObjectOrNull() ?: JsonObject(emptyMap())
            val token = data.string("token")?.trim().orEmpty()
            if (token.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(token)) {
                tokenCache = null
                return@withLock ""
            }
            val rawExpired = data.long("expired_timestamp")
            if (rawExpired != null && rawExpired > 0L) {
                val expiresAt = if (rawExpired < 1_000_000_000_000L) rawExpired * 1000L else rawExpired
                if (expiresAt > options.now() + bufferMs) {
                    tokenCache = CachedToken(token, expiresAt)
                }
            }
            token
        }
    }

    private suspend fun fetchJson(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String? = null
    ): JsonObject {
        val builder = try {
            Request.Builder().url(url)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "夸克网盘服务地址无效", retryable = false)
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
            val code = resp.code
            if (code == 401 || code == 403) {
                clearTokenCache()
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "夸克网盘登录已过期，请重新登录", retryable = false)
            }
            if (code == 429) {
                throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
            }
            if (code !in 200..299) {
                throw DriverError(DriverErrorCode.UNKNOWN, "夸克网盘服务暂时不可用，请稍后重试", retryable = true)
            }
            val text = try {
                resp.readBodyText()
            } catch (e: IOException) {
                throw DriverError(DriverErrorCode.NETWORK, "夸克网盘网络请求失败，请稍后重试", retryable = true, cause = e)
            }
            val parsed = try {
                DriverJson.parseToJsonElement(text)
            } catch (_: Exception) {
                throw DriverError(DriverErrorCode.UNKNOWN, "夸克网盘返回数据异常", retryable = true)
            }
            val record = parsed.asObjectOrNull()
                ?: throw DriverError(DriverErrorCode.UNKNOWN, "夸克网盘返回数据异常", retryable = true)
            val status = record.long("status")
            val apiCode = record.long("code")
            if (status == 401L || apiCode == 31001L || apiCode == 41001L) {
                clearTokenCache()
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "夸克网盘登录已过期，请重新登录", retryable = false)
            }
            if (status == 403L) {
                throw DriverError(DriverErrorCode.UNKNOWN, "无权限访问该夸克网盘资源", retryable = false)
            }
            if (status == 429L) {
                throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
            }
            if ((status != null && status >= 400L) || (apiCode != null && apiCode != 0L)) {
                throw DriverError(DriverErrorCode.UNKNOWN, "夸克网盘服务暂时不可用，请稍后重试", retryable = true)
            }
            return record
        }
    }

    private fun baseHeaders(cookieHeader: String): Map<String, String> = mapOf(
        "User-Agent" to PanAccelerationPolicies.QUARK_DOWNLOAD_UA,
        "Referer" to QuarkDriverOptions.QUARK_REFERER,
        "Cookie" to cookieHeader,
        "Accept" to "application/json"
    )

    private fun buildUrl(baseUrl: String, path: String, query: List<Pair<String, String>>): String {
        val raw = baseUrl.trimEnd('/') + path
        val parsed = raw.toHttpUrlOrNull()
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "夸克网盘服务地址无效", retryable = false)
        return parsed.newBuilder().apply {
            query.forEach { (key, value) -> addQueryParameter(key, value) }
        }.build().toString()
    }

    private fun clearTokenCache() {
        tokenCache = null
    }

    private companion object {
        val DIR_ID_RE = Regex("^[A-Za-z0-9_-]{1,64}$")
        const val DEFAULT_PAGE_SIZE = 100
        val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    }
}
