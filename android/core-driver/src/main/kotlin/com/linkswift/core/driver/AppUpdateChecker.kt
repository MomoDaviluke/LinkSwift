package com.linkswift.core.driver

import com.linkswift.core.model.SemVer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.net.URI
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Outcome of an in-app update check. Every branch is a user-presentable result; remote error
 * bodies and exception messages are never surfaced directly (see [Failed]).
 */
sealed class AppUpdateCheckResult {

    /** Current version is at least as new as the latest published release. */
    data class UpToDate(
        val currentVersion: SemVer,
        val latestVersion: SemVer,
        val tagName: String,
        val releasePageUrl: String? = null
    ) : AppUpdateCheckResult()

    /** A newer release exists on the configured GitHub repository. */
    data class UpdateAvailable(
        val latestVersion: SemVer,
        val tagName: String,
        val title: String,
        val releaseNotes: String,
        val releasePageUrl: String,
        val apkDownloadUrl: String? = null,
        val apkSha256: String? = null,
        val apkSizeBytes: Long? = null,
        val publishedAt: String? = null
    ) : AppUpdateCheckResult()

    /** The repository has no published release yet (GitHub returned 404). Not an error. */
    data class NoReleaseYet(
        val currentVersion: SemVer
    ) : AppUpdateCheckResult()

    /** The check could not be completed. [message] is always a fixed, sanitized string. */
    data class Failed(
        val message: String,
        val retryable: Boolean
    ) : AppUpdateCheckResult()
}

/**
 * Checks GitHub Releases for a newer LinkSwift Android build.
 *
 * Security notes:
 * - Only HTTPS GitHub API hosts are contacted; the only exception is [Options.allowCleartextTestHosts]
 *   which exists so offline unit tests can point [Options.apiBaseUrl] at a local MockWebServer.
 * - No GitHub token is ever read, stored, or sent. The request carries only `Accept`,
 *   `User-Agent`, and `X-GitHub-Api-Version` headers.
 * - `html_url` and the selected `.apk` asset `browser_download_url` must be `https://` URLs on an
 *   exact whitelisted GitHub host; anything else is rejected (asset links are filtered out, an
 *   untrusted release page aborts the check).
 * - Responses are bounded, parsed with unknown-field tolerance, and always closed via `use`.
 * - Non-failure results are cached in memory for [Options.cacheTtlMs] (10 minutes by default)
 *   to avoid hammering the GitHub API; pass `forceRefresh = true` to bypass the cache.
 */
class AppUpdateChecker(private val options: Options) {

    data class Options(
        /** Current app versionName, for example `BuildConfig.VERSION_NAME` (`2.0.0` or `2.0.0-debug`). */
        val currentVersion: String,
        /**
         * Base URL of the GitHub repository API, or the full `.../releases/latest` endpoint.
         * Defaults to `https://api.github.com/repos/MomoDaviluke/LinkSwift`; the request target
         * is `<apiBaseUrl>/releases/latest` (or [apiBaseUrl] unchanged when it already ends with
         * `/releases/latest`).
         */
        val apiBaseUrl: String = DEFAULT_API_BASE_URL,
        /** Optional client for tests or shared connection pools. Defaults to a no-redirect client. */
        val httpClient: OkHttpClient? = null,
        /** Test-only escape hatch allowing an `http://` API base URL (e.g. MockWebServer). */
        val allowCleartextTestHosts: Boolean = false,
        /** In-memory cache TTL for non-failure results. Set to `0` to disable caching. */
        val cacheTtlMs: Long = DEFAULT_CACHE_TTL_MS,
        /** Clock injection point used by cache expiry (epoch milliseconds). */
        val nowMillis: () -> Long = { System.currentTimeMillis() }
    )

    constructor(currentVersion: String, httpClient: OkHttpClient? = null) : this(
        Options(currentVersion = currentVersion, httpClient = httpClient)
    )

    private val client: OkHttpClient by lazy { buildHttpClient(options.httpClient) }

    private val cacheLock = Any()
    private var cachedEntry: CacheEntry? = null

    /**
     * Queries the latest GitHub release and compares it with [Options.currentVersion].
     *
     * @param forceRefresh when `true`, ignores a still-fresh cached result and hits the network.
     */
    suspend fun checkForUpdate(forceRefresh: Boolean = false): AppUpdateCheckResult {
        val currentVersion = SemVer.parse(options.currentVersion)
            ?: return AppUpdateCheckResult.Failed(MSG_INVALID_CURRENT_VERSION, retryable = false)

        if (!forceRefresh) {
            readFreshCache()?.let { return it }
        }

        val result = fetchLatestRelease(currentVersion)
        if (result !is AppUpdateCheckResult.Failed) {
            writeCache(result)
        }
        return result
    }

    /** Drops any cached update result; the next [checkForUpdate] performs a network request. */
    fun clearCache() {
        synchronized(cacheLock) { cachedEntry = null }
    }

    private data class CacheEntry(
        val result: AppUpdateCheckResult,
        val fetchedAtMs: Long
    )

    private fun readFreshCache(): AppUpdateCheckResult? {
        val ttl = options.cacheTtlMs
        if (ttl <= 0L) return null
        val now = options.nowMillis()
        return synchronized(cacheLock) {
            val entry = cachedEntry ?: return null
            val age = now - entry.fetchedAtMs
            if (age in 0 until ttl) entry.result else null
        }
    }

    private fun writeCache(result: AppUpdateCheckResult) {
        if (options.cacheTtlMs <= 0L) return
        val fetchedAt = options.nowMillis()
        synchronized(cacheLock) {
            cachedEntry = CacheEntry(result, fetchedAt)
        }
    }

    private suspend fun fetchLatestRelease(currentVersion: SemVer): AppUpdateCheckResult {
        val endpoint = resolveEndpoint()
            ?: return AppUpdateCheckResult.Failed(MSG_UNTRUSTED_ENDPOINT, retryable = false)

        val request = Request.Builder()
            .url(endpoint)
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", userAgent())
            .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
            .get()
            .build()

        return try {
            client.newCall(request).awaitResponse().use { response ->
                handleResponse(response, currentVersion)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: java.net.SocketTimeoutException) {
            AppUpdateCheckResult.Failed(MSG_TIMEOUT, retryable = true)
        } catch (_: java.io.InterruptedIOException) {
            AppUpdateCheckResult.Failed(MSG_TIMEOUT, retryable = true)
        } catch (_: IOException) {
            AppUpdateCheckResult.Failed(MSG_NETWORK, retryable = true)
        } catch (_: Exception) {
            AppUpdateCheckResult.Failed(MSG_UNKNOWN, retryable = true)
        }
    }

    private suspend fun handleResponse(
        response: Response,
        currentVersion: SemVer
    ): AppUpdateCheckResult {
        val code = response.code
        when {
            code == 404 -> return AppUpdateCheckResult.NoReleaseYet(currentVersion)
            code == 403 || code == 429 -> {
                val remaining = response.header("X-RateLimit-Remaining")
                val retryAfter = response.header("Retry-After")
                val rateLimited = code == 429 || remaining == "0" || retryAfter != null
                return AppUpdateCheckResult.Failed(
                    message = if (rateLimited) MSG_RATE_LIMIT else MSG_FORBIDDEN,
                    retryable = true
                )
            }
            code == 401 -> return AppUpdateCheckResult.Failed(MSG_UNAUTHORIZED, retryable = false)
            code in 500..599 -> return AppUpdateCheckResult.Failed(
                message = "更新服务暂时不可用（HTTP $code），请稍后重试",
                retryable = true
            )
            code !in 200..299 -> return AppUpdateCheckResult.Failed(
                message = "更新检查失败（HTTP $code）",
                retryable = false
            )
        }

        val bodyText = try {
            readBoundedBody(response, MAX_RESPONSE_BYTES)
        } catch (e: CancellationException) {
            throw e
        } catch (_: ResponseTooLargeException) {
            return AppUpdateCheckResult.Failed(MSG_RESPONSE_TOO_LARGE, retryable = false)
        }

        val release = try {
            ReleaseJson.decodeFromString(GitHubReleaseDto.serializer(), bodyText)
        } catch (_: Exception) {
            return AppUpdateCheckResult.Failed(MSG_INVALID_RESPONSE, retryable = false)
        }

        val tagName = release.tagName?.trim().orEmpty()
        if (tagName.isEmpty()) {
            return AppUpdateCheckResult.Failed(MSG_MISSING_TAG, retryable = false)
        }
        val latestVersion = SemVer.parse(tagName)
            ?: return AppUpdateCheckResult.Failed(MSG_UNPARSEABLE_TAG, retryable = false)

        val releasePageUrl = sanitizeTrustedUrl(release.htmlUrl, TRUSTED_GITHUB_HOSTS)
            ?: return AppUpdateCheckResult.Failed(MSG_UNTRUSTED_RELEASE_PAGE, retryable = false)

        val title = release.name?.trim()?.takeIf { it.isNotEmpty() } ?: tagName
        val releaseNotes = release.body.orEmpty()
        val publishedAt = release.publishedAt?.trim()?.takeIf { it.isNotEmpty() }
        val apk = selectApkAsset(release.assets.orEmpty())

        return if (latestVersion > currentVersion) {
            AppUpdateCheckResult.UpdateAvailable(
                latestVersion = latestVersion,
                tagName = tagName,
                title = title,
                releaseNotes = releaseNotes,
                releasePageUrl = releasePageUrl,
                apkDownloadUrl = apk?.downloadUrl,
                apkSha256 = apk?.sha256,
                apkSizeBytes = apk?.sizeBytes,
                publishedAt = publishedAt
            )
        } else {
            AppUpdateCheckResult.UpToDate(
                currentVersion = currentVersion,
                latestVersion = latestVersion,
                tagName = tagName,
                releasePageUrl = releasePageUrl
            )
        }
    }

    private fun selectApkAsset(assets: List<GitHubAssetDto>): TrustedApk? {
        for (asset in assets) {
            val name = asset.name?.trim().orEmpty()
            if (!name.endsWith(".apk", ignoreCase = true)) continue
            val url = sanitizeTrustedUrl(asset.browserDownloadUrl, TRUSTED_GITHUB_HOSTS) ?: continue
            val sizeBytes = asset.size?.takeIf { it > 0L }
            val digest = asset.digest?.takeIf { Regex("sha256:[a-fA-F0-9]{64}").matches(it) }
            return TrustedApk(url, sizeBytes, digest)
        }
        return null
    }

    private fun resolveEndpoint(): okhttp3.HttpUrl? = run {
        val raw = options.apiBaseUrl.trim()
        if (raw.isEmpty() || CONTROL_CHARS.containsMatchIn(raw)) return@run null
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return@run null
        }
        if (uri.userInfo != null || uri.rawQuery != null || uri.rawFragment != null) return@run null
        val scheme = uri.scheme?.lowercase() ?: return@run null
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return@run null
        if (host.isEmpty()) return@run null

        val cleartextTest = options.allowCleartextTestHosts && scheme == "http"
        if (scheme != "https" && !cleartextTest) return@run null
        if (!options.allowCleartextTestHosts) {
            if (host != GITHUB_API_HOST) return@run null
            if (uri.port != -1 && uri.port != 443) return@run null
        }
        if (uri.port == 0) return@run null

        val base = raw.trimEnd('/')
        val endpoint = if (base.endsWith("/releases/latest")) base else "$base/releases/latest"
        endpoint.toHttpUrlOrNull()
    }

    private fun userAgent(): String {
        val version = options.currentVersion.trim()
            .replace(UNSAFE_HEADER_CHARS, "_")
            .take(64)
            .ifEmpty { "unknown" }
        return "$USER_AGENT_PREFIX/$version"
    }

    /**
     * Enforces the update-check timeouts and no-redirect policy even when a
     * caller-injected client is supplied (so shared connection pools can be reused
     * without inheriting its redirect or timeout policy).
     */
    private fun buildHttpClient(injected: OkHttpClient?): OkHttpClient =
        (injected ?: OkHttpClient())
            .newBuilder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .callTimeout(20, TimeUnit.SECONDS)
            // The API endpoint itself must not redirect; links from the body are validated separately.
            .followRedirects(false)
            .followSslRedirects(false)
            .build()

    private data class TrustedApk(
        val downloadUrl: String,
        val sizeBytes: Long?,
        val sha256: String?
    )

    private suspend fun readBoundedBody(response: Response, maxBytes: Int): String =
        withContext(Dispatchers.IO) {
            val body = response.body ?: return@withContext ""
            val declaredLength = body.contentLength()
            if (declaredLength > maxBytes) throw ResponseTooLargeException()
            val stream = body.byteStream()
            val out = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8 * 1024)
            var total = 0
            stream.use {
                while (true) {
                    val read = it.read(buffer)
                    if (read < 0) break
                    if (read == 0) continue
                    total += read
                    if (total > maxBytes) throw ResponseTooLargeException()
                    out.write(buffer, 0, read)
                }
            }
            out.toString(Charsets.UTF_8.name())
        }

    private class ResponseTooLargeException : Exception()

    companion object {
        const val USER_AGENT_PREFIX = "LinkSwift-Android"
        const val GITHUB_API_VERSION = "2022-11-28"
        const val DEFAULT_API_BASE_URL = "https://api.github.com/repos/MomoDaviluke/LinkSwift"
        const val DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000L

        private const val GITHUB_API_HOST = "api.github.com"
        private const val MAX_RESPONSE_BYTES = 1024 * 1024

        private val TRUSTED_GITHUB_HOSTS = setOf(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com"
        )

        private val CONTROL_CHARS = Regex("[\\x00-\\x1f\\x7f]")
        private val UNSAFE_HEADER_CHARS = Regex("[^A-Za-z0-9._+-]")

        private const val MSG_INVALID_CURRENT_VERSION = "当前应用版本号无效，无法检查更新"
        private const val MSG_UNTRUSTED_ENDPOINT = "更新服务地址不受信任，已中止检查"
        private const val MSG_TIMEOUT = "检查更新超时，请稍后重试"
        private const val MSG_NETWORK = "无法连接更新服务，请检查网络后重试"
        private const val MSG_UNKNOWN = "检查更新失败，请稍后重试"
        private const val MSG_RATE_LIMIT = "GitHub API 请求过于频繁，请稍后重试"
        private const val MSG_FORBIDDEN = "更新服务暂时拒绝请求，请稍后重试"
        private const val MSG_UNAUTHORIZED = "更新服务鉴权失败，已中止检查"
        private const val MSG_RESPONSE_TOO_LARGE = "更新服务返回的数据超出安全上限"
        private const val MSG_INVALID_RESPONSE = "更新服务返回的数据格式异常"
        private const val MSG_MISSING_TAG = "更新信息缺少版本号"
        private const val MSG_UNPARSEABLE_TAG = "更新版本号格式无法识别"
        private const val MSG_UNTRUSTED_RELEASE_PAGE = "更新发布页链接不受信任，已中止检查"

        private val ReleaseJson = Json {
            ignoreUnknownKeys = true
            isLenient = true
        }

        /** Validates and normalizes a URL against the exact GitHub host allowlist. */
        private fun sanitizeTrustedUrl(raw: String?, allowedHosts: Set<String>): String? {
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
}

@Serializable
private data class GitHubReleaseDto(
    @SerialName("tag_name") val tagName: String? = null,
    val name: String? = null,
    @SerialName("html_url") val htmlUrl: String? = null,
    val body: String? = null,
    @SerialName("published_at") val publishedAt: String? = null,
    val assets: List<GitHubAssetDto>? = null
)

@Serializable
private data class GitHubAssetDto(
    val digest: String? = null,
    val name: String? = null,
    @SerialName("browser_download_url") val browserDownloadUrl: String? = null,
    val size: Long? = null
)

private suspend fun Call.awaitResponse(): Response = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { runCatching { cancel() } }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (continuation.isActive) continuation.resumeWithException(e)
        }

        override fun onResponse(call: Call, response: Response) {
            if (continuation.isActive) {
                continuation.resume(response) { response.close() }
            } else {
                runCatching { response.close() }
            }
        }
    })
}
