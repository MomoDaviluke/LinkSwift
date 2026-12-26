package com.linkswift.android

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build

/** Resolves the installed app version without requiring BuildConfig in tests. */
object AppVersion {
    const val FALLBACK = "2.0.0"
    private val DEBUG_SUFFIX = Regex("(?i)-debug$")

    fun resolve(context: Context): String = try {
        val packageName = context.packageName
        val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.packageManager.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(packageName, 0)
        }
        info.versionName?.trim()?.takeIf { it.isNotEmpty() } ?: FALLBACK
    } catch (_: Exception) {
        FALLBACK
    }

    /** User-facing version label; strips the debug-only `-debug` versionName suffix. */
    fun display(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return FALLBACK
        val stripped = DEBUG_SUFFIX.replace(trimmed, "").trim()
        return stripped.ifEmpty { FALLBACK }
    }
}
