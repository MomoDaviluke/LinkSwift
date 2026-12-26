package com.linkswift.core.driver

import com.linkswift.core.download.DownloadRefreshContext
import com.linkswift.core.download.LinkRefreshProvider
import com.linkswift.core.download.RefreshedLink
import com.linkswift.core.model.DownloadSourceRef
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.FileIdValidator
import com.linkswift.core.model.PanId
import com.linkswift.core.model.SourceScope

class DriverLinkRefresher(private val registry: DriverRegistry) : LinkRefreshProvider {
    override suspend fun canRefresh(context: DownloadRefreshContext): Boolean {
        val panId = context.panId ?: return false
        val ref = context.sourceRef ?: return false
        if (!AUTO_REFRESHABLE_PANS.contains(panId)) return false
        if (ref.panId != panId || ref.scope != SourceScope.DRIVE) return false
        if (!FileIdValidator.isValid(panId, ref.fileId)) return false
        return registry.get(panId) != null
    }

    override suspend fun refresh(context: DownloadRefreshContext): RefreshedLink {
        if (!canRefresh(context)) {
            throw DriverError(DriverErrorCode.UNSUPPORTED, "当前任务缺少有效的网盘续链信息", retryable = false)
        }
        val panId = context.panId!!
        val driver = registry.get(panId)
            ?: throw DriverError(DriverErrorCode.UNSUPPORTED, "未找到对应的网盘原生驱动", retryable = false)
        val sourceRef: DownloadSourceRef = context.sourceRef!!
        val safeName = context.fileName.ifBlank { "download" }
        val entry = DriveEntry(
            id = sourceRef.fileId,
            name = safeName,
            path = "/$safeName",
            isDir = false,
            sizeBytes = context.totalBytes.coerceAtLeast(0L),
            updatedAtEpochMs = 0L,
            panId = panId,
            driverId = driver.id
        )
        val resolved = driver.resolveDownload(entry)
        return RefreshedLink(
            url = resolved.url,
            headers = resolved.headers,
            mirrorUrls = resolved.mirrorUrls,
            replaceHeaders = true
        )
    }

    companion object {
        val AUTO_REFRESHABLE_PANS: Set<PanId> = setOf(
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
    }
}
