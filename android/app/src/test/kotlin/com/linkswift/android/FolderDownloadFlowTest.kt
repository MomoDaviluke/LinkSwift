package com.linkswift.android

import com.linkswift.core.download.EnqueueDownloadRequest
import com.linkswift.core.driver.FolderPlanOptions
import com.linkswift.core.model.AuthKind
import com.linkswift.core.model.DownloadLinkResult
import com.linkswift.core.model.DownloadSourceRef
import com.linkswift.core.model.DownloadTask
import com.linkswift.core.model.DriveCapabilities
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriveListPage
import com.linkswift.core.model.DriverAuthStatus
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanDriver
import com.linkswift.core.model.PanId
import com.linkswift.core.model.SourceScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FolderDownloadFlowTest {
    private class FakeFolderDriver(
        override val panId: PanId = PanId.QUARK,
        override val capabilities: DriveCapabilities = DriveCapabilities(
            browse = true,
            directDownload = true,
            authKind = AuthKind.COOKIE
        ),
        private val pagesByDir: Map<String, List<DriveListPage>> = emptyMap(),
        private val failNames: Set<String> = emptySet(),
        private val onResolve: suspend (DriveEntry) -> Unit = {}
    ) : PanDriver {
        override val id: String = "fake-driver"
        override val displayName: String = "Fake Pan"
        val resolvedEntries: MutableList<DriveEntry> = mutableListOf()

        override suspend fun checkAuth(): DriverAuthStatus = DriverAuthStatus(true, "ok")

        override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
            val pages = pagesByDir[dirId ?: "root"] ?: emptyList()
            val index = cursor?.toIntOrNull() ?: 0
            return pages.getOrNull(index) ?: DriveListPage(
                driverId = id,
                path = dirId ?: "/",
                dirId = dirId,
                entries = emptyList(),
                hasMore = false,
                nextCursor = null
            )
        }

        override suspend fun resolveDownload(entry: DriveEntry): DownloadLinkResult {
            resolvedEntries.add(entry)
            onResolve(entry)
            if (entry.name in failNames) {
                throw DriverError(DriverErrorCode.NOT_FOUND, "模拟解析失败", retryable = false)
            }
            return DownloadLinkResult(
                url = "https://cdn.example.com/files/${entry.id}",
                mirrorUrls = listOf("https://mirror.example.com/files/${entry.id}"),
                headers = mapOf("Referer" to "https://pan.example.com/"),
                fileName = entry.name,
                sizeBytes = entry.sizeBytes,
                recommendedThreads = 12,
                serverSpeedCapHint = "hint-${entry.id}"
            )
        }
    }

    private fun dir(id: String, name: String, driverId: String = "fake-driver"): DriveEntry = DriveEntry(
        id = id,
        name = name,
        path = "/$name",
        isDir = true,
        panId = PanId.QUARK,
        driverId = driverId
    )

    private fun file(
        id: String,
        name: String,
        sizeBytes: Long = 0L,
        driverId: String = "fake-driver"
    ): DriveEntry = DriveEntry(
        id = id,
        name = name,
        path = "/$name",
        isDir = false,
        sizeBytes = sizeBytes,
        panId = PanId.QUARK,
        driverId = driverId
    )

    private fun page(dirId: String, entries: List<DriveEntry>): DriveListPage = DriveListPage(
        driverId = "fake-driver",
        path = "/",
        dirId = dirId,
        entries = entries,
        hasMore = false,
        nextCursor = null
    )

    private fun capturingFlow(requests: MutableList<EnqueueDownloadRequest>): FolderDownloadFlow =
        FolderDownloadFlow(
            enqueue = { request ->
                requests.add(request)
                DownloadTask(
                    id = "task-${requests.size}",
                    url = request.url,
                    fileName = request.fileName,
                    panId = request.panId,
                    sourceRef = request.sourceRef,
                    relativeSubdir = request.relativeSubdir
                )
            }
        )

    @Test
    fun nestedFolderEnqueuesEveryFileWithRelativeSubdirAndSourceRef() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        listOf(
                            file("f0", "intro.mp4", 100L, driverId = ""),
                            dir("d1", "Week1")
                        )
                    )
                ),
                "d1" to listOf(page("d1", listOf(file("f1", "01.mp4", 200L))))
            )
        )
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val progress = mutableListOf<Pair<Int, Int>>()
        val summary = capturingFlow(requests).planAndEnqueue(
            driver = driver,
            driverId = "fake-driver",
            folder = dir("root", "Course"),
            onProgress = { dirs, files -> progress.add(dirs to files) }
        )

        assertEquals("Course", summary.rootName)
        assertEquals("fake-driver", summary.driverId)
        assertEquals(2, summary.enqueuedFiles)
        assertEquals(0, summary.failedFiles)
        assertEquals(300L, summary.totalBytes)
        assertEquals(300L, summary.enqueuedBytes)
        assertEquals(0, summary.skippedDirectories)
        assertEquals(2, summary.directoriesScanned)
        assertEquals(false, summary.truncatedByLimit)
        assertTrue(summary.message.contains("已入队 2 个文件"))
        assertTrue(summary.message.contains("300 B"))

        assertEquals(2, requests.size)
        val intro = requests.first { it.fileName == "intro.mp4" }
        assertEquals("https://cdn.example.com/files/f0", intro.url)
        assertEquals(listOf("https://mirror.example.com/files/f0"), intro.mirrorUrls)
        assertEquals(mapOf("Referer" to "https://pan.example.com/"), intro.headers)
        assertEquals(PanId.QUARK, intro.panId)
        assertEquals(DownloadSourceRef(PanId.QUARK, "f0", SourceScope.DRIVE), intro.sourceRef)
        assertEquals(12, intro.threads)
        assertEquals("hint-f0", intro.serverSpeedCapHint)
        assertEquals("Course", intro.relativeSubdir)

        val nested = requests.first { it.fileName == "01.mp4" }
        assertEquals("Course/Week1", nested.relativeSubdir)
        assertEquals(DownloadSourceRef(PanId.QUARK, "f1", SourceScope.DRIVE), nested.sourceRef)

        // driverId is propagated onto entries that arrived without one.
        assertEquals("fake-driver", driver.resolvedEntries.first { it.id == "f0" }.driverId)
        assertTrue(progress.isNotEmpty())
        assertEquals(2, progress.last().second)
    }

    @Test
    fun emptyFolderEnqueuesNothingAndReturnsEmptyHint() = runBlocking {
        val driver = FakeFolderDriver(pagesByDir = mapOf("root" to listOf(page("root", emptyList()))))
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val summary = capturingFlow(requests).planAndEnqueue(
            driver = driver,
            driverId = "fake-driver",
            folder = dir("root", "Empty")
        )

        assertTrue(requests.isEmpty())
        assertEquals(0, summary.enqueuedFiles)
        assertEquals(0L, summary.totalBytes)
        assertEquals(1, summary.directoriesScanned)
        assertEquals("该文件夹内没有可下载文件", summary.message)
        assertEquals(FolderDownloadFlow.EMPTY_FOLDER_MESSAGE, summary.message)
    }

    @Test
    fun truncatedFolderReportsLimitReasonInSummaryMessage() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        (0 until 4).map { index -> file("f$index", "file$index.bin", 10L) }
                    )
                )
            )
        )
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val summary = capturingFlow(requests).planAndEnqueue(
            driver = driver,
            driverId = "fake-driver",
            folder = dir("root", "Course"),
            options = FolderPlanOptions(maxFiles = 2)
        )

        assertEquals(2, summary.enqueuedFiles)
        assertEquals(2, requests.size)
        assertTrue(summary.truncatedByLimit)
        assertTrue(summary.truncationReason.orEmpty().contains("文件数量"))
        assertTrue(summary.message.contains("已入队 2 个文件"))
        assertTrue(summary.message.contains("截断"))
        assertTrue(request_dirs(requests).all { it == "Course" })
    }

    private fun request_dirs(requests: List<EnqueueDownloadRequest>): List<String?> =
        requests.map { it.relativeSubdir }

    @Test
    fun skippedDeepDirectoriesAreReportedInSummaryMessage() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        listOf(file("f0", "top.bin", 5L), dir("d1", "Deep"))
                    )
                )
            )
        )
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val summary = capturingFlow(requests).planAndEnqueue(
            driver = driver,
            driverId = "fake-driver",
            folder = dir("root", "Course"),
            options = FolderPlanOptions(maxDepth = 0)
        )

        assertEquals(1, summary.enqueuedFiles)
        assertEquals(1, summary.skippedDirectories)
        assertTrue(summary.truncatedByLimit)
        assertTrue(summary.message.contains("跳过 1 个目录"))
        assertTrue(summary.message.contains("截断"))
    }

    @Test
    fun resolveFailuresAreCountedWithoutAbortingRemainingFiles() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        listOf(file("f0", "bad.bin", 1L), file("f1", "good.bin", 2L))
                    )
                )
            ),
            failNames = setOf("bad.bin")
        )
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val summary = capturingFlow(requests).planAndEnqueue(
            driver = driver,
            driverId = "fake-driver",
            folder = dir("root", "Course")
        )

        assertEquals(1, summary.enqueuedFiles)
        assertEquals(1, summary.failedFiles)
        assertEquals(1, requests.size)
        assertEquals("good.bin", requests.single().fileName)
        assertTrue(summary.message.contains("另有 1 个文件解析失败"))
    }

    @Test
    fun allResolveFailuresReportNoFilesEnqueued() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf("root" to listOf(page("root", listOf(file("f0", "bad.bin", 1L))))),
            failNames = setOf("bad.bin")
        )
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val summary = capturingFlow(requests).planAndEnqueue(
            driver = driver,
            driverId = "fake-driver",
            folder = dir("root", "Course")
        )

        assertTrue(requests.isEmpty())
        assertEquals(0, summary.enqueuedFiles)
        assertEquals(1, summary.failedFiles)
        assertTrue(summary.message.contains("未能入队"))
    }

    @Test
    fun nonCloudPanDoesNotAttachSourceRefForLinkRefresh() = runBlocking {
        val driver = FakeFolderDriver(
            panId = PanId.WEBDAV,
            capabilities = DriveCapabilities(browse = true, directDownload = true, authKind = AuthKind.BASIC),
            pagesByDir = mapOf(
                "root" to listOf(
                    page("root", listOf(file("f0", "doc.pdf", 9L).copy(panId = PanId.WEBDAV)))
                )
            )
        )
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val summary = capturingFlow(requests).planAndEnqueue(
            driver = driver,
            driverId = "webdav:mount-1",
            folder = dir("root", "Course").copy(panId = PanId.WEBDAV)
        )

        assertEquals(1, summary.enqueuedFiles)
        val request = requests.single()
        assertNull(request.sourceRef)
        assertEquals(PanId.WEBDAV, request.panId)
        assertEquals("Course", request.relativeSubdir)
        assertEquals("webdav:mount-1", summary.driverId)
    }

    @Test
    fun unbrowsableDriverPropagatesUnsupportedErrorWithoutEnqueueing() = runBlocking {
        val driver = FakeFolderDriver(
            panId = PanId.DIRECT,
            capabilities = DriveCapabilities(browse = false, directDownload = true)
        )
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val error = runCatching {
            capturingFlow(requests).planAndEnqueue(
                driver = driver,
                driverId = "direct",
                folder = dir("root", "Course")
            )
        }.exceptionOrNull()

        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (error as DriverError).code)
        assertTrue(requests.isEmpty())
    }

    @Test
    fun cancellationImmediatelyAfterResolveDownloadStopsBeforeEnqueue() = runBlocking {
        val requests = mutableListOf<EnqueueDownloadRequest>()
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page("root", listOf(file("f0", "a.bin", 1L), file("f1", "b.bin", 2L)))
                )
            ),
            onResolve = { entry ->
                if (entry.name == "a.bin") {
                    // Simulate cancellation landing right as resolveDownload returns:
                    // the coroutine is cancelled before enqueue() would be reached.
                    currentCoroutineContext()[Job]?.cancel()
                }
            }
        )
        val job = launch {
            capturingFlow(requests).planAndEnqueue(
                driver = driver,
                driverId = "fake-driver",
                folder = dir("root", "Course")
            )
        }
        job.join()

        assertTrue(job.isCancelled)
        assertEquals(1, driver.resolvedEntries.size)
        assertEquals("a.bin", driver.resolvedEntries.single().name)
        assertTrue("cancelled flow must not enqueue any task", requests.isEmpty())
    }

    @Test
    fun staleFolderPlanGenerationCannotClobberNewerScanState() {
        val session = FolderPlanSession()
        val summaryA = FolderDownloadSummary(
            rootName = "A",
            driverId = "fake-driver",
            enqueuedFiles = 1,
            failedFiles = 0,
            totalBytes = 1L,
            enqueuedBytes = 1L,
            skippedDirectories = 0,
            directoriesScanned = 1,
            truncatedByLimit = false,
            truncationReason = null,
            message = "A done"
        )
        val summaryB = summaryA.copy(rootName = "B", message = "B done")

        val tokenA = session.start("folder-a", "A")
        session.updateProgress(tokenA, "folder-a", "A", 2, 5)
        assertEquals(
            FolderPlanUiState.Scanning("folder-a", "A", 2, 5),
            session.state.value
        )

        // User cancels job A: generation invalidated and state reset.
        assertTrue(session.cancelActive())
        assertEquals(FolderPlanUiState.Idle, session.state.value)

        // Job B starts immediately in the same click/cancel window.
        val tokenB = session.start("folder-b", "B")
        assertFalse(session.isCurrent(tokenA))
        assertTrue(session.isCurrent(tokenB))

        // Late progress/completion/failure/cancellation from cancelled job A is ignored.
        session.updateProgress(tokenA, "folder-a", "A", 9, 99)
        assertFalse(session.complete(tokenA, summaryA))
        assertFalse(session.fail(tokenA, "A", "stale failure"))
        assertFalse(session.onCancelled(tokenA))
        assertEquals(
            FolderPlanUiState.Scanning("folder-b", "B"),
            session.state.value
        )

        // Dismissing cannot reset an in-progress scan, and current job B still completes.
        session.dismissStatus()
        assertEquals(
            FolderPlanUiState.Scanning("folder-b", "B"),
            session.state.value
        )
        assertTrue(session.complete(tokenB, summaryB))
        assertEquals(FolderPlanUiState.Completed(summaryB), session.state.value)
        // A stale job A finishing afterwards still cannot overwrite job B's result.
        assertFalse(session.complete(tokenA, summaryA))
        assertEquals(FolderPlanUiState.Completed(summaryB), session.state.value)
    }
}
