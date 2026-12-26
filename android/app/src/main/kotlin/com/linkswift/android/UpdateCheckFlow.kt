package com.linkswift.android

import com.linkswift.core.download.DownloadFileNames
import com.linkswift.core.driver.AppUpdateCheckResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.net.URI

/** UI state for the "About & update" settings card. */
data class UpdateCheckUiState(
    val currentVersion: String = AppVersion.FALLBACK,
    val checking: Boolean = false,
    val result: AppUpdateCheckResult? = null
)

/**
 * App-side state holder around [com.linkswift.core.driver.AppUpdateChecker]. Kept
 * outside MainViewModel so the checking -> result (or sanitized failure) transition
 * is unit-testable without Android framework classes.
 */
class UpdateCheckFlow(
    currentVersion: String,
    private val check: suspend (forceRefresh: Boolean) -> AppUpdateCheckResult
) {
    private val _state = MutableStateFlow(
        UpdateCheckUiState(currentVersion = AppVersion.display(currentVersion))
    )
    val state: StateFlow<UpdateCheckUiState> = _state.asStateFlow()

    suspend fun checkForUpdate(forceRefresh: Boolean = false): AppUpdateCheckResult {
        _state.value = _state.value.copy(checking = true, result = null)
        val result = try {
            check(forceRefresh)
        } catch (e: CancellationException) {
            _state.value = _state.value.copy(checking = false)
            throw e
        } catch (_: Exception) {
            AppUpdateCheckResult.Failed(MSG_FALLBACK_FAILURE, retryable = true)
        }
        _state.value = _state.value.copy(checking = false, result = result)
        return result
    }

    fun markIdle() {
        val current = _state.value
        if (current.checking) _state.value = current.copy(checking = false)
    }

    companion object {
        const val MSG_FALLBACK_FAILURE = "检查更新失败，请稍后重试"
    }
}

object UpdateCheckMessages {
    fun snackbarMessage(result: AppUpdateCheckResult): String? = when (result) {
        is AppUpdateCheckResult.UpdateAvailable -> "发现新版本 ${result.latestVersion}"
        is AppUpdateCheckResult.UpToDate -> "当前已是最新版本"
        is AppUpdateCheckResult.NoReleaseYet -> null
        is AppUpdateCheckResult.Failed -> null
    }

    /** Collapses empty lines and caps the release notes preview shown in the settings card. */
    fun releaseNotesSummary(rawNotes: String?, maxLength: Int = 240): String {
        val normalized = rawNotes.orEmpty()
            .replace("\r\n", "\n")
            .lines()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .joinToString("\n")
        if (normalized.isEmpty()) return ""
        if (normalized.length <= maxLength) return normalized
        return normalized.take(maxLength).trimEnd() + "…"
    }
}

/** Strict GitHub HTTPS allowlist applied again right before opening/downloading update links. */
object UpdateApkDownloads {
    private val TRUSTED_DOWNLOAD_HOSTS = setOf(
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com"
    )
    private val TRUSTED_RELEASE_PAGE_HOSTS = setOf("github.com")
    private val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")

    fun trustedDownloadUrl(raw: String?): String? = sanitizeTrusted(raw, TRUSTED_DOWNLOAD_HOSTS)

    fun trustedReleasePageUrl(raw: String?): String? = sanitizeTrusted(raw, TRUSTED_RELEASE_PAGE_HOSTS)

    fun apkFileName(tagName: String?): String {
        val tag = tagName?.trim().orEmpty().takeIf { it.isNotEmpty() } ?: "update"
        val safeTag = DownloadFileNames.sanitizeRelativeSubdir(tag)
            ?.replace('/', '_')
            ?: "update"
        val base = DownloadFileNames.sanitize("LinkSwift-$safeTag")
        return DownloadFileNames.sanitize("$base.apk")
    }

    private fun sanitizeTrusted(raw: String?, allowedHosts: Set<String>): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || CONTROL_CHARS.containsMatchIn(trimmed)) return null
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https") return null
        if (uri.userInfo != null) return null
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return null
        if (host.isEmpty() || host !in allowedHosts) return null
        if (uri.port != -1 && uri.port != 443) return null
        val path = uri.rawPath.orEmpty()
        if (path.isEmpty() || path == "/") return null
        return buildString {
            append("https://").append(host).append(path)
            uri.rawQuery?.let { append('?').append(it) }
        }
    }
}
