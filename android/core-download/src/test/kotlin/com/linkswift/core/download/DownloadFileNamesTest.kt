package com.linkswift.core.download

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadFileNamesTest {
    @Test
    fun longNameKeepsShortExtensionWithin120Characters() {
        val fileName = "a".repeat(130) + ".mp4"
        val sanitized = DownloadFileNames.sanitize(fileName)
        assertEquals(120, sanitized.length)
        assertTrue(sanitized.endsWith(".mp4"))
        assertEquals("a".repeat(116) + ".mp4", sanitized)
    }

    @Test
    fun stripsUnsafeCharactersAndFallsBackForEmptyNames() {
        assertEquals("report_2026_.pdf", DownloadFileNames.sanitize("report/2026?.pdf"))
        assertEquals("download", DownloadFileNames.sanitize("  ..  "))
        assertEquals("download", DownloadFileNames.sanitize(null))
        assertFalse(DownloadFileNames.sanitize("a\\b\u0001c.bin").contains('\\'))
    }

    @Test
    fun sanitizeRelativeSubdirKeepsSafeNestedSegments() {
        assertEquals("Course/Week1", DownloadFileNames.sanitizeRelativeSubdir("Course/Week1"))
        assertEquals("Course/Week1", DownloadFileNames.sanitizeRelativeSubdir("  Course/Week1  "))
        assertEquals("Course/Week1", DownloadFileNames.sanitizeRelativeSubdir("Course\\Week1"))
        assertEquals("教程/第一周", DownloadFileNames.sanitizeRelativeSubdir("教程/第一周"))
    }

    @Test
    fun sanitizeRelativeSubdirDropsTraversalEmptyAndDotSegments() {
        assertEquals("etc/passwd", DownloadFileNames.sanitizeRelativeSubdir("../../etc/passwd"))
        assertEquals("a/b", DownloadFileNames.sanitizeRelativeSubdir("/a//./b/.."))
        assertEquals("Course", DownloadFileNames.sanitizeRelativeSubdir("../Course/"))
        org.junit.Assert.assertNull(DownloadFileNames.sanitizeRelativeSubdir(null))
        org.junit.Assert.assertNull(DownloadFileNames.sanitizeRelativeSubdir("   "))
        org.junit.Assert.assertNull(DownloadFileNames.sanitizeRelativeSubdir("/"))
        org.junit.Assert.assertNull(DownloadFileNames.sanitizeRelativeSubdir("../.."))
        org.junit.Assert.assertNull(DownloadFileNames.sanitizeRelativeSubdir("./."))
        val sanitized = DownloadFileNames.sanitizeRelativeSubdir("../../Course/Week1")!!
        assertFalse(sanitized.startsWith("/"))
        assertFalse(sanitized.contains(".."))
        assertFalse(sanitized.contains("\\"))
    }

    @Test
    fun sanitizeRelativeSubdirReplacesIllegalCharsAndCapsSegments() {
        assertEquals("Bad_name_/Week_1", DownloadFileNames.sanitizeRelativeSubdir("Bad:name?/Week*1"))
        assertEquals("trailing", DownloadFileNames.sanitizeRelativeSubdir("..trailing..."))

        val tooMany = (1..12).joinToString("/") { "dir$it" }
        val capped = DownloadFileNames.sanitizeRelativeSubdir(tooMany)!!
        assertEquals(DownloadFileNames.MAX_RELATIVE_SUBDIR_SEGMENTS, capped.split('/').size)
        assertEquals(9, DownloadFileNames.MAX_RELATIVE_SUBDIR_SEGMENTS)
        assertEquals("dir1/dir2/dir3/dir4/dir5/dir6/dir7/dir8/dir9", capped)

        val longSegment = "a".repeat(200)
        val cappedSegment = DownloadFileNames.sanitizeRelativeSubdir(longSegment)!!
        assertEquals(DownloadFileNames.MAX_RELATIVE_SUBDIR_SEGMENT_LENGTH, cappedSegment.length)
    }

    @Test
    fun exportRelativePathUsesDownloadLinkSwiftPrefixOnlyWhenSubdirPresent() {
        assertEquals(
            "Download/LinkSwift",
            DownloadExportManager.buildMediaStoreRelativePath(null)
        )
        assertEquals(
            "Download/LinkSwift",
            DownloadExportManager.buildMediaStoreRelativePath("  ")
        )
        assertEquals(
            "Download/LinkSwift/Course/Week1",
            DownloadExportManager.buildMediaStoreRelativePath("Course/Week1")
        )
        assertEquals(
            "Download/LinkSwift/etc",
            DownloadExportManager.buildMediaStoreRelativePath("../../etc")
        )
    }
}
