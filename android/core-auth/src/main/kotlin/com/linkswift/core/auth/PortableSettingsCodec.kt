package com.linkswift.core.auth

import com.linkswift.core.model.AppSettings
import com.linkswift.core.model.SensitiveData
import com.linkswift.core.model.WebDavMountConfig
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Serializable
data class PortableWebDavMount(
    val name: String,
    val baseUrl: String,
    val username: String = "",
    val rootPath: String = "/",
    val accentColor: String? = null
)

@Serializable
data class PortableConfigPayload(
    val schemaVersion: Int = 1,
    val exportedAtEpochMs: Long = 0L,
    val appVersion: String = "android-phase1",
    val settings: AppSettings = AppSettings(),
    val webdavMounts: List<PortableWebDavMount> = emptyList(),
    /** `android` for old/new Android exports, `desktop` for a pure desktop backup. */
    val droppedCount: Int = 0,
    val sourceFormat: String = PortableSettingsCodec.SOURCE_FORMAT_ANDROID
)

data class WebDavImportPlan(
    val updates: List<WebDavMountInput> = emptyList(),
    val additions: List<WebDavMountInput> = emptyList(),
    val skipped: Int = 0
)

/**
 * Secret-free portable config exporter/importer. Cookies, tokens, WebDAV
 * passwords and credentials embedded in URLs never enter the payload.
 *
 * Export writes the desktop-compatible portable backup shape
 * (`schemaVersion`, `exportedAt`, `appVersion`, `config`, `webdavMounts`,
 * `ledger`) verified against `desktop/src/main/store/portable-backup.ts`, plus
 * an Android-only `androidSettings` extension segment. Import auto-detects
 * desktop backups, legacy Android payloads (`settings`) and new Android
 * payloads (`androidSettings` + `config`).
 */
object PortableSettingsCodec {
    const val SCHEMA_VERSION = 1
    const val MAX_BYTES = 4 * 1024 * 1024
    const val SOURCE_FORMAT_ANDROID = "android"
    const val SOURCE_FORMAT_DESKTOP = "desktop"
    private const val DEFAULT_APP_VERSION = "android-phase1"
    private const val MAX_MOUNT_NAME_LENGTH = 48
    private const val MAX_MOUNT_USERNAME_LENGTH = 128
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; prettyPrint = true }

    fun encode(
        settings: AppSettings,
        mounts: List<WebDavMountConfig>,
        appVersion: String = DEFAULT_APP_VERSION,
        now: Long = System.currentTimeMillis()
    ): String {
        val normalizedSettings = settings.normalized()
        val safeMounts = mounts.take(MAX_WEBDAV_MOUNTS * 2).mapNotNull { mount ->
            val baseUrl = scrubMountBaseUrl(mount.baseUrl) ?: return@mapNotNull null
            PortableWebDavMount(
                name = mount.name,
                baseUrl = baseUrl,
                username = mount.username,
                rootPath = mount.rootPath,
                accentColor = mount.accentColor?.takeIf { WebDavPath.isValidAccentColor(it) }
            )
        }
        val root = buildJsonObject {
            put("schemaVersion", SCHEMA_VERSION)
            put("exportedAt", now)
            put("appVersion", appVersion)
            put("config", desktopConfigJson(normalizedSettings))
            put(
                "webdavMounts",
                buildJsonArray {
                    for (mount in safeMounts) add(mountJson(mount))
                }
            )
            put("ledger", JsonArray(emptyList()))
            put("androidSettings", androidSettingsJson(normalizedSettings))
        }
        return json.encodeToString(JsonElement.serializer(), root)
    }

    fun decode(rawText: String, baseSettings: AppSettings = AppSettings()): PortableConfigPayload {
        if (rawText.toByteArray(Charsets.UTF_8).size > MAX_BYTES) {
            throw IllegalArgumentException("配置文件体积超出 4 MiB 上限")
        }
        val element = try {
            json.parseToJsonElement(rawText)
        } catch (_: Exception) {
            throw IllegalArgumentException("配置文件不是有效的 LinkSwift 无密配置 JSON")
        }
        val root = element as? JsonObject
            ?: throw IllegalArgumentException("配置文件不是有效的 LinkSwift 无密配置 JSON")
        val schemaVersion = root.intOrNull("schemaVersion")
        if (schemaVersion != SCHEMA_VERSION) {
            throw IllegalArgumentException("不支持的配置文件版本：${schemaVersion ?: "未知"}")
        }

        // Field precedence: local baseSettings < desktop `config` < legacy Android
        // `settings` < Android `androidSettings` extension. Fields absent from the
        // imported JSON (notably Android-only `wifiOnly` in a pure desktop backup)
        // keep the caller's local values instead of being reset to defaults.
        var merged = baseSettings
        val desktopConfig = root["config"] as? JsonObject
        if (desktopConfig != null) {
            merged = applySettingsFields(desktopConfig, merged)
        }
        val legacySettings = root["settings"] as? JsonObject
        if (legacySettings != null) {
            merged = applySettingsFields(legacySettings, merged)
        }
        val androidSettings = root["androidSettings"] as? JsonObject
        if (androidSettings != null) {
            merged = applySettingsFields(androidSettings, merged)
        }

        val sourceFormat = when {
            androidSettings != null -> SOURCE_FORMAT_ANDROID
            desktopConfig != null -> SOURCE_FORMAT_DESKTOP
            else -> SOURCE_FORMAT_ANDROID
        }
        val exportedAt = root.longOrNull("exportedAt")
            ?: root.longOrNull("exportedAtEpochMs")
            ?: 0L
        val appVersion = root.stringOrNull("appVersion") ?: DEFAULT_APP_VERSION

        val parsedMounts = parseWebDavMounts(root)
        return PortableConfigPayload(
            schemaVersion = SCHEMA_VERSION,
            exportedAtEpochMs = exportedAt,
            appVersion = appVersion,
            settings = merged.normalized(),
            webdavMounts = parsedMounts,
            droppedCount = ((root["webdavMounts"] as? JsonArray)?.size ?: 0) - parsedMounts.size,
            sourceFormat = sourceFormat
        )
    }

    fun planWebDavImport(
        existingMounts: List<WebDavMountConfig>,
        imported: List<PortableWebDavMount>
    ): WebDavImportPlan {
        val existingByKey = mutableMapOf<String, WebDavMountConfig>()
        for (mount in existingMounts) {
            val key = mountKey(mount.baseUrl, mount.rootPath) ?: continue
            existingByKey[key] = mount
        }
        val updates = mutableListOf<WebDavMountInput>()
        val additions = mutableListOf<WebDavMountInput>()
        val plannedKeys = mutableSetOf<String>()
        var skipped = 0
        for (raw in imported) {
            val baseUrl = scrubMountBaseUrl(raw.baseUrl) ?: run { skipped++; continue }
            val rootPath = try {
                WebDavPath.normalizeWebDavRootPath(raw.rootPath)
            } catch (_: Exception) {
                skipped++
                continue
            }
            val key = "$baseUrl::$rootPath"
            if (existingByKey[key]?.let { it.username != raw.username.trim() } == true || !plannedKeys.add(key)) {
                skipped++
                continue
            }
            val existing = existingByKey[key]
            if (existing != null) {
                updates.add(
                    WebDavMountInput(
                        id = existing.id,
                        name = raw.name,
                        baseUrl = baseUrl,
                        username = raw.username,
                        rootPath = rootPath,
                        accentColor = raw.accentColor,
                        keepExistingPassword = true
                    )
                )
            } else if (existingMounts.size + additions.size < MAX_WEBDAV_MOUNTS) {
                additions.add(
                    WebDavMountInput(
                        name = raw.name,
                        baseUrl = baseUrl,
                        username = raw.username,
                        password = "",
                        rootPath = rootPath,
                        accentColor = raw.accentColor
                    )
                )
            } else {
                skipped++
            }
        }
        return WebDavImportPlan(updates, additions, skipped)
    }

    private fun desktopConfigJson(settings: AppSettings) = buildJsonObject {
        put("defaultThreads", settings.defaultThreads)
        put("maxConcurrentTasks", settings.maxConcurrentTasks)
        put("speedLimitBps", settings.speedLimitBps)
        put("focusModeEnabled", settings.focusModeEnabled)
        put("focusModeSpeedLimitBps", settings.focusModeSpeedLimitBps)
        put("theme", settings.theme)
        put("adaptiveConcurrency", settings.adaptiveConcurrency)
        put("clipboardWatch", settings.clipboardWatch)
        put("notifyOnComplete", settings.notifyOnComplete)
    }

    private fun androidSettingsJson(settings: AppSettings) = buildJsonObject {
        put("defaultThreads", settings.defaultThreads)
        put("maxConcurrentTasks", settings.maxConcurrentTasks)
        put("speedLimitBps", settings.speedLimitBps)
        put("focusModeEnabled", settings.focusModeEnabled)
        put("focusModeSpeedLimitBps", settings.focusModeSpeedLimitBps)
        put("wifiOnly", settings.wifiOnly)
        put("clipboardWatch", settings.clipboardWatch)
        put("adaptiveConcurrency", settings.adaptiveConcurrency)
        put("notifyOnComplete", settings.notifyOnComplete)
        put("theme", settings.theme)
    }

    private fun mountJson(mount: PortableWebDavMount) = buildJsonObject {
        put("name", mount.name)
        put("baseUrl", mount.baseUrl)
        put("username", mount.username)
        put("rootPath", mount.rootPath)
        val accentColor = mount.accentColor
        if (accentColor != null) put("accentColor", accentColor)
    }

    private fun applySettingsFields(source: JsonObject, base: AppSettings): AppSettings =
        base.copy(
            defaultThreads = source.intOrNull("defaultThreads") ?: base.defaultThreads,
            maxConcurrentTasks = source.intOrNull("maxConcurrentTasks") ?: base.maxConcurrentTasks,
            speedLimitBps = source.longOrNull("speedLimitBps") ?: base.speedLimitBps,
            focusModeEnabled = source.booleanOrNull("focusModeEnabled") ?: base.focusModeEnabled,
            focusModeSpeedLimitBps = source.longOrNull("focusModeSpeedLimitBps")
                ?: base.focusModeSpeedLimitBps,
            wifiOnly = source.booleanOrNull("wifiOnly") ?: base.wifiOnly,
            clipboardWatch = source.booleanOrNull("clipboardWatch") ?: base.clipboardWatch,
            adaptiveConcurrency = source.booleanOrNull("adaptiveConcurrency")
                ?: base.adaptiveConcurrency,
            notifyOnComplete = source.booleanOrNull("notifyOnComplete") ?: base.notifyOnComplete,
            theme = source.stringOrNull("theme") ?: base.theme
        )

    private fun parseWebDavMounts(root: JsonObject): List<PortableWebDavMount> {
        val rawArray = root["webdavMounts"] as? JsonArray ?: return emptyList()
        val result = mutableListOf<PortableWebDavMount>()
        for (element in rawArray) {
            if (result.size >= MAX_WEBDAV_MOUNTS * 2) break
            val obj = element as? JsonObject ?: continue
            val name = obj.stringOrNull("name")?.trim().orEmpty()
            if (name.isEmpty() || name.length > MAX_MOUNT_NAME_LENGTH) continue
            if (name.any { it.code < 0x20 || it.code == 0x7f }) continue
            val rawBaseUrl = obj.stringOrNull("baseUrl") ?: continue
            val baseUrl = scrubMountBaseUrl(rawBaseUrl) ?: continue
            val rawUsername = obj.stringOrNull("username") ?: ""
            if (rawUsername.any { it.code < 0x20 || it.code == 0x7f }) continue
            val username = rawUsername.trim()
            if (username.length > MAX_MOUNT_USERNAME_LENGTH) continue
            val rawRootPath = obj.stringOrNull("rootPath") ?: "/"
            val rootPath = try {
                WebDavPath.normalizeWebDavRootPath(rawRootPath)
            } catch (_: Exception) {
                continue
            }
            val accentColor = obj.stringOrNull("accentColor")?.trim()
                ?.takeIf { WebDavPath.isValidAccentColor(it) }
            result.add(
                PortableWebDavMount(
                    name = name,
                    baseUrl = baseUrl,
                    username = username,
                    rootPath = rootPath,
                    accentColor = accentColor
                )
            )
        }
        return result
    }

    private fun JsonObject.stringOrNull(key: String): String? {
        val primitive = this[key] as? JsonPrimitive ?: return null
        if (primitive is JsonNull) return null
        return if (primitive.isString) primitive.content else null
    }

    private fun JsonObject.longOrNull(key: String): Long? {
        val primitive = this[key] as? JsonPrimitive ?: return null
        if (primitive is JsonNull) return null
        return primitive.content.toLongOrNull()
    }

    private fun JsonObject.intOrNull(key: String): Int? {
        val value = longOrNull(key) ?: return null
        if (value < Int.MIN_VALUE || value > Int.MAX_VALUE) return null
        return value.toInt()
    }

    private fun JsonObject.booleanOrNull(key: String): Boolean? {
        val primitive = this[key] as? JsonPrimitive ?: return null
        if (primitive is JsonNull) return null
        return when (primitive.content.lowercase()) {
            "true" -> true
            "false" -> false
            else -> null
        }
    }

    private fun mountKey(baseUrl: String, rootPath: String): String? = try {
        "${WebDavPath.normalizeWebDavBaseUrl(scrubMountBaseUrl(baseUrl))}::${WebDavPath.normalizeWebDavRootPath(rootPath)}"
    } catch (_: Exception) {
        null
    }

    private fun scrubMountBaseUrl(raw: String): String? {
        val cleaned = SensitiveData.scrubUrl(raw)
        if (cleaned.isBlank()) return null
        return try {
            WebDavPath.normalizeWebDavBaseUrl(cleaned)
        } catch (_: Exception) {
            null
        }
    }
}
