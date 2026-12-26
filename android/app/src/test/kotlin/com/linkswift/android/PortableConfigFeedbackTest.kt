package com.linkswift.android

import com.linkswift.core.auth.PortableSettingsCodec
import com.linkswift.core.model.AppSettings
import java.io.ByteArrayInputStream
import org.junit.Assert.assertThrows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PortableConfigFeedbackTest {
    private val desktopJson = """
        {
          "schemaVersion": 1,
          "exportedAt": 1735000000000,
          "appVersion": "2.0.0",
          "config": {
            "downloadDir": "/home/alice/Downloads",
            "defaultThreads": 24,
            "maxConcurrentTasks": 4,
            "speedLimitBps": 1048576,
            "focusModeEnabled": true,
            "focusModeSpeedLimitBps": 262144,
            "theme": "dark",
            "adaptiveConcurrency": false,
            "clipboardWatch": false,
            "notifyOnComplete": false
          },
          "webdavMounts": [
            {
              "name": "家庭 NAS",
              "baseUrl": "https://dav.example.com/dav",
              "username": "alice",
              "rootPath": "/"
            }
          ],
          "ledger": []
        }
    """.trimIndent()

    @Test
    fun desktopImportReportNamesSourceListsChangedSettingsAndMountCounts() {
        val previous = AppSettings.default()
        val payload = PortableSettingsCodec.decode(desktopJson)
        val report = PortableConfigFeedback.describeImport(
            sourceFormat = payload.sourceFormat,
            previous = previous,
            imported = payload.settings,
            updatedMounts = 1,
            addedMounts = 2,
            skippedMounts = 0
        )

        assertEquals("桌面端 Desktop", report.sourceLabel)
        assertEquals(9, report.changedSettings.size)
        assertTrue(report.changedSettings.any { it.contains("默认线程 16→24") })
        assertTrue(report.changedSettings.any { it.contains("并发任务上限 3→4") })
        assertTrue(report.changedSettings.any { it.contains("全局限速") })
        assertTrue(report.changedSettings.any { it.contains("专注模式") })
        assertTrue(report.changedSettings.any { it.contains("专注限速") })
        assertTrue(report.changedSettings.any { it.contains("剪贴板检测") })
        assertTrue(report.changedSettings.any { it.contains("自适应并发") })
        assertTrue(report.changedSettings.any { it.contains("完成提醒") })
        assertTrue(report.changedSettings.any { it.contains("主题 跟随系统→深色") })

        assertTrue(report.message.contains("已从桌面端 Desktop导入无密配置"))
        assertTrue(report.message.contains("已更新 9 项设置"))
        assertTrue(report.message.contains("WebDAV 挂载：更新 1 个、新增 2 个、跳过 0 个"))
        assertTrue(report.message.contains("同源挂载的本机加密密码已自动保留"))
        assertFalse(report.message.contains("password"))
    }

    @Test
    fun androidImportWithUnchangedSettingsReportsNoSettingsChange() {
        val settings = AppSettings(
            defaultThreads = 20,
            maxConcurrentTasks = 2,
            speedLimitBps = 0L,
            focusModeEnabled = true,
            focusModeSpeedLimitBps = 256L * 1024L,
            wifiOnly = true,
            clipboardWatch = false,
            adaptiveConcurrency = false,
            notifyOnComplete = true,
            theme = "light"
        )
        val report = PortableConfigFeedback.describeImport(
            sourceFormat = PortableSettingsCodec.SOURCE_FORMAT_ANDROID,
            previous = settings,
            imported = settings,
            updatedMounts = 0,
            addedMounts = 0,
            skippedMounts = 3
        )

        assertEquals("Android 备份", report.sourceLabel)
        assertTrue(report.changedSettings.isEmpty())
        assertTrue(report.message.contains("已从Android 备份导入无密配置"))
        assertTrue(report.message.contains("设置项无变化"))
        assertTrue(report.message.contains("WebDAV 挂载：更新 0 个、新增 0 个、跳过 3 个"))
        assertTrue(report.message.contains("本机加密密码已自动保留"))
    }

    @Test
    fun legacyAndroidPayloadIsClassifiedAsAndroidBackup() {
        val legacy = """
            {
              "schemaVersion": 1,
              "exportedAtEpochMs": 1700000000000,
              "appVersion": "android-phase1",
              "settings": { "defaultThreads": 32 },
              "webdavMounts": []
            }
        """.trimIndent()
        val payload = PortableSettingsCodec.decode(legacy)
        assertEquals(
            PortableConfigFeedback.SOURCE_LABEL_ANDROID,
            PortableConfigFeedback.sourceLabel(payload.sourceFormat)
        )
        val report = PortableConfigFeedback.describeImport(
            sourceFormat = payload.sourceFormat,
            previous = AppSettings.default(),
            imported = payload.settings,
            updatedMounts = 0,
            addedMounts = 0,
            skippedMounts = 0
        )
        assertEquals("Android 备份", report.sourceLabel)
        assertTrue(report.changedSettings.any { it.contains("默认线程 16→32") })
    }

    @Test
    fun boundedConfigReaderAcceptsLimitAndRejectsOversizedInput() {
        val payload = """{"schemaVersion":1,"config":{"defaultThreads":16},"webdavMounts":[]}"""
        val text = PortableConfigInput.readBoundedText(ByteArrayInputStream(payload.toByteArray()))
        assertEquals(payload, text)

        val exactLimit = ByteArray(PortableConfigInput.MAX_CONFIG_BYTES) { 'a'.code.toByte() }
        val read = PortableConfigInput.readBoundedText(ByteArrayInputStream(exactLimit))
        assertEquals(PortableConfigInput.MAX_CONFIG_BYTES, read.length)

        val oversized = ByteArray(PortableConfigInput.MAX_CONFIG_BYTES + 1) { 'a'.code.toByte() }
        val error = assertThrows(IllegalArgumentException::class.java) {
            PortableConfigInput.readBoundedText(ByteArrayInputStream(oversized))
        }
        assertEquals("配置文件体积超出 4 MiB 上限", error.message)
    }

}
