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
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FolderDownloadPlannerTest {
    private class FakeFolderDriver(
        override val panId: PanId = PanId.QUARK,
        override val capabilities: DriveCapabilities = DriveCapabilities(
            browse = true,
            directDownload = true,
            authKind = AuthKind.COOKIE
        ),
        private val pagesByDir: Map<String, List<DriveListPage>> = emptyMap()
    ) : PanDriver {
        override val displayName: String = "Fake Pan"
        val listCalls: MutableList<Pair<String?, String?>> = mutableListOf()
        var browseForbiddenCalled: Boolean = false

        override suspend fun checkAuth(): DriverAuthStatus = DriverAuthStatus(true, "ok")

        override suspend fun listDir(dirId: String?, cursor: String?): DriveListPage {
            listCalls.add(dirId to cursor)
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
            browseForbiddenCalled = true
            return DownloadLinkResult(url = "https://example.com/${entry.name}", fileName = entry.name)
        }
    }

    private fun dir(id: String, name: String, path: String = "/$name"): DriveEntry = DriveEntry(
        id = id,
        name = name,
        path = path,
        isDir = true,
        panId = PanId.QUARK,
        driverId = "fake-quark"
    )

    private fun file(
        id: String,
        name: String,
        sizeBytes: Long = 0L,
        path: String = "/$name"
    ): DriveEntry = DriveEntry(
        id = id,
        name = name,
        path = path,
        isDir = false,
        sizeBytes = sizeBytes,
        panId = PanId.QUARK,
        driverId = "fake-quark"
    )

    private fun page(
        dirId: String,
        entries: List<DriveEntry>,
        hasMore: Boolean = false,
        nextCursor: String? = null
    ): DriveListPage = DriveListPage(
        driverId = "fake-quark",
        path = "/",
        dirId = dirId,
        entries = entries,
        hasMore = hasMore,
        nextCursor = nextCursor
    )

    @Test
    fun expandsNestedFoldersWithRootPrefixedRelativeSubdirsAndTotals() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        listOf(
                            file("f0", "intro.mp4", 100L),
                            dir("d1", "Week1")
                        )
                    )
                ),
                "d1" to listOf(
                    page(
                        "d1",
                        listOf(
                            file("f1", "01.mp4", 200L),
                            dir("d2", "Slides")
                        )
                    )
                ),
                "d2" to listOf(page("d2", listOf(file("f2", "deck.pdf", 300L))))
            )
        )
        val root = dir("root", "Course", "/Course")
        val progress = mutableListOf<Pair<Int, Int>>()
        val plan = FolderDownloadPlanner.plan(
            driver = driver,
            rootFolder = root,
            onProgress = { dirs, files -> progress.add(dirs to files) }
        )

        assertEquals("Course", plan.rootName)
        assertEquals(3, plan.items.size)
        assertEquals(600L, plan.totalBytes)
        assertEquals(3, plan.directoriesScanned)
        assertEquals(0, plan.skippedDirectories)
        assertFalse(plan.truncatedByLimit)
        assertNull(plan.truncationReason)

        val intro = plan.items.first { it.entry.name == "intro.mp4" }
        assertEquals("Course", intro.relativeSubdir)
        assertEquals("Course/intro.mp4", intro.relativePath)

        val week1File = plan.items.first { it.entry.name == "01.mp4" }
        assertEquals("Course/Week1", week1File.relativeSubdir)
        assertEquals("Course/Week1/01.mp4", week1File.relativePath)
        assertEquals(200L, week1File.sizeBytes)

        val slide = plan.items.first { it.entry.name == "deck.pdf" }
        assertEquals("Course/Week1/Slides", slide.relativeSubdir)
        assertEquals("Course/Week1/Slides/deck.pdf", slide.relativePath)

        assertTrue(progress.isNotEmpty())
        val last = progress.last()
        assertTrue(last.first >= 1)
        assertEquals(3, last.second)
        // listDir received the folder ids (root inclusive) exactly once each.
        assertEquals(
            setOf<Pair<String?, String?>>(
                "root" to null,
                "d1" to null,
                "d2" to null
            ),
            driver.listCalls.toSet()
        )
    }

    @Test
    fun mergesAllPagesViaCursorAndFollowsNestedPagination() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        listOf(file("f0", "a.bin", 10L), dir("sub", "Sub")),
                        hasMore = true,
                        nextCursor = "1"
                    ),
                    page("root", listOf(file("f1", "b.bin", 20L)), hasMore = false)
                ),
                "sub" to listOf(
                    page(
                        "sub",
                        listOf(file("f2", "c.bin", 30L)),
                        hasMore = true,
                        nextCursor = "1"
                    ),
                    page("sub", listOf(file("f3", "d.bin", 40L)), hasMore = false)
                )
            )
        )
        val plan = FolderDownloadPlanner.plan(driver, dir("root", "Course"))

        assertEquals(listOf("a.bin", "b.bin", "c.bin", "d.bin"), plan.items.map { it.entry.name })
        assertEquals(100L, plan.totalBytes)
        assertFalse(plan.truncatedByLimit)
        assertEquals("Course/Sub", plan.items.first { it.entry.name == "c.bin" }.relativeSubdir)
        // Pagination cursor is forwarded verbatim for each directory.
        assertTrue(driver.listCalls.contains("root" to null))
        assertTrue(driver.listCalls.contains("root" to "1"))
        assertTrue(driver.listCalls.contains("sub" to null))
        assertTrue(driver.listCalls.contains("sub" to "1"))
    }

    @Test
    fun handlesEmptyFolderWithoutTruncation() = runBlocking {
        val driver = FakeFolderDriver(pagesByDir = mapOf("root" to listOf(page("root", emptyList()))))
        val progress = mutableListOf<Pair<Int, Int>>()
        val plan = FolderDownloadPlanner.plan(
            driver = driver,
            rootFolder = dir("root", "Empty"),
            onProgress = { dirs, files -> progress.add(dirs to files) }
        )

        assertTrue(plan.items.isEmpty())
        assertEquals(0L, plan.totalBytes)
        assertEquals(1, plan.directoriesScanned)
        assertEquals(0, plan.skippedDirectories)
        assertFalse(plan.truncatedByLimit)
        assertNull(plan.truncationReason)
        assertTrue(progress.isNotEmpty())
    }

    @Test
    fun cyclicDirectoryReferencesTerminateAfterVisitingEachDirectoryOnce() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        listOf(dir("a", "A"), file("f0", "root.bin", 5L))
                    )
                ),
                "a" to listOf(
                    page(
                        "a",
                        listOf(
                            dir("root", "BackToRoot"),
                            dir("a", "SelfLoop"),
                            file("f1", "a.bin", 7L)
                        )
                    )
                )
            )
        )
        val plan = FolderDownloadPlanner.plan(driver, dir("root", "Course"))

        assertEquals(2, driver.listCalls.size)
        assertEquals(listOf("root.bin", "a.bin"), plan.items.map { it.entry.name })
        assertEquals(12L, plan.totalBytes)
        assertEquals(2, plan.skippedDirectories)
        assertEquals(listOf("Course/A/BackToRoot", "Course/A/SelfLoop"), plan.skippedDirectoryPaths)
        assertFalse(plan.truncatedByLimit)
    }

    @Test
    fun marksTruncatedWhenDepthLimitSkipsDeepBranches() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(page("root", listOf(dir("l1", "L1"), file("f0", "top.bin", 1L)))),
                "l1" to listOf(page("l1", listOf(dir("l2", "L2"), file("f1", "one.bin", 2L)))),
                "l2" to listOf(page("l2", listOf(file("f2", "two.bin", 4L))))
            )
        )
        val plan = FolderDownloadPlanner.plan(
            driver = driver,
            rootFolder = dir("root", "Course"),
            options = FolderPlanOptions(maxDepth = 1)
        )

        assertEquals(listOf("top.bin", "one.bin"), plan.items.map { it.entry.name })
        assertFalse(driver.listCalls.any { it.first == "l2" })
        assertEquals(1, plan.skippedDirectories)
        assertEquals(listOf("Course/L1/L2"), plan.skippedDirectoryPaths)
        assertTrue(plan.truncatedByLimit)
        assertNotNull(plan.truncationReason)
        assertTrue(plan.truncationReason!!.contains("层级") || plan.truncationReason!!.contains("深度"))
    }

    @Test
    fun marksTruncatedWhenFileLimitReached() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        (0 until 5).map { index -> file("f$index", "file$index.bin", 10L) }
                    )
                )
            )
        )
        val plan = FolderDownloadPlanner.plan(
            driver = driver,
            rootFolder = dir("root", "Course"),
            options = FolderPlanOptions(maxFiles = 3)
        )

        assertEquals(3, plan.items.size)
        assertEquals(30L, plan.totalBytes)
        assertTrue(plan.truncatedByLimit)
        assertNotNull(plan.truncationReason)
        assertTrue(plan.truncationReason!!.contains("文件数量"))
    }

    @Test
    fun marksTruncatedWhenSingleDirectoryExceedsPageLimit() = runBlocking {
        val pages = (0 until 5).map { index ->
            page(
                "root",
                listOf(file("f$index", "p$index.bin", 1L)),
                hasMore = true,
                nextCursor = (index + 1).toString()
            )
        }
        val driver = FakeFolderDriver(pagesByDir = mapOf("root" to pages))
        val plan = FolderDownloadPlanner.plan(
            driver = driver,
            rootFolder = dir("root", "Course"),
            options = FolderPlanOptions(maxPagesPerDir = 2)
        )

        assertEquals(2, driver.listCalls.size)
        assertEquals(listOf("p0.bin", "p1.bin"), plan.items.map { it.entry.name })
        assertTrue(plan.truncatedByLimit)
        assertNotNull(plan.truncationReason)
        assertTrue(plan.truncationReason!!.contains("分页"))
    }

    @Test
    fun nonBrowsableDriverIsRejectedWithUnsupportedBeforeListing() = runBlocking {
        val driver = FakeFolderDriver(
            panId = PanId.DIRECT,
            capabilities = DriveCapabilities(browse = false, directDownload = true)
        )
        val error = runCatching {
            FolderDownloadPlanner.plan(driver, dir("root", "Course"))
        }.exceptionOrNull()

        assertTrue(error is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (error as DriverError).code)
        assertFalse(error.retryable)
        assertTrue(driver.listCalls.isEmpty())
        assertFalse(driver.browseForbiddenCalled)
    }

    @Test
    fun sanitizesTraversalSegmentsInFolderAndFileNames() = runBlocking {
        val driver = FakeFolderDriver(
            pagesByDir = mapOf(
                "root" to listOf(
                    page(
                        "root",
                        listOf(
                            dir("evil", "../evil"),
                            dir("dotdot", ".."),
                            file("f0", "../../secret.mp4", 9L),
                            file("f1", "safe.txt", 3L)
                        )
                    )
                ),
                "evil" to listOf(page("evil", listOf(file("f2", "inside.bin", 2L))))
            )
        )
        val plan = FolderDownloadPlanner.plan(driver, dir("root", "Course"))

        val names = plan.items.map { it.relativePath }
        for (path in names) {
            assertFalse("path must not be absolute: $path", path.startsWith("/"))
            assertFalse("path must not contain backslash: $path", path.contains('\\'))
            val segments = path.split('/')
            assertTrue(segments.isNotEmpty())
            for (segment in segments) {
                assertFalse("segment must not be traversal: $path", segment == "." || segment == "..")
                assertFalse("segment must not contain traversal run: $path", segment.contains(".."))
            }
        }
        assertTrue(names.none { it.contains("../") })
        assertTrue(names.all { it.startsWith("Course/") })
        val secret = plan.items.first { it.entry.name == "../../secret.mp4" }
        assertEquals("Course", secret.relativeSubdir)
        assertTrue(secret.relativePath.startsWith("Course/"))
        assertFalse(secret.relativePath.contains(".."))
        assertFalse(secret.relativePath.contains("/../"))
        val inside = plan.items.first { it.entry.name == "inside.bin" }
        assertEquals("Course/_evil", inside.relativeSubdir)
        assertEquals("Course/_evil/inside.bin", inside.relativePath)
        // ".." directory is dropped and recorded as skipped.
        assertEquals(1, plan.skippedDirectories)
        assertEquals(1, plan.skippedDirectoryPaths.size)
        assertTrue(plan.skippedDirectoryPaths.single().startsWith("Course/"))
        assertTrue(plan.items.any { it.entry.name == "safe.txt" })
    }
}
