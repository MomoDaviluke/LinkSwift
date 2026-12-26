package com.linkswift.core.auth

import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

internal object AtomicFiles {
    fun readText(file: File): String? {
        if (!file.exists() || !file.isFile) return null
        return try {
            file.readText(Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    fun writeText(file: File, text: String) {
        val parent = file.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val temp = File(parent, "${file.name}.tmp.${System.nanoTime()}")
        try {
            temp.writeText(text, Charsets.UTF_8)
            try {
                Files.move(
                    temp.toPath(),
                    file.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
                )
            } catch (_: Exception) {
                Files.move(temp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } finally {
            if (temp.exists()) temp.delete()
        }
    }
}
