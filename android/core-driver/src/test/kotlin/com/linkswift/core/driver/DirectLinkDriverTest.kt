package com.linkswift.core.driver

import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectLinkDriverTest {
    private val driver = DirectLinkDriver()

    private fun fileEntry(id: String, name: String = "", isDir: Boolean = false) = DriveEntry(
        id = id,
        name = name,
        path = "/$name",
        isDir = isDir,
        driverId = "direct"
    )

    @Test
    fun resolvesHttpAndHttpsLinksAndExtractsFileName() = runBlocking {
        val fromPath = driver.resolveDownload(
            fileEntry("https://cdn.example.com/files/My%20Report.pdf?token=keep")
        )
        assertEquals("https://cdn.example.com/files/My%20Report.pdf?token=keep", fromPath.url)
        assertEquals("My Report.pdf", fromPath.fileName)
        assertEquals(8, fromPath.recommendedThreads)
        assertTrue(fromPath.headers.isEmpty())

        val fromQuery = driver.resolveDownload(
            fileEntry("http://cdn.example.com/download?id=1&filename=%E6%8A%A5%E5%91%8A.zip")
        )
        assertEquals("报告.zip", fromQuery.fileName)

        val explicitName = driver.resolveDownload(
            fileEntry("https://cdn.example.com/a.bin", name = "custom.bin")
        )
        assertEquals("custom.bin", explicitName.fileName)
        assertEquals("a.bin", DirectLinkDriver.extractFileName("https://cdn.example.com/a.bin"))
    }

    @Test
    fun rejectsUnsupportedSchemesAndDirectories() = runBlocking {
        val bad = runCatching { driver.resolveDownload(fileEntry("ftp://example.com/a")) }.exceptionOrNull()
        assertTrue(bad is DriverError)
        assertEquals(DriverErrorCode.INVALID_INPUT, (bad as DriverError).code)

        val dir = runCatching { driver.resolveDownload(fileEntry("https://example.com", isDir = true)) }.exceptionOrNull()
        assertTrue(dir is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (dir as DriverError).code)

        val browse = runCatching { driver.listDir(null, null) }.exceptionOrNull()
        assertTrue(browse is DriverError)
        assertEquals(DriverErrorCode.UNSUPPORTED, (browse as DriverError).code)
    }

    @Test
    fun authCheckIsAlwaysAuthenticatedAndBrowseCapabilityIsFalse() = runBlocking {
        assertTrue(driver.checkAuth().authenticated)
        assertFalse(driver.capabilities.browse)
        assertTrue(driver.capabilities.directDownload)
    }
}
