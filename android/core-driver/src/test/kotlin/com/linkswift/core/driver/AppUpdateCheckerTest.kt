package com.linkswift.core.driver

import com.linkswift.core.model.SemVer
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

class AppUpdateCheckerTest {

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private var now = 1_000_000L

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient.Builder()
            .connectTimeout(2, TimeUnit.SECONDS)
            .readTimeout(2, TimeUnit.SECONDS)
            .writeTimeout(2, TimeUnit.SECONDS)
            .callTimeout(3, TimeUnit.SECONDS)
            .build()
        now = 1_000_000L
    }

    @After
    fun tearDown() {
        runCatching { server.shutdown() }
    }

    private fun options(
        currentVersion: String = "1.0.0-phase2-debug",
        apiBaseUrl: String = server.url("/repos/MomoDaviluke/LinkSwift").toString().trimEnd('/'),
        allowCleartextTestHosts: Boolean = true,
        cacheTtlMs: Long = AppUpdateChecker.DEFAULT_CACHE_TTL_MS
    ): AppUpdateChecker.Options = AppUpdateChecker.Options(
        currentVersion = currentVersion,
        apiBaseUrl = apiBaseUrl,
        httpClient = client,
        allowCleartextTestHosts = allowCleartextTestHosts,
        cacheTtlMs = cacheTtlMs,
        nowMillis = { now }
    )

    private fun ok(body: String): MockResponse = MockResponse()
        .setResponseCode(200)
        .setHeader("Content-Type", "application/json; charset=utf-8")
        .setBody(body)

    private fun jsonEscape(value: String): String = value
        .replace("\\", "\\\\")
        .replace("\"", "\\\"")
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")

    private fun releasePayload(
        tagName: String = "v2.0.0",
        name: String = "LinkSwift 2.0.0",
        htmlUrl: String = "https://github.com/MomoDaviluke/LinkSwift/releases/tag/$tagName",
        notes: String = "## 更新内容\n- 修复下载稳定性",
        publishedAt: String? = "2026-12-20T08:30:00Z",
        assetsJson: String = """[{"name":"app-release.apk","browser_download_url":"https://github.com/MomoDaviluke/LinkSwift/releases/download/$tagName/app-release.apk","size":12345678,"digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]"""
    ): String {
        val publishedField = if (publishedAt == null) "null" else "\"${jsonEscape(publishedAt)}\""
        return """
            {
              "url": "https://api.github.com/repos/MomoDaviluke/LinkSwift/releases/1",
              "tag_name": "${jsonEscape(tagName)}",
              "name": "${jsonEscape(name)}",
              "html_url": "${jsonEscape(htmlUrl)}",
              "body": "${jsonEscape(notes)}",
              "published_at": $publishedField,
              "draft": false,
              "prerelease": false,
              "author": {"login": "MomoDaviluke", "id": 1},
              "unknown_future_field": {"nested": [1, 2, 3]},
              "assets": $assetsJson
            }
        """.trimIndent()
    }

    @Test
    fun detectsUpdateAndExtractsTrustedApkAsset() = runBlocking {
        val payload = releasePayload(
            assetsJson = """[
              {"name":"app-release.apk","browser_download_url":"http://github.com/MomoDaviluke/LinkSwift/releases/download/v2.0.0/app-release.apk","size":1},
              {"name":"LinkSwift-2.0.0-windows.zip","browser_download_url":"https://github.com/MomoDaviluke/LinkSwift/releases/download/v2.0.0/LinkSwift-2.0.0-windows.zip","size":500},
              {"name":"app-release.apk","browser_download_url":"https://github.com/MomoDaviluke/LinkSwift/releases/download/v2.0.0/app-release.apk","size":12345678,"digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
            ]"""
        )
        server.enqueue(ok(payload))

        val result = AppUpdateChecker(options()).checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.UpdateAvailable)
        val update = result as AppUpdateCheckResult.UpdateAvailable
        assertEquals(SemVer(2, 0, 0), update.latestVersion)
        assertEquals("v2.0.0", update.tagName)
        assertEquals("LinkSwift 2.0.0", update.title)
        assertEquals("## 更新内容\n- 修复下载稳定性", update.releaseNotes)
        assertEquals("https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0", update.releasePageUrl)
        assertEquals(
            "https://github.com/MomoDaviluke/LinkSwift/releases/download/v2.0.0/app-release.apk",
            update.apkDownloadUrl
        )
        assertEquals("sha256:" + "a".repeat(64), update.apkSha256)
        assertEquals(12345678L, update.apkSizeBytes)
        assertEquals("2026-12-20T08:30:00Z", update.publishedAt)

        val recorded = server.takeRequest(1, TimeUnit.SECONDS)
        assertNotNull(recorded)
        assertEquals("GET", recorded!!.method)
        assertEquals("/repos/MomoDaviluke/LinkSwift/releases/latest", recorded.path)
        assertEquals("application/vnd.github+json", recorded.getHeader("Accept"))
        assertEquals("LinkSwift-Android/1.0.0-phase2-debug", recorded.getHeader("User-Agent"))
        assertEquals(AppUpdateChecker.GITHUB_API_VERSION, recorded.getHeader("X-GitHub-Api-Version"))
        assertNull(recorded.getHeader("Authorization"))
    }

    @Test
    fun acceptsFullReleaseEndpointInApiBaseUrl() = runBlocking {
        server.enqueue(ok(releasePayload()))
        val base = server.url("/api/releases/latest").toString().trimEnd('/')
        val result = AppUpdateChecker(options(apiBaseUrl = base)).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.UpdateAvailable)
        val recorded = server.takeRequest(1, TimeUnit.SECONDS)
        assertNotNull(recorded)
        assertEquals("/api/releases/latest", recorded!!.path)
    }

    @Test
    fun reportsUpToDateWhenCurrentVersionEqualsLatestRelease() = runBlocking {
        server.enqueue(ok(releasePayload(tagName = "v2.0.0")))
        val result = AppUpdateChecker(options(currentVersion = "2.0.0")).checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.UpToDate)
        val upToDate = result as AppUpdateCheckResult.UpToDate
        assertEquals(SemVer(2, 0, 0), upToDate.currentVersion)
        assertEquals(SemVer(2, 0, 0), upToDate.latestVersion)
        assertEquals("v2.0.0", upToDate.tagName)
        assertEquals("https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0", upToDate.releasePageUrl)
    }

    @Test
    fun debugSuffixedCurrentVersionIsNotPromptedToUpdateToSameRelease() = runBlocking {
        server.enqueue(ok(releasePayload(tagName = "v2.0.0")))
        val result = AppUpdateChecker(options(currentVersion = "2.0.0-debug")).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.UpToDate)
    }

    @Test
    fun prereleaseTagIsNotNewerThanSameStableVersion() = runBlocking {
        server.enqueue(ok(releasePayload(tagName = "v2.0.0-rc.1")))
        val result = AppUpdateChecker(options(currentVersion = "2.0.0")).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.UpToDate)

        server.enqueue(ok(releasePayload(tagName = "v3.0.0-beta.1")))
        val higherCore = AppUpdateChecker(options(currentVersion = "2.0.0")).checkForUpdate()
        assertTrue(higherCore is AppUpdateCheckResult.UpdateAvailable)
        assertEquals(SemVer(3, 0, 0, listOf("beta", "1")), (higherCore as AppUpdateCheckResult.UpdateAvailable).latestVersion)
    }

    @Test
    fun returnsNoReleaseYetOn404WithoutScaryError() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(404)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"message":"Not Found","documentation_url":"https://docs.github.com/rest"}""")
        )
        val result = AppUpdateChecker(options()).checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.NoReleaseYet)
        val noRelease = result as AppUpdateCheckResult.NoReleaseYet
        assertEquals(SemVer(1, 0, 0, listOf("phase2")), noRelease.currentVersion)
    }

    @Test
    fun maps403RateLimitToRetryableSanitizedFailure() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(403)
                .setHeader("X-RateLimit-Remaining", "0")
                .setHeader("X-RateLimit-Reset", "1767225600")
                .setBody("""{"message":"API rate limit exceeded for 203.0.113.9.","documentation_url":"https://docs.github.com/rest"}""")
        )
        val result = AppUpdateChecker(options()).checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.Failed)
        val failed = result as AppUpdateCheckResult.Failed
        assertTrue(failed.retryable)
        assertTrue(failed.message.contains("频繁"))
        assertFalse(failed.message.contains("203.0.113.9"))
        assertFalse(failed.message.contains("rate limit exceeded"))
    }

    @Test
    fun maps403WithoutRateLimitHeadersToRetryableFailure() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(403).setBody("forbidden details"))
        val result = AppUpdateChecker(options()).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.Failed)
        val failed = result as AppUpdateCheckResult.Failed
        assertTrue(failed.retryable)
        assertFalse(failed.message.contains("forbidden details"))
    }

    @Test
    fun maps429TooManyRequestsToRetryableFailure() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "60"))
        val result = AppUpdateChecker(options()).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.Failed)
        assertTrue((result as AppUpdateCheckResult.Failed).retryable)
    }

    @Test
    fun mapsServerErrorsToRetryableFailureWithSanitizedMessage() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(503)
                .setBody("<html>internal stacktrace with sensitive-host.internal</html>")
        )
        val result = AppUpdateChecker(options()).checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.Failed)
        val failed = result as AppUpdateCheckResult.Failed
        assertTrue(failed.retryable)
        assertTrue(failed.message.contains("503"))
        assertFalse(failed.message.contains("stacktrace"))
        assertFalse(failed.message.contains("sensitive-host"))
    }

    @Test
    fun maps401ToNonRetryableFailure() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"message":"Bad credentials"}"""))
        val result = AppUpdateChecker(options()).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.Failed)
        assertFalse((result as AppUpdateCheckResult.Failed).retryable)
    }

    @Test
    fun mapsNetworkFailureToRetryableFailure() = runBlocking {
        val checker = AppUpdateChecker(options())
        server.shutdown()
        val result = checker.checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.Failed)
        val failed = result as AppUpdateCheckResult.Failed
        assertTrue(failed.retryable)
        assertTrue(failed.message.isNotBlank())
    }

    @Test
    fun filtersUntrustedAndNonHttpsApkAssets() = runBlocking {
        val payload = releasePayload(
            assetsJson = """[
              {"name":"bad-scheme.apk","browser_download_url":"http://github.com/MomoDaviluke/LinkSwift/releases/download/v2.0.0/app.apk","size":10},
              {"name":"bad-host.apk","browser_download_url":"https://evil.example.com/app.apk","size":10},
              {"name":"bad-suffix.apk","browser_download_url":"https://github.com.evil.example/app.apk","size":10},
              {"name":"bad-prefix.apk","browser_download_url":"https://evilgithub.com/app.apk","size":10},
              {"name":"bad-userinfo.apk","browser_download_url":"https://github.com@evil.example/app.apk","size":10},
              {"name":"bad-port.apk","browser_download_url":"https://github.com:8443/app.apk","size":10},
              {"name":"bad-root.apk","browser_download_url":"https://github.com/","size":10},
              {"name":"app.aab","browser_download_url":"https://github.com/MomoDaviluke/LinkSwift/releases/download/v2.0.0/app.aab","size":10}
            ]"""
        )
        server.enqueue(ok(payload))

        val result = AppUpdateChecker(options()).checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.UpdateAvailable)
        val update = result as AppUpdateCheckResult.UpdateAvailable
        assertNull(update.apkDownloadUrl)
        assertNull(update.apkSizeBytes)
    }

    @Test
    fun acceptsAllWhitelistedGithubAssetHostsAndNormalizesHost() = runBlocking {
        val hosts = listOf(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "GitHub.com"
        )
        for (host in hosts) {
            val url = "https://$host/MomoDaviluke/LinkSwift/releases/download/v2.0.0/app-release.apk"
            val payload = releasePayload(
                assetsJson = """[{"name":"app-release.apk","browser_download_url":"$url","size":100}]"""
            )
            server.enqueue(ok(payload))
            val result = AppUpdateChecker(options(currentVersion = "1.0.0")).checkForUpdate()
            assertTrue(result is AppUpdateCheckResult.UpdateAvailable)
            val update = result as AppUpdateCheckResult.UpdateAvailable
            assertEquals(
                "https://${host.lowercase()}/MomoDaviluke/LinkSwift/releases/download/v2.0.0/app-release.apk",
                update.apkDownloadUrl
            )
            assertEquals(100L, update.apkSizeBytes)
        }
        assertEquals(hosts.size, server.requestCount)
    }

    @Test
    fun rejectsUntrustedOrCleartextReleasePageUrl() = runBlocking {
        val badUrls = listOf(
            "https://evil.example.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0",
            "http://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0",
            "https://github.com.evil.example/releases/tag/v2.0.0",
            "https://github.com@evil.example/releases/tag/v2.0.0",
            "https://github.com:8443/MomoDaviluke/LinkSwift/releases/tag/v2.0.0"
        )
        for (badUrl in badUrls) {
            server.enqueue(ok(releasePayload(htmlUrl = badUrl)))
            val result = AppUpdateChecker(options()).checkForUpdate()
            assertTrue("url=$badUrl", result is AppUpdateCheckResult.Failed)
            val failed = result as AppUpdateCheckResult.Failed
            assertFalse("url=$badUrl", failed.retryable)
            assertFalse(failed.message.contains("evil.example"))
        }
    }

    @Test
    fun rejectsMalformedOrIncompleteReleasePayloads() = runBlocking {
        server.enqueue(ok("<html>not json</html>"))
        val malformed = AppUpdateChecker(options()).checkForUpdate()
        assertTrue(malformed is AppUpdateCheckResult.Failed)
        assertFalse((malformed as AppUpdateCheckResult.Failed).retryable)

        server.enqueue(ok("""{"html_url":"https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0","assets":[]}"""))
        val missingTag = AppUpdateChecker(options()).checkForUpdate()
        assertTrue(missingTag is AppUpdateCheckResult.Failed)
        assertFalse((missingTag as AppUpdateCheckResult.Failed).retryable)

        server.enqueue(
            ok("""{"tag_name":"nightly-build","html_url":"https://github.com/MomoDaviluke/LinkSwift/releases/tag/nightly-build"}""")
        )
        val badTag = AppUpdateChecker(options()).checkForUpdate()
        assertTrue(badTag is AppUpdateCheckResult.Failed)
        assertFalse((badTag as AppUpdateCheckResult.Failed).retryable)

        server.enqueue(ok("""{"tag_name":"v2.0.0"}"""))
        val missingPage = AppUpdateChecker(options()).checkForUpdate()
        assertTrue(missingPage is AppUpdateCheckResult.Failed)
        assertFalse((missingPage as AppUpdateCheckResult.Failed).retryable)
    }

    @Test
    fun handlesOptionalReleaseFieldsAndFallsBackToTagNameAsTitle() = runBlocking {
        server.enqueue(
            ok("""{"tag_name":"v2.0.0","html_url":"https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0"}""")
        )
        val result = AppUpdateChecker(options(currentVersion = "1.0.0")).checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.UpdateAvailable)
        val update = result as AppUpdateCheckResult.UpdateAvailable
        assertEquals("v2.0.0", update.title)
        assertEquals("", update.releaseNotes)
        assertNull(update.apkDownloadUrl)
        assertNull(update.apkSizeBytes)
        assertNull(update.publishedAt)
    }

    @Test
    fun cachesResultWithinTtlAndForceRefreshBypassesCache() = runBlocking {
        server.enqueue(ok(releasePayload(tagName = "v2.0.0")))
        server.enqueue(ok(releasePayload(tagName = "v2.1.0")))
        server.enqueue(ok(releasePayload(tagName = "v2.2.0")))
        val checker = AppUpdateChecker(
            options(currentVersion = "1.0.0", cacheTtlMs = AppUpdateChecker.DEFAULT_CACHE_TTL_MS)
        )
        now = 1_000_000L

        val first = checker.checkForUpdate() as AppUpdateCheckResult.UpdateAvailable
        assertEquals("2.0.0", first.latestVersion.toString())
        assertEquals(1, server.requestCount)

        now += 5 * 60 * 1000L
        val cached = checker.checkForUpdate() as AppUpdateCheckResult.UpdateAvailable
        assertEquals("2.0.0", cached.latestVersion.toString())
        assertEquals(1, server.requestCount)

        val forced = checker.checkForUpdate(forceRefresh = true) as AppUpdateCheckResult.UpdateAvailable
        assertEquals("2.1.0", forced.latestVersion.toString())
        assertEquals(2, server.requestCount)

        now += 10 * 60 * 1000L
        val refreshed = checker.checkForUpdate() as AppUpdateCheckResult.UpdateAvailable
        assertEquals("2.2.0", refreshed.latestVersion.toString())
        assertEquals(3, server.requestCount)
    }

    @Test
    fun clearCacheForcesNextCheckToHitNetwork() = runBlocking {
        server.enqueue(ok(releasePayload(tagName = "v2.0.0")))
        server.enqueue(ok(releasePayload(tagName = "v2.1.0")))
        val checker = AppUpdateChecker(options(currentVersion = "1.0.0"))

        val first = checker.checkForUpdate() as AppUpdateCheckResult.UpdateAvailable
        assertEquals("2.0.0", first.latestVersion.toString())
        checker.clearCache()
        val second = checker.checkForUpdate() as AppUpdateCheckResult.UpdateAvailable
        assertEquals("2.1.0", second.latestVersion.toString())
        assertEquals(2, server.requestCount)
    }

    @Test
    fun failedResultIsNotCached() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(503))
        server.enqueue(ok(releasePayload(tagName = "v2.0.0")))
        val checker = AppUpdateChecker(options(currentVersion = "1.0.0"))

        val first = checker.checkForUpdate()
        assertTrue(first is AppUpdateCheckResult.Failed)
        val second = checker.checkForUpdate()
        assertTrue(second is AppUpdateCheckResult.UpdateAvailable)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun zeroTtlDisablesCache() = runBlocking {
        server.enqueue(ok(releasePayload(tagName = "v2.0.0")))
        server.enqueue(ok(releasePayload(tagName = "v2.1.0")))
        val checker = AppUpdateChecker(options(currentVersion = "1.0.0", cacheTtlMs = 0L))

        checker.checkForUpdate()
        val second = checker.checkForUpdate() as AppUpdateCheckResult.UpdateAvailable
        assertEquals("2.1.0", second.latestVersion.toString())
        assertEquals(2, server.requestCount)
    }

    @Test
    fun invalidCurrentVersionFailsWithoutNetworkCall() = runBlocking {
        val result = AppUpdateChecker(options(currentVersion = "21.0.12.1+1")).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.Failed)
        assertFalse((result as AppUpdateCheckResult.Failed).retryable)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun rejectsCleartextOrNonGithubApiEndpointUnlessTestHostsAllowed() = runBlocking {
        val cleartext = AppUpdateChecker(
            options(
                apiBaseUrl = "http://api.github.com/repos/MomoDaviluke/LinkSwift",
                allowCleartextTestHosts = false
            )
        ).checkForUpdate()
        assertTrue(cleartext is AppUpdateCheckResult.Failed)
        assertFalse((cleartext as AppUpdateCheckResult.Failed).retryable)

        val untrustedHost = AppUpdateChecker(
            options(
                apiBaseUrl = "https://evil.example.com/repos/MomoDaviluke/LinkSwift",
                allowCleartextTestHosts = false
            )
        ).checkForUpdate()
        assertTrue(untrustedHost is AppUpdateCheckResult.Failed)
        assertFalse((untrustedHost as AppUpdateCheckResult.Failed).retryable)

        val withUserInfo = AppUpdateChecker(
            options(
                apiBaseUrl = "https://user@api.github.com/repos/MomoDaviluke/LinkSwift",
                allowCleartextTestHosts = false
            )
        ).checkForUpdate()
        assertTrue(withUserInfo is AppUpdateCheckResult.Failed)
        assertFalse((withUserInfo as AppUpdateCheckResult.Failed).retryable)

        assertEquals(0, server.requestCount)
    }

    @Test
    fun sendsExpectedUserAgentForVersionNameWithMetadata() = runBlocking {
        server.enqueue(ok(releasePayload()))
        val result = AppUpdateChecker(options(currentVersion = "v2.0.0-beta.1+exp.sha")).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.UpdateAvailable)
        val recorded = server.takeRequest(1, TimeUnit.SECONDS)
        assertNotNull(recorded)
        assertEquals("LinkSwift-Android/v2.0.0-beta.1+exp.sha", recorded!!.getHeader("User-Agent"))
        assertNull(recorded.getHeader("X-Injected"))
    }

    @Test
    fun rejectsCurrentVersionWithHeaderInjectionBeforeNetworkCall() = runBlocking {
        val result = AppUpdateChecker(options(currentVersion = "2.0.0\r\nX-Injected: yes")).checkForUpdate()
        assertTrue(result is AppUpdateCheckResult.Failed)
        assertFalse((result as AppUpdateCheckResult.Failed).retryable)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun secondaryConstructorUsesDefaultEndpointOptions() {
        // Ensures the convenience constructor is wired to Options without touching the network.
        val checker = AppUpdateChecker(currentVersion = "not-a-version", httpClient = client)
        runBlocking {
            val result = checker.checkForUpdate()
            assertTrue(result is AppUpdateCheckResult.Failed)
            assertFalse((result as AppUpdateCheckResult.Failed).retryable)
        }
    }

    @Test
    fun injectedClientRedirectPolicyIsOverriddenToNeverFollowRedirects() = runBlocking {
        // A caller-injected client that normally follows redirects must not be allowed to
        // redirect the GitHub API request to another host.
        client = client.newBuilder()
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
        server.enqueue(
            MockResponse()
                .setResponseCode(302)
                .setHeader("Location", server.url("/redirected").toString())
        )
        server.enqueue(ok(releasePayload()))

        val result = AppUpdateChecker(options()).checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.Failed)
        val failed = result as AppUpdateCheckResult.Failed
        assertFalse(failed.retryable)
        assertTrue(failed.message.contains("302"))
        assertEquals(1, server.requestCount)
    }
}
