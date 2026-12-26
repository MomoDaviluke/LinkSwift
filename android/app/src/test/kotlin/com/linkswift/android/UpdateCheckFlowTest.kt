package com.linkswift.android

import com.linkswift.core.driver.AppUpdateCheckResult
import com.linkswift.core.model.SemVer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateCheckFlowTest {
    private fun semVer(raw: String): SemVer = requireNotNull(SemVer.parse(raw))

    private fun upToDate() = AppUpdateCheckResult.UpToDate(
        currentVersion = semVer("2.0.0"),
        latestVersion = semVer("2.0.0"),
        tagName = "v2.0.0",
        releasePageUrl = "https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.0.0"
    )

    private fun updateAvailable() = AppUpdateCheckResult.UpdateAvailable(
        latestVersion = semVer("2.1.0"),
        tagName = "v2.1.0",
        title = "LinkSwift 2.1.0",
        releaseNotes = "新增功能\n\n修复问题",
        releasePageUrl = "https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.1.0",
        apkDownloadUrl = "https://github.com/MomoDaviluke/LinkSwift/releases/download/v2.1.0/app-release.apk",
        apkSizeBytes = 2_000_000L,
        publishedAt = "2026-12-26T00:00:00Z"
    )

    @Test
    fun stateTransitionsIdleToCheckingToUpToDateAndForwardsForceFlag() = runBlocking {
        var forceSeen: Boolean? = null
        var checkingDuringCall: Boolean? = null
        var resultDuringCall: AppUpdateCheckResult? = null
        val holder = arrayOfNulls<UpdateCheckFlow>(1)
        val flow = UpdateCheckFlow(currentVersion = "2.0.0-debug") { force ->
            forceSeen = force
            val current = holder[0]!!.state.value
            checkingDuringCall = current.checking
            resultDuringCall = current.result
            upToDate()
        }
        holder[0] = flow

        val initial = flow.state.value
        assertEquals("2.0.0", initial.currentVersion)
        assertFalse(initial.checking)
        assertNull(initial.result)

        val result = flow.checkForUpdate(forceRefresh = true)
        assertEquals(true, forceSeen)
        assertEquals(true, checkingDuringCall)
        assertNull(resultDuringCall)
        assertTrue(result is AppUpdateCheckResult.UpToDate)

        val finalState = flow.state.value
        assertEquals("2.0.0", finalState.currentVersion)
        assertFalse(finalState.checking)
        assertEquals(result, finalState.result)
    }

    @Test
    fun exposesUpdateAvailableAndNoReleaseYetResultsInState() = runBlocking {
        val flow = UpdateCheckFlow("2.0.0") { updateAvailable() }
        val available = flow.checkForUpdate()
        assertTrue(available is AppUpdateCheckResult.UpdateAvailable)
        val availableState = flow.state.value
        assertEquals(available, availableState.result)
        assertFalse(availableState.checking)
        assertEquals("发现新版本 2.1.0", UpdateCheckMessages.snackbarMessage(available))

        val noRelease = AppUpdateCheckResult.NoReleaseYet(semVer("2.0.0"))
        val releaseFlow = UpdateCheckFlow("2.0.0") { noRelease }
        val outcome = releaseFlow.checkForUpdate()
        assertEquals(noRelease, outcome)
        assertEquals(noRelease, releaseFlow.state.value.result)
        assertFalse(releaseFlow.state.value.checking)
        assertNull(UpdateCheckMessages.snackbarMessage(noRelease))
    }

    @Test
    fun failedResultIsStoredWithRetryableFlag() = runBlocking {
        val failure = AppUpdateCheckResult.Failed("无法连接更新服务，请检查网络后重试", retryable = true)
        val flow = UpdateCheckFlow("2.0.0") { failure }
        val result = flow.checkForUpdate()

        assertEquals(failure, result)
        val state = flow.state.value
        assertEquals(failure, state.result)
        assertFalse(state.checking)
        assertTrue((state.result as AppUpdateCheckResult.Failed).retryable)
        assertNull(UpdateCheckMessages.snackbarMessage(result))
    }

    @Test
    fun unexpectedCheckerExceptionBecomesSanitizedFailureAndClearsCheckingFlag() = runBlocking {
        val flow = UpdateCheckFlow("2.0.0") { throw IllegalStateException("secret token leaked") }
        val result = flow.checkForUpdate()

        assertTrue(result is AppUpdateCheckResult.Failed)
        val failed = result as AppUpdateCheckResult.Failed
        assertEquals(UpdateCheckFlow.MSG_FALLBACK_FAILURE, failed.message)
        assertTrue(failed.retryable)
        assertFalse(failed.message.contains("secret"))
        assertFalse(failed.message.contains("token"))
        val state = flow.state.value
        assertFalse(state.checking)
        assertEquals(result, state.result)
    }

    @Test
    fun cancellationResetsCheckingFlagAndRethrows() = runBlocking {
        val flow = UpdateCheckFlow("2.0.0") { throw CancellationException("cancelled") }
        val error = runCatching { flow.checkForUpdate() }.exceptionOrNull()
        assertTrue(error is CancellationException)
        assertFalse(flow.state.value.checking)
    }

    @Test
    fun releaseNotesSummaryCollapsesBlankLinesAndTruncates() {
        assertEquals("第一行\n第二行", UpdateCheckMessages.releaseNotesSummary("  第一行 \n\n  第二行  \n"))
        assertEquals("", UpdateCheckMessages.releaseNotesSummary(null))
        val longNotes = "a".repeat(300)
        val summary = UpdateCheckMessages.releaseNotesSummary(longNotes, maxLength = 10)
        assertEquals("aaaaaaaaaa…", summary)
        assertEquals(11, summary.length)
    }

    @Test
    fun updateApkUrlAllowlistRejectsUntrustedHostsSchemesAndUserInfo() {
        val apkUrl = "https://github.com/MomoDaviluke/LinkSwift/releases/download/v2.1.0/app-release.apk"
        assertEquals(apkUrl, UpdateApkDownloads.trustedDownloadUrl(apkUrl))
        val objectsUrl = "https://objects.githubusercontent.com/ab/cd/app.apk?sig=abc"
        assertEquals(objectsUrl, UpdateApkDownloads.trustedDownloadUrl(objectsUrl))
        val releaseAssetsUrl =
            "https://release-assets.githubusercontent.com/x/app.apk"
        assertEquals(releaseAssetsUrl, UpdateApkDownloads.trustedDownloadUrl(releaseAssetsUrl))

        for (bad in listOf(
            "http://github.com/MomoDaviluke/LinkSwift/releases/download/v2.1.0/app.apk",
            "https://evil.example.com/app.apk",
            "https://github.com.evil.example.com/app.apk",
            "https://user:inlinePass456@github.com/app.apk",
            "https://github.com:8443/app.apk",
            "javascript:alert(1)",
            "https://github.com/",
            "https://github.com",
            "file:///sdcard/app.apk",
            "",
            null
        )) {
            assertNull("must reject: $bad", UpdateApkDownloads.trustedDownloadUrl(bad))
        }

        val releasePage = "https://github.com/MomoDaviluke/LinkSwift/releases/tag/v2.1.0"
        assertEquals(releasePage, UpdateApkDownloads.trustedReleasePageUrl(releasePage))
        assertNull(
            UpdateApkDownloads.trustedReleasePageUrl(
                "https://objects.githubusercontent.com/MomoDaviluke/LinkSwift/releases/tag/v2.1.0"
            )
        )
        assertNull(UpdateApkDownloads.trustedReleasePageUrl("https://evil.example.com/release"))
    }

    @Test
    fun apkFileNameSanitizesTagAndKeepsApkSuffix() {
        assertEquals("LinkSwift-v2.1.0.apk", UpdateApkDownloads.apkFileName("v2.1.0"))
        assertEquals("LinkSwift-update.apk", UpdateApkDownloads.apkFileName("   "))
        assertEquals("LinkSwift-update.apk", UpdateApkDownloads.apkFileName(null))
        val dirty = UpdateApkDownloads.apkFileName("../../evil:tag?")
        assertTrue(dirty.endsWith(".apk"))
        assertFalse(dirty.contains("/"))
        assertFalse(dirty.contains(".."))
        assertFalse(dirty.contains(":"))
    }
}
