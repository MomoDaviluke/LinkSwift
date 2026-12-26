package com.linkswift.core.driver

import com.linkswift.core.download.DownloadRefreshContext
import com.linkswift.core.model.AuthKind
import com.linkswift.core.model.DownloadLinkResult
import com.linkswift.core.model.DownloadSourceRef
import com.linkswift.core.model.DriveCapabilities
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriveListPage
import com.linkswift.core.model.DriverAuthStatus
import com.linkswift.core.model.PanDriver
import com.linkswift.core.model.PanId
import com.linkswift.core.model.SourceScope
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DriverRegistryTest {
    private class FakeQuarkDriver : PanDriver {
        override val panId = PanId.QUARK
        override val displayName = "夸克网盘"
        override val capabilities = DriveCapabilities(browse = true, directDownload = true, authKind = AuthKind.COOKIE)
        var refreshCalls = 0
        override suspend fun checkAuth() = DriverAuthStatus(true, "ok")
        override suspend fun listDir(dirId: String?, cursor: String?) = DriveListPage("quark", "/")
        override suspend fun resolveDownload(entry: DriveEntry): DownloadLinkResult {
            refreshCalls++
            return DownloadLinkResult(
                url = "https://cdn.quark.cn/new?sp=1024",
                fileName = entry.name,
                headers = mapOf("Cookie" to "freshCookieSecret", "Referer" to "https://pan.quark.cn/")
            )
        }
    }

    @Test
    fun registryKeysPrimaryAndMountDriversById() {
        val registry = DriverRegistry()
        val direct = DirectLinkDriver()
        val fake = FakeQuarkDriver()
        registry.registerAll(direct, fake)
        assertEquals("direct", registry.get(PanId.DIRECT)?.id)
        assertNotNull(registry.getById("quark"))
        assertEquals(listOf(fake), registry.getAll(PanId.QUARK))
        assertTrue(registry.unregister("quark"))
        assertEquals(null, registry.getById("quark"))
    }

    @Test
    fun linkRefresherOnlyRefreshesDriveScopedSupportedPanAndReplacesHeaders() = runBlocking {
        val registry = DriverRegistry()
        val fake = FakeQuarkDriver()
        registry.register(fake)
        val refresher = DriverLinkRefresher(registry)
        val base = DownloadRefreshContext(
            taskId = "task-1",
            url = "https://expired.quark.cn/old",
            panId = PanId.QUARK,
            sourceRef = DownloadSourceRef(PanId.QUARK, "file123", SourceScope.DRIVE),
            fileName = "a.pdf",
            totalBytes = 100L
        )
        assertTrue(refresher.canRefresh(base))
        val refreshed = refresher.refresh(base)
        assertEquals("https://cdn.quark.cn/new?sp=1024", refreshed.url)
        assertEquals("freshCookieSecret", refreshed.headers["Cookie"])
        assertTrue(refreshed.replaceHeaders)
        assertEquals(1, fake.refreshCalls)

        assertFalse(refresher.canRefresh(base.copy(sourceRef = base.sourceRef!!.copy(scope = SourceScope.SHARE))))
        assertFalse(refresher.canRefresh(base.copy(panId = PanId.BAIDU)))
        assertFalse(refresher.canRefresh(base.copy(sourceRef = null)))
        assertFalse(refresher.canRefresh(base.copy(sourceRef = base.sourceRef!!.copy(fileId = "../bad"))))
    }

    @Test
    fun linkRefresherAutoCoversAllNineDirectoryCloudPansOnly() {
        val expected = setOf(
            PanId.BAIDU,
            PanId.QUARK,
            PanId.UC,
            PanId.ALIYUN,
            PanId.PAN123,
            PanId.TCLOUD,
            PanId.MCLOUD,
            PanId.XUNLEI,
            PanId.GUANGYA
        )
        assertEquals(expected, DriverLinkRefresher.AUTO_REFRESHABLE_PANS)
        assertFalse(PanId.LANZOU in DriverLinkRefresher.AUTO_REFRESHABLE_PANS)
        assertFalse(PanId.WEBDAV in DriverLinkRefresher.AUTO_REFRESHABLE_PANS)
        assertFalse(PanId.DIRECT in DriverLinkRefresher.AUTO_REFRESHABLE_PANS)
        assertTrue(com.linkswift.core.model.FileIdValidator.isValid(PanId.TCLOUD, "-123456"))
        assertTrue(com.linkswift.core.model.FileIdValidator.isValid(PanId.MCLOUD, "folder_123-abc"))
    }
}
