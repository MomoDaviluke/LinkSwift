package com.linkswift.core.auth

import com.linkswift.core.model.AppSettings
import com.linkswift.core.model.WebDavMountConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

class PortableSettingsCodecTest {
    @Test
    fun countsInvalidMountsBeforePlanningImport() {
        val payload = PortableSettingsCodec.decode(
            """{"schemaVersion":1,"config":{},"webdavMounts":[null,{},{"name":"NAS","baseUrl":"https://dav.example.com"}]}"""
        )
        assertEquals(2, payload.droppedCount)
        assertEquals(1, payload.webdavMounts.size)
    }

    @get:Rule
    val temp = TemporaryFolder()

    private class FakeCipher : SecretCipher {
        override val isAvailable: Boolean = true
        override fun encrypt(plaintext: String): String {
            val prefix = "fake-iv-12bb".toByteArray(Charsets.UTF_8)
            return Base64.getEncoder().encodeToString(prefix + plaintext.toByteArray(Charsets.UTF_8))
        }
        override fun decrypt(encoded: String): String {
            val all = Base64.getDecoder().decode(encoded)
            return String(all.copyOfRange(12, all.size), Charsets.UTF_8)
        }
    }

    private fun store(): WebDavMountStore =
        WebDavMountStore(File(temp.root, "webdav.json"), SecretCodec(FakeCipher(), "webdav"))

    @Test
    fun exportContainsNoSecretsOrEmbeddedUrlCredentials() {
        val settings = AppSettings(
            defaultThreads = 24,
            focusModeEnabled = true,
            focusModeSpeedLimitBps = 262144L,
            wifiOnly = true
        )
        val withSecret = store().upsert(
            WebDavMountInput(
                name = "NAS",
                baseUrl = "https://dav.example.com/dav",
                username = "alice",
                password = "exportMustNotLeakPassword"
            )
        )
        val dirtyManualMount = WebDavMountConfig(
            id = "manual",
            name = "Dirty URL",
            baseUrl = "https://user:inlinePass456@dav.example.com/dav?ok=1&token=querySecret789&ok=1&ok=1",
            username = "bob",
            rootPath = "/",
            hasPassword = true
        )
        val exported = PortableSettingsCodec.encode(settings, listOf(withSecret, dirtyManualMount), "test-app", 1000L)
        assertFalse(exported.contains("exportMustNotLeakPassword"))
        assertFalse(exported.contains("inlinePass456"))
        assertFalse(exported.contains("querySecret789&ok=1&ok=1"))
        assertFalse(exported.contains("hasPassword"))
        assertFalse(exported.contains("password", ignoreCase = true))
        assertFalse(exported.contains("cookie", ignoreCase = true))
        assertFalse(exported.contains("access_token", ignoreCase = true))
        assertTrue(exported.contains("\"https://dav.example.com/dav\""))

        val decoded = PortableSettingsCodec.decode(exported)
        assertEquals(24, decoded.settings.defaultThreads)
        assertTrue(decoded.settings.focusModeEnabled)
        assertTrue(decoded.settings.wifiOnly)
        assertEquals(2, decoded.webdavMounts.size)
        assertEquals(1000L, decoded.exportedAtEpochMs)
    }

    @Test
    fun importPlanPreservesExistingEncryptedPasswordAndAddsNewMounts() {
        val mounts = store()
        val existing = mounts.upsert(
            WebDavMountInput(
                name = "NAS",
                baseUrl = "https://dav.example.com/dav",
                username = "alice",
                password = "existingWebDavPassword"
            )
        )
        val imported = listOf(
            PortableWebDavMount(name = "NAS updated", baseUrl = "https://dav.example.com/dav/", username = "alice", rootPath = "/"),
            PortableWebDavMount(name = "New DAV", baseUrl = "https://new.example.com/remote", username = "carol", rootPath = "/docs"),
            PortableWebDavMount(name = "Duplicate", baseUrl = "https://new.example.com/remote", username = "carol", rootPath = "/docs")
        )
        val conflict = PortableSettingsCodec.planWebDavImport(mounts.listPublic(), listOf(imported.first().copy(username = "other")))
        assertEquals(1, conflict.skipped)
        assertTrue(conflict.updates.isEmpty())
        val plan = PortableSettingsCodec.planWebDavImport(mounts.listPublic(), imported)
        assertEquals(1, plan.updates.size)
        assertEquals(1, plan.additions.size)
        assertEquals(1, plan.skipped)
        assertEquals(existing.id, plan.updates[0].id)
        assertTrue(plan.updates[0].keepExistingPassword)
        assertEquals("", plan.additions[0].password)

        for (input in plan.updates + plan.additions) {
            mounts.upsert(input)
        }
        assertEquals("existingWebDavPassword", mounts.getCredentials(existing.id)?.password)
        assertEquals("NAS updated", mounts.getPublic(existing.id)?.name)
        assertEquals(2, mounts.listPublic().size)
        val added = mounts.listPublic().first { it.name == "New DAV" }
        assertFalse(added.hasPassword)
        assertNotNull(mounts.getCredentials(added.id))
    }

    @Test
    fun decodeRejectsInvalidJsonVersionAndOversizedPayload() {
        assertThrows(IllegalArgumentException::class.java) { PortableSettingsCodec.decode("not json") }
        assertThrows(IllegalArgumentException::class.java) {
            PortableSettingsCodec.decode("""{"schemaVersion":99,"settings":{},"webdavMounts":[]}""")
        }
        val huge = "x".repeat(PortableSettingsCodec.MAX_BYTES + 1)
        assertThrows(IllegalArgumentException::class.java) { PortableSettingsCodec.decode(huge) }
    }

    /** Mirrors the exact shape built by desktop/src/main/store/portable-backup.ts. */
    private fun desktopBackupJson(): String = """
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
            "focusModeSpeedLimitBps": 524288,
            "theme": "dark",
            "downloadDensity": "compact",
            "minimizeToTray": true,
            "autoInterceptScriptDownload": false,
            "adaptiveConcurrency": false,
            "startupView": "downloads",
            "panOrder": ["baidu", "quark", "uc"],
            "hiddenPans": ["guangya"],
            "customSites": [
              { "id": "site-1", "name": "Example", "url": "https://example.com/share?ok=1" }
            ],
            "viewIdleTimeoutMinutes": 30,
            "hibernateOnTray": true,
            "archiveByPan": true,
            "clipboardWatch": false,
            "notifyOnComplete": false,
            "external": {
              "aria2": [
                {
                  "id": "aria2-1",
                  "name": "Aria2 1",
                  "rpcUrl": "http://127.0.0.1:6800/jsonrpc",
                  "secret": "",
                  "dir": "",
                  "isDefault": true
                }
              ],
              "bitcomet": {
                "rpcUrl": "http://127.0.0.1:8080",
                "username": "",
                "password": "",
                "dir": ""
              },
              "abdm": {
                "rpcUrl": "http://127.0.0.1:16800/api",
                "apiKey": "",
                "dir": ""
              },
              "idm": {
                "exePath": "",
                "dir": ""
              }
            }
          },
          "webdavMounts": [
            {
              "name": "家庭 NAS 备份",
              "baseUrl": "https://dav.example.com/dav",
              "username": "alice",
              "rootPath": "/",
              "accentColor": "#0F766E"
            },
            {
              "name": "脏地址 NAS",
              "baseUrl": "https://bob:inlinePass456@nas.example.com/dav?ok=1&token=querySecret789",
              "username": "bob",
              "rootPath": "/docs"
            }
          ],
          "ledger": [
            {
              "title": "资料",
              "url": "https://pan.baidu.com/s/1abc",
              "panId": "baidu",
              "pinned": false,
              "tags": ["study"]
            }
          ]
        }
    """.trimIndent()

    @Test
    fun importsDesktopBackupConfigMountsAndPreservesLocalEncryptedPassword() {
        val payload = PortableSettingsCodec.decode(desktopBackupJson())

        assertEquals(PortableSettingsCodec.SCHEMA_VERSION, payload.schemaVersion)
        assertEquals(1735000000000L, payload.exportedAtEpochMs)
        assertEquals("2.0.0", payload.appVersion)
        assertEquals(PortableSettingsCodec.SOURCE_FORMAT_DESKTOP, payload.sourceFormat)
        assertEquals(24, payload.settings.defaultThreads)
        assertEquals(4, payload.settings.maxConcurrentTasks)
        assertEquals(1048576L, payload.settings.speedLimitBps)
        assertTrue(payload.settings.focusModeEnabled)
        assertEquals(524288L, payload.settings.focusModeSpeedLimitBps)
        assertEquals("dark", payload.settings.theme)
        assertFalse(payload.settings.adaptiveConcurrency)
        assertFalse(payload.settings.clipboardWatch)
        assertFalse(payload.settings.notifyOnComplete)
        assertFalse(payload.settings.wifiOnly)

        assertEquals(2, payload.webdavMounts.size)
        val first = payload.webdavMounts[0]
        assertEquals("家庭 NAS 备份", first.name)
        assertEquals("https://dav.example.com/dav", first.baseUrl)
        assertEquals("alice", first.username)
        assertEquals("/", first.rootPath)
        assertEquals("#0F766E", first.accentColor)
        val second = payload.webdavMounts[1]
        assertEquals("https://nas.example.com/dav", second.baseUrl)
        assertEquals("bob", second.username)
        assertEquals("/docs", second.rootPath)
        assertNull(second.accentColor)
        // Embedded credentials and token query params were scrubbed on import.
        assertFalse(second.baseUrl.contains("inlinePass456"))
        assertFalse(second.baseUrl.contains("querySecret789"))
        assertFalse(second.baseUrl.contains("@"))

        val mounts = store()
        val existing = mounts.upsert(
            WebDavMountInput(
                name = "本机 NAS",
                baseUrl = "https://dav.example.com/dav",
                username = "alice",
                password = "localEncryptedDesktopPassword"
            )
        )
        val plan = PortableSettingsCodec.planWebDavImport(mounts.listPublic(), payload.webdavMounts)
        assertEquals(1, plan.updates.size)
        assertEquals(1, plan.additions.size)
        assertEquals(0, plan.skipped)
        assertEquals(existing.id, plan.updates[0].id)
        assertTrue(plan.updates[0].keepExistingPassword)
        assertEquals("家庭 NAS 备份", plan.updates[0].name)
        assertEquals("", plan.additions[0].password)

        for (input in plan.updates + plan.additions) {
            mounts.upsert(input)
        }
        assertEquals(
            "localEncryptedDesktopPassword",
            mounts.getCredentials(existing.id)?.password
        )
        assertEquals("家庭 NAS 备份", mounts.getPublic(existing.id)?.name)
        val added = mounts.listPublic().first { it.name == "脏地址 NAS" }
        assertEquals("https://nas.example.com/dav", added.baseUrl)
        assertEquals("/docs", added.rootPath)
        assertFalse(added.hasPassword)
        assertEquals(2, mounts.listPublic().size)
    }

    @Test
    fun androidExportMatchesDesktopSchemaAndContainsNoSecretLiterals() {
        val settings = AppSettings(
            defaultThreads = 20,
            maxConcurrentTasks = 3,
            speedLimitBps = 1048576L,
            focusModeEnabled = true,
            focusModeSpeedLimitBps = 262144L,
            wifiOnly = true,
            clipboardWatch = false,
            adaptiveConcurrency = true,
            notifyOnComplete = true,
            theme = "dark"
        )
        val mounts = store()
        val storedMount = mounts.upsert(
            WebDavMountInput(
                name = "桌面同名 NAS",
                baseUrl = "https://dav.example.com/dav",
                username = "alice",
                password = "mustNeverLeaveDevicePassword",
                rootPath = "/",
                accentColor = "#0F766E"
            )
        )
        val dirtyMount = WebDavMountConfig(
            id = "manual",
            name = "Embedded Credentials",
            baseUrl = "https://user:inlinePass456@dav.example.com/other?ok=1&access_token=querySecret789",
            username = "bob",
            rootPath = "/docs",
            hasPassword = true
        )
        val exported = PortableSettingsCodec.encode(
            settings = settings,
            mounts = listOf(storedMount, dirtyMount),
            appVersion = "android-phase3",
            now = 1736000000000L
        )

        // Desktop schema validation (desktop/src/main/store/portable-backup.ts).
        val root = Json.parseToJsonElement(exported).jsonObject
        assertEquals(1, root["schemaVersion"]!!.jsonPrimitive.int)
        assertEquals(1736000000000L, root["exportedAt"]!!.jsonPrimitive.long)
        assertEquals("android-phase3", root["appVersion"]!!.jsonPrimitive.content)
        val config = root["config"]!!.jsonObject
        assertEquals(20, config["defaultThreads"]!!.jsonPrimitive.int)
        assertEquals(3, config["maxConcurrentTasks"]!!.jsonPrimitive.int)
        assertEquals(1048576L, config["speedLimitBps"]!!.jsonPrimitive.long)
        assertTrue(config["focusModeEnabled"]!!.jsonPrimitive.boolean)
        assertEquals(262144L, config["focusModeSpeedLimitBps"]!!.jsonPrimitive.long)
        assertTrue(config["adaptiveConcurrency"]!!.jsonPrimitive.boolean)
        assertFalse(config["clipboardWatch"]!!.jsonPrimitive.boolean)
        assertTrue(config["notifyOnComplete"]!!.jsonPrimitive.boolean)
        assertEquals("dark", config["theme"]!!.jsonPrimitive.content)
        val desktopMounts = root["webdavMounts"]!!.jsonArray
        assertEquals(2, desktopMounts.size)
        for (mount in desktopMounts) {
            val obj = mount.jsonObject
            assertTrue(obj.containsKey("name"))
            assertTrue(obj.containsKey("baseUrl"))
            assertTrue(obj.containsKey("username"))
            assertTrue(obj.containsKey("rootPath"))
            assertTrue(obj["name"]!!.jsonPrimitive.isString)
            assertTrue(obj["baseUrl"]!!.jsonPrimitive.isString)
            assertFalse(obj.containsKey("password"))
            assertFalse(obj.containsKey("hasPassword"))
        }
        assertEquals("https://dav.example.com/dav", desktopMounts[0].jsonObject["baseUrl"]!!.jsonPrimitive.content)
        assertEquals("https://dav.example.com/other", desktopMounts[1].jsonObject["baseUrl"]!!.jsonPrimitive.content)
        assertTrue(root["ledger"] is JsonArray)
        assertEquals(0, root["ledger"]!!.jsonArray.size)
        // Android extension segment preserves wifiOnly and other Android-only fields.
        val androidSettings = root["androidSettings"]!!.jsonObject
        assertTrue(androidSettings["wifiOnly"]!!.jsonPrimitive.boolean)
        assertEquals(20, androidSettings["defaultThreads"]!!.jsonPrimitive.int)

        // Never any secret material or secret-shaped field names.
        val lower = exported.lowercase()
        for (needle in listOf(
            "password", "cookie", "token", "secret", "apikey", "api_key",
            "authorization", "bduss", "stoken", "accesstoken"
        )) {
            assertFalse("export must not contain '$needle'", lower.contains(needle))
        }
        assertFalse(exported.contains("mustNeverLeaveDevicePassword"))
        assertFalse(exported.contains("inlinePass456"))
        assertFalse(exported.contains("querySecret789"))
        assertFalse(exported.contains("user:inlinePass456"))

        // Round-trip through the Android decoder keeps every setting and mount.
        val decoded = PortableSettingsCodec.decode(exported)
        assertEquals(PortableSettingsCodec.SOURCE_FORMAT_ANDROID, decoded.sourceFormat)
        assertEquals(1736000000000L, decoded.exportedAtEpochMs)
        assertEquals(settings, decoded.settings)
        assertEquals(2, decoded.webdavMounts.size)
        assertEquals("https://dav.example.com/dav", decoded.webdavMounts[0].baseUrl)
        assertEquals("https://dav.example.com/other", decoded.webdavMounts[1].baseUrl)
    }

    @Test
    fun legacyAndroidPayloadStillImportsCompletely() {
        val legacyJson = """
            {
              "schemaVersion": 1,
              "exportedAtEpochMs": 1700000000000,
              "appVersion": "android-phase1",
              "settings": {
                "defaultThreads": 32,
                "maxConcurrentTasks": 4,
                "speedLimitBps": 2048,
                "focusModeEnabled": true,
                "focusModeSpeedLimitBps": 262144,
                "wifiOnly": true,
                "clipboardWatch": false,
                "adaptiveConcurrency": false,
                "notifyOnComplete": false,
                "theme": "dark"
              },
              "webdavMounts": [
                {
                  "name": "Old NAS",
                  "baseUrl": "https://old.example.com/dav",
                  "username": "olduser",
                  "rootPath": "/",
                  "accentColor": "#0F766E"
                }
              ]
            }
        """.trimIndent()
        val payload = PortableSettingsCodec.decode(legacyJson)

        assertEquals(PortableSettingsCodec.SOURCE_FORMAT_ANDROID, payload.sourceFormat)
        assertEquals(1700000000000L, payload.exportedAtEpochMs)
        assertEquals("android-phase1", payload.appVersion)
        assertEquals(
            AppSettings(
                defaultThreads = 32,
                maxConcurrentTasks = 4,
                speedLimitBps = 2048L,
                focusModeEnabled = true,
                focusModeSpeedLimitBps = 262144L,
                wifiOnly = true,
                clipboardWatch = false,
                adaptiveConcurrency = false,
                notifyOnComplete = false,
                theme = "dark"
            ),
            payload.settings
        )
        assertEquals(1, payload.webdavMounts.size)
        val mount = payload.webdavMounts.single()
        assertEquals("Old NAS", mount.name)
        assertEquals("https://old.example.com/dav", mount.baseUrl)
        assertEquals("olduser", mount.username)
        assertEquals("/", mount.rootPath)
        assertEquals("#0F766E", mount.accentColor)
    }

    @Test
    fun defaultPortsAreNormalizedAndMatchDesktopBackupMounts() {
        assertEquals(
            "https://dav.example.com/dav",
            WebDavPath.normalizeWebDavBaseUrl("https://dav.example.com:443/dav")
        )
        assertEquals(
            "http://dav.example.com/dav",
            WebDavPath.normalizeWebDavBaseUrl("http://dav.example.com:80/dav")
        )
        assertEquals(
            "https://dav.example.com:8443/dav",
            WebDavPath.normalizeWebDavBaseUrl("https://dav.example.com:8443/dav")
        )
        assertEquals(
            "https://dav.example.com",
            WebDavPath.originOf("https://dav.example.com:443/dav")
        )
        assertEquals("http://dav.example.com", WebDavPath.originOf("http://dav.example.com:80/dav"))
        assertEquals(
            "https://dav.example.com:8443",
            WebDavPath.originOf("https://dav.example.com:8443/dav")
        )

        val desktopWithExplicitPort = """
            {
              "schemaVersion": 1,
              "exportedAt": 1735000000000,
              "appVersion": "2.0.0",
              "config": { "defaultThreads": 16 },
              "webdavMounts": [
                {
                  "name": "家庭 NAS 备份",
                  "baseUrl": "https://dav.example.com:443/dav",
                  "username": "alice",
                  "rootPath": "/"
                }
              ],
              "ledger": []
            }
        """.trimIndent()
        val payload = PortableSettingsCodec.decode(desktopWithExplicitPort)
        assertEquals(1, payload.webdavMounts.size)
        assertEquals("https://dav.example.com/dav", payload.webdavMounts.single().baseUrl)

        val mounts = store()
        val existing = mounts.upsert(
            WebDavMountInput(
                name = "本机 NAS",
                baseUrl = "https://dav.example.com/dav",
                username = "alice",
                password = "localHttpsPassword"
            )
        )
        val plan = PortableSettingsCodec.planWebDavImport(mounts.listPublic(), payload.webdavMounts)
        assertEquals(1, plan.updates.size)
        assertEquals(0, plan.additions.size)
        assertEquals(0, plan.skipped)
        assertEquals(existing.id, plan.updates.single().id)
        assertTrue(plan.updates.single().keepExistingPassword)
        mounts.upsert(plan.updates.single())
        assertEquals("localHttpsPassword", mounts.getCredentials(existing.id)?.password)

        val httpLocal = mounts.upsert(
            WebDavMountInput(
                name = "本机 HTTP NAS",
                baseUrl = "http://dav.example.com/dav",
                username = "alice",
                password = "localHttpPassword"
            )
        )
        val httpPlan = PortableSettingsCodec.planWebDavImport(
            mounts.listPublic(),
            listOf(
                PortableWebDavMount(
                    name = "HTTP NAS",
                    baseUrl = "http://dav.example.com:80/dav",
                    username = "alice",
                    rootPath = "/"
                )
            )
        )
        assertEquals(1, httpPlan.updates.size)
        assertEquals(0, httpPlan.additions.size)
        assertEquals(httpLocal.id, httpPlan.updates.single().id)
        assertTrue(httpPlan.updates.single().keepExistingPassword)
        mounts.upsert(httpPlan.updates.single())
        assertEquals("localHttpPassword", mounts.getCredentials(httpLocal.id)?.password)
    }

    @Test
    fun importingDesktopBackupPreservesLocalAndroidOnlySettings() {
        val local = AppSettings(
            defaultThreads = 8,
            maxConcurrentTasks = 1,
            speedLimitBps = 0L,
            focusModeEnabled = false,
            focusModeSpeedLimitBps = 256L * 1024L,
            wifiOnly = true,
            clipboardWatch = true,
            adaptiveConcurrency = true,
            notifyOnComplete = true,
            theme = "light"
        )
        val payload = PortableSettingsCodec.decode(desktopBackupJson(), baseSettings = local)

        // wifiOnly does not exist in the desktop schema, so the local true must survive.
        assertTrue(payload.settings.wifiOnly)
        // Desktop fields still sync over the local base.
        assertEquals(24, payload.settings.defaultThreads)
        assertEquals(4, payload.settings.maxConcurrentTasks)
        assertEquals(1048576L, payload.settings.speedLimitBps)
        assertTrue(payload.settings.focusModeEnabled)
        assertEquals(524288L, payload.settings.focusModeSpeedLimitBps)
        assertFalse(payload.settings.clipboardWatch)
        assertFalse(payload.settings.adaptiveConcurrency)
        assertFalse(payload.settings.notifyOnComplete)
        assertEquals("dark", payload.settings.theme)
        assertEquals(PortableSettingsCodec.SOURCE_FORMAT_DESKTOP, payload.sourceFormat)

        // An older-style partial desktop payload keeps every missing local field.
        val partialDesktop = """
            {
              "schemaVersion": 1,
              "config": { "defaultThreads": 12 },
              "webdavMounts": []
            }
        """.trimIndent()
        val partial = PortableSettingsCodec.decode(partialDesktop, baseSettings = local)
        assertEquals(12, partial.settings.defaultThreads)
        assertTrue(partial.settings.wifiOnly)
        assertEquals(256L * 1024L, partial.settings.focusModeSpeedLimitBps)
        assertTrue(partial.settings.clipboardWatch)
        assertTrue(partial.settings.adaptiveConcurrency)
        assertTrue(partial.settings.notifyOnComplete)
        assertEquals("light", partial.settings.theme)

        // Android export with an explicit androidSettings.wifiOnly=false still overrides.
        val androidExport = PortableSettingsCodec.encode(
            settings = local.copy(wifiOnly = false),
            mounts = emptyList()
        )
        val androidDecoded = PortableSettingsCodec.decode(androidExport, baseSettings = local)
        assertFalse(androidDecoded.settings.wifiOnly)
        assertEquals(PortableSettingsCodec.SOURCE_FORMAT_ANDROID, androidDecoded.sourceFormat)
    }
}
