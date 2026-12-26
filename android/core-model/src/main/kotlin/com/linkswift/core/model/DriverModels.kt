package com.linkswift.core.model

import kotlinx.serialization.Serializable

@Serializable
enum class DriverErrorCode {
    AUTH_EXPIRED,
    RATE_LIMITED,
    NOT_FOUND,
    UNSUPPORTED,
    NETWORK,
    INVALID_INPUT,
    UNKNOWN
}

class DriverError(
    val code: DriverErrorCode,
    message: String? = null,
    val retryable: Boolean = code == DriverErrorCode.RATE_LIMITED ||
        code == DriverErrorCode.NETWORK ||
        code == DriverErrorCode.UNKNOWN,
    cause: Throwable? = null
) : Exception(message?.takeIf { it.isNotBlank() } ?: defaultMessage(code), cause) {
    override val message: String
        get() = super.message ?: defaultMessage(code)

    companion object {
        fun defaultMessage(code: DriverErrorCode): String = when (code) {
            DriverErrorCode.AUTH_EXPIRED -> "登录状态已失效，请重新登录"
            DriverErrorCode.RATE_LIMITED -> "请求过于频繁，请稍后重试"
            DriverErrorCode.NOT_FOUND -> "未找到目标文件或目录"
            DriverErrorCode.UNSUPPORTED -> "当前驱动暂不支持此操作"
            DriverErrorCode.NETWORK -> "网络请求失败，请检查连接后重试"
            DriverErrorCode.INVALID_INPUT -> "输入内容不合法"
            DriverErrorCode.UNKNOWN -> "操作失败，请稍后重试"
        }
    }
}

@Serializable
enum class AuthKind {
    COOKIE,
    OAUTH,
    BASIC,
    NONE
}

@Serializable
data class DriveCapabilities(
    val browse: Boolean,
    val search: Boolean = false,
    val directDownload: Boolean = false,
    val shareResolve: Boolean = false,
    val authKind: AuthKind = AuthKind.NONE
)

@Serializable
data class DriveEntry(
    val id: String,
    val name: String,
    val path: String,
    val isDir: Boolean,
    val sizeBytes: Long = 0L,
    val updatedAtEpochMs: Long = 0L,
    val mimeType: String? = null,
    val parentId: String? = null,
    val panId: PanId? = null,
    val driverId: String
)

@Serializable
data class Breadcrumb(
    val label: String,
    val path: String,
    val dirId: String? = null
)

@Serializable
data class DriveListPage(
    val driverId: String,
    val path: String,
    val dirId: String? = null,
    val breadcrumbs: List<Breadcrumb> = emptyList(),
    val entries: List<DriveEntry> = emptyList(),
    val hasMore: Boolean = false,
    val nextCursor: String? = null
)

@Serializable
data class DownloadLinkResult(
    val url: String,
    val mirrorUrls: List<String> = emptyList(),
    val headers: Map<String, String> = emptyMap(),
    val fileName: String,
    val sizeBytes: Long? = null,
    val expiresAtEpochMs: Long? = null,
    val recommendedThreads: Int? = null,
    val serverSpeedCapHint: String? = null
)

@Serializable
data class DriverAuthStatus(
    val authenticated: Boolean,
    val detail: String
)

@Serializable
enum class SourceScope {
    DRIVE,
    SHARE
}

@Serializable
data class DownloadSourceRef(
    val panId: PanId,
    val fileId: String,
    val scope: SourceScope
)

interface PanDriver {
    val id: String get() = panId.name.lowercase()
    val panId: PanId
    val displayName: String
    val capabilities: DriveCapabilities

    suspend fun checkAuth(): DriverAuthStatus
    suspend fun listDir(dirId: String? = null, cursor: String? = null): DriveListPage
    suspend fun resolveDownload(entry: DriveEntry): DownloadLinkResult
}

object FileIdValidator {
    private val BAIDU_ID = Regex("^\\d{1,24}$")
    private val PAN123_ID = Regex("^\\d{1,32}$")
    private val TCLOUD_ID = Regex("^-?\\d{1,32}$")
    private val ALNUM_ID = Regex("^[A-Za-z0-9_-]{1,64}$")
    private val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")

    fun isValid(panId: PanId, fileId: String): Boolean {
        if (fileId.isEmpty()) return false
        return when (panId) {
            PanId.BAIDU -> BAIDU_ID.matches(fileId)
            PanId.PAN123 -> PAN123_ID.matches(fileId)
            PanId.TCLOUD -> TCLOUD_ID.matches(fileId)
            PanId.MCLOUD -> fileId.length <= 256 && !CONTROL_CHARS.containsMatchIn(fileId) &&
                !fileId.contains('\\') && !fileId.contains('/') && fileId != "." && fileId != ".."
            else -> ALNUM_ID.matches(fileId)
        }
    }
}

object ServerSpeedCapDetector {
    data class Info(
        val perStreamKbps: Int,
        val label: String,
        val hint: String
    )

    private val SP_PATTERN = Regex("^[1-9]\\d{0,4}$")
    private const val HINT = "该链接带有 sp 参数，可能限制单连接速度。实际速度请参考传输中的连接数和单连接均速。"

    /** Only Quark's `sp=<kbps>` semantics are verified against the desktop baseline. */
    fun detect(panId: PanId?, url: String?, finalUrl: String? = null): Info? {
        if (panId != PanId.QUARK) return null
        val raw = extract(url) ?: extract(finalUrl) ?: return null
        return Info(raw, "疑似单流限速（sp=$raw）", HINT)
    }

    fun hint(panId: PanId?, url: String?, finalUrl: String? = null): String? = detect(panId, url, finalUrl)?.let {
        "${it.label}：${it.hint}"
    }

    private fun extract(rawUrl: String?): Int? {
        val value = rawUrl?.trim().orEmpty()
        if (value.isEmpty()) return null
        val queryStart = value.indexOf('?')
        if (queryStart < 0) return null
        val fragmentStart = value.indexOf('#', queryStart)
        val query = value.substring(queryStart + 1, if (fragmentStart >= 0) fragmentStart else value.length)
        for (pair in query.split('&')) {
            val eq = pair.indexOf('=')
            if (eq <= 0) continue
            if (!pair.substring(0, eq).equals("sp", ignoreCase = true)) continue
            val sp = pair.substring(eq + 1).trim()
            if (SP_PATTERN.matches(sp)) return sp.toIntOrNull()
        }
        return null
    }
}
