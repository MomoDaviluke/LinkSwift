package com.linkswift.core.driver

import com.linkswift.core.auth.IsolatedCookieStore
import com.linkswift.core.auth.PanCookieJar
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

/**
 * UC 网盘驱动，逐项对齐桌面端 `desktop/src/main/drivers/uc-driver.ts`：
 * - 隔离分区 Cookie：传入 [cookieStore] 时自动为 OkHttp 挂载 `PanCookieJar(PanId.UC, ...)`，
 *   并默认从该分区读写 Cookie Header；也可继续使用与 [QuarkDriverOptions] 一致的回调注入。
 * - 下载请求体严格保持 `{ fids }`；不携带 Quark 专属字段，不调用 `acquire_dl_token`，
 *   也不臆测 `sp=` 限速语义。
 * - UC 的默认自适应并发上限对齐桌面端 `PAN_ACCELERATION_POLICIES.uc.threads = 48`。
 */
class UcDriverOptions(
    val cookieStore: IsolatedCookieStore? = null,
    val getCookieHeader: suspend (String) -> String = { url ->
        cookieStore?.cookieHeaderFor(PanId.UC, url).orEmpty()
    },
    val hasAuthCookies: suspend () -> Boolean = {
        cookieStore?.hasAuthCookies(PanId.UC) ?: false
    },
    val clearAuthCookies: suspend () -> Unit = {
        cookieStore?.clearPan(PanId.UC)
    },
    val httpClient: OkHttpClient = OkHttpClient(),
    val apiBaseUrl: String = DEFAULT_API_BASE,
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDownloadHostSuffixes: List<String> = DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES,
    val credentialHostSuffixes: List<String> = DEFAULT_CREDENTIAL_SUFFIXES
) {
    companion object {
        const val DEFAULT_API_BASE = "https://pc-api.uc.cn"
        const val UC_REFERER = "https://drive.uc.cn/"
        const val UC_RECOMMENDED_THREADS = 48
        val DEFAULT_ALLOWED_DOWNLOAD_SUFFIXES = listOf(".uc.cn", ".quark.cn", ".myquark.cn", ".aliyuncs.com")
        val DEFAULT_CREDENTIAL_SUFFIXES = listOf(".uc.cn", ".quark.cn")
    }
}

class UcDriver(private val options: UcDriverOptions) : PanDriver {
    override val id: String = "uc"
    override val panId: PanId = PanId.UC
    override val displayName: String = "UC 网盘"
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = true,
        // Phase 1 接口仅暴露 listDir；UC 搜索端点未在 Android 侧接线。
        search = false,
        directDownload = true,
        shareResolve = false,
        authKind = AuthKind.COOKIE
    )

    private val client: OkHttpClient = options.httpClient.newBuilder()
        .apply {
            if (options.timeoutMs > 0L) callTimeout(options.timeoutMs, TimeUnit.MILLISECONDS)
            options.cookieStore?.let { cookieJar(PanCookieJar(PanId.UC, it)) }
        }
        .build()

    override suspend fun checkAuth(): DriverAuthStatus {
        val hasAuth = try {
            options.hasAuthCookies()
        } catch (_: Exception) {
            false
        }
        if (!hasAuth) return DriverAuthStatus(false, "UC 网盘未登录，请先登录")
        val cookieHeader = try {
            options.getCookieHeader(options.apiBaseUrl)
        } catch (_: Exception) {
            ""
        }
        return if (hasPuus(cookieHeader)) {
            DriverAuthStatus(true, "已登录UC 网盘")
        } else {
            DriverAuthStatus(false, "UC 网盘未登录，请先登录")
        }
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val dirIdValue = dirId?.trim()?.takeIf { it.isNotEmpty() } ?: "0"
        if (!DIR_ID_RE.matches(dirIdValue)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "UC 网盘目录标识不合法", retryable = false)
        }
        val cookieHeader = requireCookieHeader()
        val page = cursor?.trim()?.toIntOrNull()?.takeIf { it >= 1 } ?: 1
        val endpointUrl = buildUrl(
            options.apiBaseUrl,
            "/1/clouddrive/file/sort",
            listOf(
                "pr" to "UCBrowser",
                "fr" to "pc",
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
            // Desktop UC driver requires a non-empty string fid/file_name.
            val fid = item.string("fid")?.takeIf { it.isNotBlank() } ?: continue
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
                    panId = PanId.UC,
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
            throw DriverError(DriverErrorCode.INVALID_INPUT, "UC 网盘文件标识不合法", retryable = false)
        }
        val cookieHeader = requireCookieHeader()
        val downloadUrl = buildUrl(
            options.apiBaseUrl,
            "/1/clouddrive/file/download",
            listOf(
                "pr" to "UCBrowser",
                "fr" to "pc",
                "sys" to "win32",
                "ve" to "1.8.8"
            )
        )
        // Parity with desktop uc-driver.ts: UC download body is only { fids }.
        val body = buildJsonObject {
            put("fids", JsonArray(listOf(JsonPrimitive(entry.id))))
        }.toString()
        val record = fetchJson(
            downloadUrl,
            "POST",
            baseHeaders(cookieHeader) + ("Content-Type" to "application/json"),
            body
        )
        val dataList = record["data"].asArrayOrNull() ?: JsonArray(emptyList())
        val objectItems = dataList.mapNotNull { it.asObjectOrNull() }
        var matched = objectItems.firstOrNull { it.string("fid") == entry.id }
        if (matched == null && objectItems.isNotEmpty()) {
            val first = objectItems.first()
            val firstFid = first.string("fid")
            if (firstFid.isNullOrEmpty()) {
                matched = first
            } else {
                throw DriverError(DriverErrorCode.UNKNOWN, "UC 网盘返回的下载文件标识不匹配", retryable = false)
            }
        }
        val rawDownloadUrl = matched?.string("download_url")?.trim().orEmpty()
        if (rawDownloadUrl.isEmpty()) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到可下载的 UC 文件直链", retryable = false)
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
            throw DriverError(DriverErrorCode.UNKNOWN, e.message, retryable = false)
        }
        val sizeBytes = matched.long("size")?.takeIf { it > 0L }
            ?: entry.sizeBytes.takeIf { it > 0L }
        val fileName = entry.name.trim().ifEmpty {
            matched.string("file_name")?.trim().orEmpty()
        }.ifEmpty { "download" }
        val headers = linkedMapOf(
            "User-Agent" to PanAccelerationPolicies.UC_DOWNLOAD_UA,
            "Sec-Ch-Ua" to UC_SEC_CH_UA,
            "Referer" to UcDriverOptions.UC_REFERER
        )
        if (validated.forwardCredential) headers["Cookie"] = cookieHeader
        return DownloadLinkResult(
            url = validated.url,
            fileName = fileName,
            sizeBytes = sizeBytes,
            headers = headers,
            recommendedThreads = UcDriverOptions.UC_RECOMMENDED_THREADS
        )
    }

    suspend fun logout(): Boolean {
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
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "UC 网盘未登录，请先登录", retryable = false)
        }
        val cookieHeader = try {
            options.getCookieHeader(options.apiBaseUrl).trim()
        } catch (_: Exception) {
            ""
        }
        if (cookieHeader.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(cookieHeader) || !hasPuus(cookieHeader)) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "UC 网盘未登录，请先登录", retryable = false)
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

    private suspend fun fetchJson(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String? = null
    ): JsonObject {
        val builder = try {
            Request.Builder().url(url)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "UC 网盘服务地址无效", retryable = false)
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
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "UC 网盘登录已过期，请重新登录", retryable = false)
            }
            if (code == 429) {
                throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
            }
            if (code !in 200..299) {
                throw DriverError(DriverErrorCode.UNKNOWN, "UC 网盘服务暂时不可用，请稍后重试", retryable = true)
            }
            val text = try {
                resp.readBodyText()
            } catch (e: IOException) {
                throw DriverError(DriverErrorCode.NETWORK, "UC 网盘网络请求失败，请稍后重试", retryable = true, cause = e)
            }
            val parsed = try {
                DriverJson.parseToJsonElement(text)
            } catch (_: Exception) {
                throw DriverError(DriverErrorCode.UNKNOWN, "UC 网盘返回数据异常", retryable = true)
            }
            val record = parsed.asObjectOrNull()
                ?: throw DriverError(DriverErrorCode.UNKNOWN, "UC 网盘返回数据异常", retryable = true)
            val status = record.long("status")
            val apiCode = record.long("code")
            if (status == 401L || apiCode == 31001L || apiCode == 41001L) {
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "UC 网盘登录已过期，请重新登录", retryable = false)
            }
            if (apiCode == 23018L) {
                throw DriverError(
                    DriverErrorCode.UNKNOWN,
                    "UC 网盘暂不允许下载该文件（可能需开通权益或通过网页端处理）",
                    retryable = false
                )
            }
            if (status == 403L) {
                throw DriverError(DriverErrorCode.UNKNOWN, "无权限访问该 UC 网盘资源", retryable = false)
            }
            if (status == 429L) {
                throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
            }
            if ((status != null && status >= 400L) || (apiCode != null && apiCode != 0L)) {
                throw DriverError(DriverErrorCode.UNKNOWN, "UC 网盘服务暂时不可用，请稍后重试", retryable = true)
            }
            return record
        }
    }

    private fun baseHeaders(cookieHeader: String): Map<String, String> = mapOf(
        "User-Agent" to PanAccelerationPolicies.UC_DOWNLOAD_UA,
        "Sec-Ch-Ua" to UC_SEC_CH_UA,
        "Referer" to UcDriverOptions.UC_REFERER,
        "Cookie" to cookieHeader,
        "Accept" to "application/json"
    )

    private fun buildUrl(baseUrl: String, path: String, query: List<Pair<String, String>>): String {
        val raw = baseUrl.trimEnd('/') + path
        val parsed = raw.toHttpUrlOrNull()
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "UC 网盘服务地址无效", retryable = false)
        return parsed.newBuilder().apply {
            query.forEach { (key, value) -> addQueryParameter(key, value) }
        }.build().toString()
    }

    private companion object {
        val DIR_ID_RE = Regex("^[A-Za-z0-9_-]{1,64}$")
        const val DEFAULT_PAGE_SIZE = 100
        const val UC_SEC_CH_UA =
            "\"Not=A?Brand\";v=\"99\", \"Chromium\";v=\"100\", \"Google Chrome\";v=\"100\""
        val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    }
}
