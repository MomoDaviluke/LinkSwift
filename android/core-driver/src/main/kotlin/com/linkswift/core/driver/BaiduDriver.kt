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
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class BaiduDriverOptions(
    val getAccessToken: suspend () -> String?,
    val onTokenExpired: suspend (String) -> Unit = {},
    val clearAuth: suspend () -> Unit = {},
    val httpClient: OkHttpClient = OkHttpClient(),
    val xpanBaseUrl: String = DEFAULT_XPAN_BASE,
    val multimediaBaseUrl: String = DEFAULT_MULTIMEDIA_BASE,
    val timeoutMs: Long = 15_000L,
    val allowCleartextTestHosts: Boolean = false,
    val allowedDlinkHostSuffixes: List<String> = DEFAULT_DLINK_SUFFIXES
) {
    companion object {
        const val DEFAULT_XPAN_BASE = "https://pan.baidu.com"
        const val DEFAULT_MULTIMEDIA_BASE = "https://pan.baidu.com"
        const val BAIDU_UA = "pan.baidu.com"
        val DEFAULT_DLINK_SUFFIXES = listOf(".baidu.com", ".baidupcs.com")
    }
}

class BaiduDriver(private val options: BaiduDriverOptions) : PanDriver {
    override val id: String = "baidu"
    override val panId: PanId = PanId.BAIDU
    override val displayName: String = "百度网盘"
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
        val token = readToken()
        return if (token.isNotEmpty()) {
            DriverAuthStatus(true, "已通过官方接口授权")
        } else {
            DriverAuthStatus(false, "请先完成百度网盘授权")
        }
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val token = readToken()
        if (token.isEmpty()) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "请先完成百度网盘授权", retryable = false)
        }
        val dirPath = try {
            UrlGuard.normalizeDrivePath(dirId, displayName)
        } catch (e: DriverError) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, e.message ?: "百度网盘目录路径不合法", retryable = false)
        }
        val page = cursor?.trim()?.toIntOrNull()?.takeIf { it >= 1 } ?: 1
        val pageSize = DEFAULT_PAGE_SIZE
        val start = (page - 1).toLong() * pageSize
        val endpoint = buildUrl(
            options.xpanBaseUrl,
            "/rest/2.0/xpan/file",
            listOf(
                "method" to "list",
                "dir" to dirPath,
                "order" to "name",
                "desc" to "0",
                "start" to start.toString(),
                "limit" to pageSize.toString(),
                "showempty" to "1",
                "access_token" to token
            )
        ) ?: throw DriverError(DriverErrorCode.UNKNOWN, "百度网盘服务地址无效", retryable = false)
        val record = fetchJson(endpoint, token)
        val errno = parseStrictErrno(record["errno"])
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "百度网盘返回数据异常", retryable = true)
        if (errno != 0L) {
            when (errno) {
                9019L, -6L -> {
                    invalidateToken(token)
                    throw DriverError(DriverErrorCode.AUTH_EXPIRED, "百度访问凭据已过期，请重新授权", retryable = false)
                }
                -9L -> throw DriverError(DriverErrorCode.NOT_FOUND, "未找到目标文件或目录", retryable = false)
                9013L -> throw DriverError(DriverErrorCode.UNKNOWN, "百度账号暂时受限，无法访问该目录", retryable = false)
                31034L -> throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
                else -> throw DriverError(DriverErrorCode.UNKNOWN, "百度网盘服务暂时不可用，请稍后重试", retryable = true)
            }
        }
        val rawList = record["list"].asArrayOrNull() ?: JsonArray(emptyList())
        val entries = mutableListOf<DriveEntry>()
        for (raw in rawList) {
            val item = raw.asObjectOrNull() ?: continue
            val fsId = item.string("fs_id")?.takeIf { it.isNotBlank() }
                ?: item.long("fs_id")?.toString()
                ?: continue
            val name = item.string("server_filename")?.takeIf { it.isNotEmpty() } ?: continue
            val itemPath = item.string("path")?.takeIf { it.isNotEmpty() } ?: continue
            val isDir = item.long("isdir") == 1L || item.string("isdir") == "1"
            val sizeBytes = item.long("size")?.takeIf { it >= 0L } ?: 0L
            val mtimeSeconds = item.long("server_mtime")?.takeIf { it > 0L } ?: 0L
            entries.add(
                DriveEntry(
                    // Baidu's directory listing API takes a path (`dir=/folder`), so folder
                    // entries carry their normalized path as id (matching DriveListPage.dirId,
                    // breadcrumbs and WebDAV). File entries keep fs_id for filemetas/download.
                    id = if (isDir) itemPath else fsId,
                    name = name,
                    path = itemPath,
                    isDir = isDir,
                    sizeBytes = if (isDir) 0L else sizeBytes,
                    updatedAtEpochMs = mtimeSeconds * 1000L,
                    panId = PanId.BAIDU,
                    driverId = id
                )
            )
        }
        entries.sortWith(compareBy<DriveEntry> { !it.isDir })
        val hasMore = rawList.size >= pageSize
        return DriveListPage(
            driverId = id,
            path = dirPath,
            dirId = dirPath,
            breadcrumbs = buildBreadcrumbs(dirPath),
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
        val token = readToken()
        if (token.isEmpty()) {
            throw DriverError(DriverErrorCode.AUTH_EXPIRED, "请先完成百度网盘授权", retryable = false)
        }
        if (!FILE_ID_RE.matches(entry.id)) {
            throw DriverError(DriverErrorCode.NOT_FOUND, "未找到可下载的百度文件", retryable = false)
        }
        val endpoint = buildUrl(
            options.multimediaBaseUrl,
            "/rest/2.0/xpan/multimedia",
            listOf(
                "method" to "filemetas",
                "dlink" to "1",
                "fsids" to "[${entry.id}]",
                "access_token" to token
            )
        ) ?: throw DriverError(DriverErrorCode.UNKNOWN, "百度直链服务地址无效", retryable = false)
        val record = fetchJson(endpoint, token)
        val errno = parseStrictErrno(record["errno"])
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "百度直链服务返回了无效响应", retryable = true)
        if (errno != 0L) {
            when (errno) {
                9019L, -6L -> {
                    invalidateToken(token)
                    throw DriverError(DriverErrorCode.AUTH_EXPIRED, "百度访问凭据已过期，请重新授权", retryable = false)
                }
                112L -> throw DriverError(DriverErrorCode.UNKNOWN, "百度下载页面已过期，请稍后重试", retryable = true)
                9013L -> throw DriverError(DriverErrorCode.UNKNOWN, "百度账号暂时受限，无法获取下载直链", retryable = false)
                -9L -> throw DriverError(DriverErrorCode.NOT_FOUND, "未找到可下载的百度文件", retryable = false)
                else -> throw DriverError(DriverErrorCode.UNKNOWN, "百度直链服务暂时不可用，请稍后重试", retryable = true)
            }
        }
        val list = record["list"].asArrayOrNull() ?: JsonArray(emptyList())
        val matched = list.mapNotNull { it.asObjectOrNull() }.firstOrNull { item ->
            (item.string("fs_id") ?: item.long("fs_id")?.toString()) == entry.id &&
                !item.string("dlink").isNullOrBlank()
        } ?: throw DriverError(DriverErrorCode.NOT_FOUND, "未找到可下载的百度文件", retryable = false)
        val dlink = matched.string("dlink")!!.trim()
        val finalUrl = appendAccessToken(dlink, token)
        val sizeBytes = entry.sizeBytes.takeIf { it > 0L }
            ?: matched.long("size")?.takeIf { it > 0L }
        return DownloadLinkResult(
            url = finalUrl,
            fileName = entry.name.trim().ifEmpty { "download" },
            sizeBytes = sizeBytes,
            headers = mapOf("User-Agent" to BaiduDriverOptions.BAIDU_UA),
            recommendedThreads = PanId.BAIDU.defaultThreads
        )
    }

    suspend fun logout(): Boolean {
        options.clearAuth()
        return true
    }

    private suspend fun readToken(): String {
        val raw = try {
            options.getAccessToken()
        } catch (_: Exception) {
            null
        }
        return raw?.trim().orEmpty()
    }

    private suspend fun invalidateToken(token: String) {
        if (token.isEmpty()) return
        runCatching { options.onTokenExpired(token) }
    }

    private suspend fun appendAccessToken(dlink: String, accessToken: String): String {
        val validated = try {
            UrlGuard.validateDownloadUrl(
                rawUrl = dlink,
                panLabel = displayName,
                allowedHostSuffixes = options.allowedDlinkHostSuffixes,
                allowCleartextTestHosts = options.allowCleartextTestHosts
            )
        } catch (e: DriverError) {
            throw DriverError(DriverErrorCode.UNKNOWN, "百度直链服务返回了无效响应", retryable = true)
        }
        val url = validated.url
        val parsed = url.toHttpUrlOrNull()
            ?: throw DriverError(DriverErrorCode.UNKNOWN, "百度直链服务返回了无效响应", retryable = true)
        if (parsed.queryParameter("access_token") != null) return url
        val hashIndex = url.indexOf('#')
        val base = if (hashIndex >= 0) url.substring(0, hashIndex) else url
        val hash = if (hashIndex >= 0) url.substring(hashIndex) else ""
        val separator = if (base.contains('?')) "&" else "?"
        val encoded = URLEncoder.encode(accessToken, Charsets.UTF_8.name())
        return "$base$separator" + "access_token=$encoded$hash"
    }

    private suspend fun fetchJson(url: String, activeToken: String): JsonObject {
        val builder = try {
            Request.Builder().url(url)
        } catch (_: Exception) {
            throw DriverError(DriverErrorCode.UNKNOWN, "百度网盘服务地址无效", retryable = false)
        }
        val request = builder
            .header("User-Agent", BaiduDriverOptions.BAIDU_UA)
            .header("Accept", "application/json")
            .get()
            .build()
        val response = try {
            client.newCall(request).awaitDriverResponse()
        } catch (e: CancellationException) {
            throw e
        } catch (e: IOException) {
            throw driverNetworkError(displayName, e)
        }
        response.use { resp ->
            val code = resp.code
            if (code == 401) {
                invalidateToken(activeToken)
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "百度访问凭据已过期，请重新授权", retryable = false)
            }
            if (code == 403) {
                // 403 may be a permission/endpoint rejection; keep the token unless 401/errno says expired.
                throw DriverError(
                    DriverErrorCode.AUTH_EXPIRED,
                    "百度网盘拒绝访问，请检查账号权限或重新授权",
                    retryable = false
                )
            }
            if (code == 429) {
                throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
            }
            if (code !in 200..299) {
                throw DriverError(DriverErrorCode.UNKNOWN, "百度网盘服务暂时不可用，请稍后重试", retryable = true)
            }
            val text = try {
                resp.readBodyText()
            } catch (e: IOException) {
                throw DriverError(DriverErrorCode.NETWORK, "百度网盘网络请求失败，请稍后重试", retryable = true, cause = e)
            }
            val parsed = try {
                DriverJson.parseToJsonElement(text)
            } catch (_: Exception) {
                throw DriverError(DriverErrorCode.UNKNOWN, "百度网盘返回数据异常", retryable = true)
            }
            return parsed.asObjectOrNull()
                ?: throw DriverError(DriverErrorCode.UNKNOWN, "百度网盘返回数据异常", retryable = true)
        }
    }

    private fun parseStrictErrno(value: JsonElement?): Long? {
        val primitive = value as? JsonPrimitive ?: return null
        val raw = primitive.content.trim()
        if (!Regex("^-?\\d+$").matches(raw)) return null
        return raw.toLongOrNull()
    }

    private fun buildUrl(baseUrl: String, path: String, query: List<Pair<String, String>>): String? {
        val raw = baseUrl.trimEnd('/') + path
        val parsed = raw.toHttpUrlOrNull() ?: return null
        return parsed.newBuilder().apply {
            query.forEach { (key, value) -> addQueryParameter(key, value) }
        }.build().toString()
    }

    private fun buildBreadcrumbs(dirPath: String): List<Breadcrumb> {
        val breadcrumbs = mutableListOf(Breadcrumb("全部文件", "/"))
        if (dirPath == "/") return breadcrumbs
        var current = ""
        for (segment in dirPath.split('/').filter { it.isNotEmpty() }) {
            current += "/$segment"
            breadcrumbs.add(Breadcrumb(segment, current))
        }
        return breadcrumbs
    }

    private companion object {
        val FILE_ID_RE = Regex("^\\d{1,24}$")
        const val DEFAULT_PAGE_SIZE = 100
    }
}
