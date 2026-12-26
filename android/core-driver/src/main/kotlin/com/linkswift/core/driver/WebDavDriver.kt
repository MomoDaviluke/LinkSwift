package com.linkswift.core.driver

import com.linkswift.core.auth.WebDavMountStore
import com.linkswift.core.auth.WebDavPath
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
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URI
import java.util.concurrent.TimeUnit

data class WebDavConnectionResult(val ok: Boolean, val message: String)

class WebDavDriver(
    private val mountId: String,
    private val store: WebDavMountStore,
    httpClient: OkHttpClient = OkHttpClient(),
    timeoutMs: Long = DEFAULT_TIMEOUT_MS
) : PanDriver {
    override val id: String = "webdav:$mountId"
    override val panId: PanId = PanId.WEBDAV
    private val fallbackName: String = store.getPublic(mountId)?.name ?: "WebDAV"
    override val displayName: String get() = store.getPublic(mountId)?.name ?: fallbackName
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = true,
        search = false,
        directDownload = true,
        shareResolve = false,
        authKind = AuthKind.BASIC
    )

    private val client: OkHttpClient = httpClient.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .apply { if (timeoutMs > 0L) callTimeout(timeoutMs, TimeUnit.MILLISECONDS) }
        .build()

    override suspend fun checkAuth(): DriverAuthStatus {
        val creds = store.getCredentials(mountId)
        return if (creds == null) {
            DriverAuthStatus(false, "挂载配置不存在")
        } else {
            DriverAuthStatus(true, creds.mount.baseUrl)
        }
    }

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        val creds = store.getCredentials(mountId)
            ?: throw DriverError(DriverErrorCode.NOT_FOUND, "WebDAV 挂载配置不存在", retryable = false)
        val currentPath = normalizeVirtualPath(dirId)
        val requestUrl = ensureTrailingSlash(
            safeBuildUrl(creds.mount.baseUrl, creds.mount.rootPath, currentPath)
        )
        val expectedOrigin = try {
            WebDavPath.originOf(WebDavPath.normalizeWebDavBaseUrl(creds.mount.baseUrl))
        } catch (e: Exception) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, e.message ?: "WebDAV 挂载地址无效", retryable = false)
        }
        val authHeaders = WebDavPath.buildWebDavAuthHeader(creds.mount.username, creds.password)
        val response = performPropfind(requestUrl, expectedOrigin, "1", authHeaders, readBody = true)
        when {
            response.first == 401 || response.first == 403 ->
                throw DriverError(DriverErrorCode.AUTH_EXPIRED, "认证失败，请检查 WebDAV 用户名或密码", retryable = false)
            response.first == 404 || response.first == 405 ->
                throw DriverError(DriverErrorCode.NOT_FOUND, "路径不存在或服务端未启用 WebDAV", retryable = false)
            response.first == 429 ->
                throw DriverError(DriverErrorCode.RATE_LIMITED, "请求过于频繁，请稍后重试", retryable = true)
            response.first != 207 && response.first != 200 ->
                throw DriverError(
                    DriverErrorCode.UNKNOWN,
                    "WebDAV 目录读取失败（HTTP ${response.first}）",
                    retryable = response.first >= 500
                )
        }
        val entries = WebDavXml.parseWebDavPropfindXml(
            response.second,
            ParseWebDavPropfindOptions(
                driverId = id,
                mountBaseUrl = creds.mount.baseUrl,
                rootPath = creds.mount.rootPath,
                currentPath = currentPath
            )
        )
        return DriveListPage(
            driverId = id,
            path = currentPath,
            dirId = currentPath,
            breadcrumbs = buildBreadcrumbs(creds.mount.name, currentPath),
            entries = entries,
            hasMore = false,
            nextCursor = null
        )
    }

    override suspend fun resolveDownload(entry: DriveEntry): DownloadLinkResult {
        if (entry.isDir) {
            throw DriverError(
                DriverErrorCode.UNSUPPORTED,
                "暂不支持直接下载整个 WebDAV 文件夹，请进入目录选择文件",
                retryable = false
            )
        }
        val creds = store.getCredentials(mountId)
            ?: throw DriverError(DriverErrorCode.NOT_FOUND, "WebDAV 挂载配置不存在", retryable = false)
        val url = safeBuildUrl(creds.mount.baseUrl, creds.mount.rootPath, entry.path)
        val fallbackName = entry.path.split('/').lastOrNull { it.isNotBlank() } ?: "download"
        return DownloadLinkResult(
            url = url,
            fileName = entry.name.trim().ifEmpty { fallbackName },
            sizeBytes = entry.sizeBytes.takeIf { it > 0L },
            headers = WebDavPath.buildWebDavAuthHeader(creds.mount.username, creds.password),
            recommendedThreads = PanId.WEBDAV.defaultThreads
        )
    }

    suspend fun testConnection(): WebDavConnectionResult {
        val creds = store.getCredentials(mountId)
            ?: return WebDavConnectionResult(false, "挂载配置不存在")
        val requestUrl: String
        val expectedOrigin: String
        try {
            val normalizedBase = WebDavPath.normalizeWebDavBaseUrl(creds.mount.baseUrl)
            val normalizedRoot = WebDavPath.normalizeWebDavRootPath(creds.mount.rootPath)
            expectedOrigin = WebDavPath.originOf(normalizedBase)
            requestUrl = ensureTrailingSlash(
                WebDavPath.buildWebDavRequestUrl(normalizedBase, normalizedRoot, "/")
            )
        } catch (e: Exception) {
            return WebDavConnectionResult(false, e.message ?: "WebDAV 地址或根目录配置无效")
        }
        val authHeaders = WebDavPath.buildWebDavAuthHeader(creds.mount.username, creds.password)
        return try {
            val response = performPropfind(requestUrl, expectedOrigin, "0", authHeaders, readBody = false)
            when (response.first) {
                207, 200 -> WebDavConnectionResult(true, "WebDAV 连接成功")
                401, 403 -> WebDavConnectionResult(false, "认证失败，请检查用户名或密码")
                404, 405 -> WebDavConnectionResult(false, "路径不存在或服务端未启用 WebDAV")
                else -> WebDavConnectionResult(false, "WebDAV 服务返回异常状态（HTTP ${response.first}）")
            }
        } catch (e: DriverError) {
            if (e.code == DriverErrorCode.UNKNOWN && e.message?.contains("重定向") == true) {
                WebDavConnectionResult(false, "服务器尝试重定向到其他域名，已出于安全原因拦截")
            } else {
                WebDavConnectionResult(false, "无法连接到 WebDAV 服务器，请检查地址和网络")
            }
        }
    }

    private suspend fun performPropfind(
        initialUrl: String,
        expectedOrigin: String,
        depth: String,
        authHeaders: Map<String, String>,
        readBody: Boolean
    ): Pair<Int, String> {
        var currentUrl = initialUrl
        for (hop in 0..MAX_SAME_ORIGIN_REDIRECTS) {
            val requestBuilder = Request.Builder()
                .url(currentUrl)
                .method("PROPFIND", PROPFIND_BODY.toRequestBody("application/xml; charset=utf-8".toMediaType()))
                .header("Depth", depth)
                .header("Content-Type", "application/xml; charset=utf-8")
                .header("Accept", "application/xml, text/xml;q=0.9, */*;q=0.1")
            authHeaders.forEach { (key, value) -> requestBuilder.header(key, value) }
            val response = try {
                client.newCall(requestBuilder.build()).awaitDriverResponse()
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                throw driverNetworkError("WebDAV", e)
            }
            var follow: String? = null
            response.use { resp ->
                val status = resp.code
                if (status in REDIRECT_STATUSES) {
                    val location = resp.header("Location")
                        ?: throw DriverError(DriverErrorCode.UNKNOWN, "WebDAV 服务器返回异常重定向", retryable = false)
                    val nextUrl = try {
                        URI(currentUrl).resolve(location)
                    } catch (_: Exception) {
                        throw DriverError(DriverErrorCode.UNKNOWN, "WebDAV 重定向地址无效，已拦截", retryable = false)
                    }
                    if (originOf(nextUrl) != expectedOrigin || nextUrl.userInfo != null) {
                        throw DriverError(
                            DriverErrorCode.UNKNOWN,
                            "WebDAV 重定向到非同源地址，已出于安全原因拦截",
                            retryable = false
                        )
                    }
                    if (hop == MAX_SAME_ORIGIN_REDIRECTS) {
                        throw DriverError(DriverErrorCode.UNKNOWN, "WebDAV 重定向次数过多", retryable = false)
                    }
                    follow = nextUrl.toString()
                } else if (!readBody || (status != 207 && status != 200)) {
                    return status to ""
                } else {
                    val body = try {
                        resp.readBoundedText(WebDavXml.MAX_WEBDAV_XML_BYTES)
                    } catch (e: DriverError) {
                        throw e
                    } catch (e: IOException) {
                        throw DriverError(DriverErrorCode.NETWORK, "读取 WebDAV 响应失败", retryable = true, cause = e)
                    }
                    return status to body
                }
            }
            if (follow != null) {
                currentUrl = follow
                continue
            }
        }
        throw DriverError(DriverErrorCode.UNKNOWN, "WebDAV 重定向次数过多", retryable = false)
    }

    private fun normalizeVirtualPath(rawPath: String?): String {
        return try {
            val segments = WebDavPath.parseDecodedVirtualPathSegments(rawPath ?: "/", "目录路径")
            if (segments.isEmpty()) "/" else "/" + segments.joinToString("/")
        } catch (e: IllegalArgumentException) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, e.message ?: "目录路径不合法", retryable = false)
        }
    }

    private fun safeBuildUrl(mountBaseUrl: String, rootPath: String, relativePath: String): String {
        return try {
            WebDavPath.buildWebDavRequestUrl(mountBaseUrl, rootPath, relativePath)
        } catch (e: IllegalArgumentException) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, e.message ?: "WebDAV 路径不合法", retryable = false)
        }
    }

    private fun ensureTrailingSlash(url: String): String = if (url.endsWith('/')) url else "$url/"

    private fun originOf(uri: URI): String? {
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val port = if (
            uri.port < 0 ||
            (scheme == "http" && uri.port == 80) ||
            (scheme == "https" && uri.port == 443)
        ) {
            ""
        } else {
            ":${uri.port}"
        }
        return "$scheme://$host$port"
    }

    private fun buildBreadcrumbs(rootLabel: String, currentPath: String): List<Breadcrumb> {
        val breadcrumbs = mutableListOf(Breadcrumb(rootLabel, "/"))
        if (currentPath == "/") return breadcrumbs
        var acc = ""
        for (part in currentPath.split('/').filter { it.isNotEmpty() }) {
            acc += "/$part"
            breadcrumbs.add(Breadcrumb(part, acc))
        }
        return breadcrumbs
    }

    private companion object {
        const val DEFAULT_TIMEOUT_MS = 15_000L
        const val MAX_SAME_ORIGIN_REDIRECTS = 2
        val REDIRECT_STATUSES = setOf(301, 302, 303, 307, 308)
        val PROPFIND_BODY = """
            <?xml version="1.0" encoding="utf-8"?>
            <d:propfind xmlns:d="DAV:">
              <d:prop>
                <d:displayname/>
                <d:getcontentlength/>
                <d:getlastmodified/>
                <d:resourcetype/>
                <d:getcontenttype/>
              </d:prop>
            </d:propfind>
        """.trimIndent()
    }
}
