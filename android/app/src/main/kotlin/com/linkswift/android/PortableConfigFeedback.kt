package com.linkswift.android

import com.linkswift.android.ui.formatBytes
import com.linkswift.core.auth.PortableSettingsCodec
import com.linkswift.core.model.AppSettings
import java.io.ByteArrayOutputStream
import java.io.InputStream

/** Bounded UTF-8 reader so an oversized imported config never OOMs the app. */
object PortableConfigInput {
    const val MAX_CONFIG_BYTES = PortableSettingsCodec.MAX_BYTES
    private const val BUFFER_SIZE = 8 * 1024

    fun readBoundedText(
        input: InputStream,
        maxBytes: Int = MAX_CONFIG_BYTES
    ): String {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(BUFFER_SIZE)
        var total = 0
        input.use { stream ->
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                total += read
                if (total > maxBytes) {
                    throw IllegalArgumentException("配置文件体积超出 4 MiB 上限")
                }
                out.write(buffer, 0, read)
            }
        }
        return out.toByteArray().toString(Charsets.UTF_8)
    }
}

data class PortableImportReport(
    val sourceLabel: String,
    val changedSettings: List<String>,
    val updatedMounts: Int,
    val addedMounts: Int,
    val skippedMounts: Int,
    val message: String
)

/**
 * Builds the user-facing import feedback for portable configs: names the detected
 * source (desktop backup vs Android backup), lists changed settings and WebDAV
 * mount merge counts, and states that local encrypted passwords were preserved.
 */
object PortableConfigFeedback {
    const val SOURCE_LABEL_DESKTOP = "桌面端 Desktop"
    const val SOURCE_LABEL_ANDROID = "Android 备份"

    fun sourceLabel(sourceFormat: String?): String = when (sourceFormat) {
        PortableSettingsCodec.SOURCE_FORMAT_DESKTOP -> SOURCE_LABEL_DESKTOP
        else -> SOURCE_LABEL_ANDROID
    }

    fun changedSettingLabels(previous: AppSettings, imported: AppSettings): List<String> = buildList {
        if (previous.defaultThreads != imported.defaultThreads) {
            add("默认线程 ${previous.defaultThreads}→${imported.defaultThreads}")
        }
        if (previous.maxConcurrentTasks != imported.maxConcurrentTasks) {
            add("并发任务上限 ${previous.maxConcurrentTasks}→${imported.maxConcurrentTasks}")
        }
        if (previous.speedLimitBps != imported.speedLimitBps) {
            add("全局限速 ${rateLabel(previous.speedLimitBps)}→${rateLabel(imported.speedLimitBps)}")
        }
        if (previous.focusModeEnabled != imported.focusModeEnabled) {
            add("专注模式 ${onOff(previous.focusModeEnabled)}→${onOff(imported.focusModeEnabled)}")
        }
        if (previous.focusModeSpeedLimitBps != imported.focusModeSpeedLimitBps) {
            add(
                "专注限速 ${rateLabel(previous.focusModeSpeedLimitBps)}→" +
                    rateLabel(imported.focusModeSpeedLimitBps)
            )
        }
        if (previous.wifiOnly != imported.wifiOnly) {
            add("仅 Wi-Fi 下载 ${onOff(previous.wifiOnly)}→${onOff(imported.wifiOnly)}")
        }
        if (previous.clipboardWatch != imported.clipboardWatch) {
            add("剪贴板检测 ${onOff(previous.clipboardWatch)}→${onOff(imported.clipboardWatch)}")
        }
        if (previous.adaptiveConcurrency != imported.adaptiveConcurrency) {
            add("自适应并发 ${onOff(previous.adaptiveConcurrency)}→${onOff(imported.adaptiveConcurrency)}")
        }
        if (previous.notifyOnComplete != imported.notifyOnComplete) {
            add("完成提醒 ${onOff(previous.notifyOnComplete)}→${onOff(imported.notifyOnComplete)}")
        }
        if (previous.theme != imported.theme) {
            add("主题 ${themeLabel(previous.theme)}→${themeLabel(imported.theme)}")
        }
    }

    fun describeImport(
        sourceFormat: String?,
        previous: AppSettings,
        imported: AppSettings,
        updatedMounts: Int,
        addedMounts: Int,
        skippedMounts: Int
    ): PortableImportReport {
        val source = sourceLabel(sourceFormat)
        val changed = changedSettingLabels(previous, imported)
        val settingsPart = if (changed.isEmpty()) {
            "设置项无变化"
        } else {
            "已更新 ${changed.size} 项设置（${changed.joinToString("、")}）"
        }
        val mountPart = "WebDAV 挂载：更新 $updatedMounts 个、新增 $addedMounts 个、跳过 $skippedMounts 个"
        val message = "已从${source}导入无密配置：$settingsPart；$mountPart；同源挂载的本机加密密码已自动保留"
        return PortableImportReport(
            sourceLabel = source,
            changedSettings = changed,
            updatedMounts = updatedMounts,
            addedMounts = addedMounts,
            skippedMounts = skippedMounts,
            message = message
        )
    }

    private fun onOff(value: Boolean): String = if (value) "开启" else "关闭"

    private fun rateLabel(bytesPerSec: Long): String =
        if (bytesPerSec <= 0L) "不限速" else "${formatBytes(bytesPerSec)}/s"

    private fun themeLabel(raw: String): String = when (raw) {
        "dark" -> "深色"
        "light" -> "浅色"
        "system" -> "跟随系统"
        else -> raw
    }
}
