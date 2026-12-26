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
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient

class DirectLinkDriver(
    @Suppress("unused") private val httpClient: OkHttpClient = OkHttpClient()
) : PanDriver {
    override val id: String = "direct"
    override val panId: PanId = PanId.DIRECT
    override val displayName: String = "HTTP(S) 直链"
    override val capabilities: DriveCapabilities = DriveCapabilities(
        browse = false,
        search = false,
        directDownload = true,
        shareResolve = false,
        authKind = AuthKind.NONE
    )

    override suspend fun checkAuth(): DriverAuthStatus = DriverAuthStatus(true, "直链下载无需登录")

    override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
        throw DriverError(DriverErrorCode.UNSUPPORTED, "直链驱动不支持浏览目录", retryable = false)
    }

    override suspend fun resolveDownload(entry: DriveEntry): DownloadLinkResult {
        if (entry.isDir) {
            throw DriverError(DriverErrorCode.UNSUPPORTED, "不支持直接下载文件夹", retryable = false)
        }
        val raw = entry.id.trim().ifEmpty { entry.path.trim() }
        if (raw.isEmpty() || UrlGuard.CONTROL_CHARS.containsMatchIn(raw)) {
            throw DriverError(DriverErrorCode.INVALID_INPUT, "直链地址不合法", retryable = false)
        }
        val url = raw.toHttpUrlOrNull()
            ?: throw DriverError(DriverErrorCode.INVALID_INPUT, "直链地址不合法", retryable = false)
        val fileName = entry.name.trim().takeIf { it.isNotEmpty() && it != "download" }
            ?: extractFileName(url.toString())
            ?: "download"
        return DownloadLinkResult(
            url = url.toString(),
            fileName = fileName,
            headers = emptyMap(),
            recommendedThreads = PanId.DIRECT.defaultThreads
        )
    }

    companion object {
        fun extractFileName(url: String): String? {
            val parsed = url.toHttpUrlOrNull() ?: return null
            val pathName = parsed.pathSegments.lastOrNull { it.isNotBlank() }
            val queryName = parsed.queryParameter("filename")
                ?: parsed.queryParameter("file_name")
                ?: parsed.queryParameter("name")
            return (queryName ?: pathName)
                ?.trim()
                ?.replace(Regex("[\\x00-\\x1f\\x7f/\\\\]"), "")
                ?.takeIf { it.isNotEmpty() }
        }
    }
}
