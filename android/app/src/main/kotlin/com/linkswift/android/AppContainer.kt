package com.linkswift.android

import android.content.Context
import com.linkswift.core.auth.AndroidKeystoreCipher
import com.linkswift.core.auth.DriverAuthStore
import com.linkswift.core.auth.IsolatedCookieStore
import com.linkswift.core.auth.PanCookieJar
import com.linkswift.core.auth.SecretCipher
import com.linkswift.core.auth.SecretCodec
import com.linkswift.core.auth.WebDavMountInput
import com.linkswift.core.auth.WebDavMountStore
import com.linkswift.core.download.AndroidDownloadNotifier
import com.linkswift.core.download.AndroidNetworkGate
import com.linkswift.core.download.DiagnosticLog
import com.linkswift.core.download.DownloadForegroundService
import com.linkswift.core.download.DownloadManager
import com.linkswift.core.download.DownloadPayloadCipher
import com.linkswift.core.download.DownloadServiceBridge
import com.linkswift.core.download.TokenBucketRateLimiter
import com.linkswift.core.driver.AliyunDriver
import com.linkswift.core.driver.AliyunDriverOptions
import com.linkswift.core.driver.AppUpdateChecker
import com.linkswift.core.driver.BaiduDriver
import com.linkswift.core.driver.BaiduDriverOptions
import com.linkswift.core.driver.DirectLinkDriver
import com.linkswift.core.driver.DriverLinkRefresher
import com.linkswift.core.driver.DriverRegistry
import com.linkswift.core.driver.FolderDownloadPlanner
import com.linkswift.core.driver.GuangyaDriver
import com.linkswift.core.driver.GuangyaDriverOptions
import com.linkswift.core.driver.LanzouDriver
import com.linkswift.core.driver.LanzouDriverOptions
import com.linkswift.core.driver.MCloudDriver
import com.linkswift.core.driver.MCloudDriverOptions
import com.linkswift.core.driver.Pan123Driver
import com.linkswift.core.driver.Pan123DriverOptions
import com.linkswift.core.driver.QuarkDriver
import com.linkswift.core.driver.QuarkDriverOptions
import com.linkswift.core.driver.TCloudDriver
import com.linkswift.core.driver.TCloudDriverOptions
import com.linkswift.core.driver.UcDriver
import com.linkswift.core.driver.UcDriverOptions
import com.linkswift.core.driver.WebDavDriver
import com.linkswift.core.driver.XunleiDriver
import com.linkswift.core.driver.XunleiDriverOptions
import com.linkswift.core.model.PanId
import com.linkswift.core.model.WebDavMountConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Lightweight manual DI container (no Hilt/KAPT) owned by the Application.
 */
class AppContainer(context: Context) {
    private val appContext = context.applicationContext
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; prettyPrint = true }

    val diagnosticLog = DiagnosticLog()
    private val cipher: SecretCipher = AndroidKeystoreCipher()
    private val secretCodec = SecretCodec(cipher, "LinkSwift") { diagnosticLog.record(it) }

    val cookieStore = IsolatedCookieStore(File(appContext.filesDir, "cookies.json"), secretCodec)
    val authStore = DriverAuthStore(File(appContext.filesDir, "driver-auth.json"), secretCodec)
    val webDavMountStore = WebDavMountStore(File(appContext.filesDir, "webdav-mounts.json"), secretCodec)
    val credentialStore = PanCredentialStore(authStore)
    val settingsRepository = SettingsRepository(File(appContext.filesDir, "settings.json"), json)
    val rateLimiter = TokenBucketRateLimiter(
        initialRateBytesPerSec = settingsRepository.settings.value.effectiveSpeedLimitBps()
    )
    val baseHttpClient: OkHttpClient = OkHttpClient.Builder()
        .dispatcher(okhttp3.Dispatcher().apply {
            maxRequests = 128
            maxRequestsPerHost = 64
        })
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    /** Installed versionName (debug builds carry `-debug`); falls back to `2.0.0` on failure. */
    val appVersionName: String = AppVersion.resolve(appContext)
    val folderDownloadPlanner: FolderDownloadPlanner = FolderDownloadPlanner
    val appUpdateChecker: AppUpdateChecker = AppUpdateChecker(
        currentVersion = appVersionName,
        httpClient = baseHttpClient
    )

    val driverRegistry = DriverRegistry()
    val directLinkDriver = DirectLinkDriver(baseHttpClient)
    val quarkDriver: QuarkDriver
    val baiduDriver: BaiduDriver
    val ucDriver: UcDriver
    val aliyunDriver: AliyunDriver
    val pan123Driver: Pan123Driver
    val tcloudDriver: TCloudDriver
    val mcloudDriver: MCloudDriver
    val xunleiDriver: XunleiDriver
    val guangyaDriver: GuangyaDriver
    val lanzouDriver: LanzouDriver
    val linkRefresher: DriverLinkRefresher
    val downloadManager: DownloadManager
    private val notifier = AndroidDownloadNotifier(appContext)

    init {
        quarkDriver = QuarkDriver(
            QuarkDriverOptions(
                getCookieHeader = { url -> cookieStore.cookieHeaderFor(PanId.QUARK, url) },
                hasAuthCookies = { cookieStore.hasAuthCookies(PanId.QUARK) },
                clearAuthCookies = { clearPanStores(PanId.QUARK) },
                httpClient = clientFor(PanId.QUARK)
            )
        )
        baiduDriver = BaiduDriver(
            BaiduDriverOptions(
                getAccessToken = { credentialStore.getBaiduAccessToken() },
                onTokenExpired = { expired -> credentialStore.invalidateBaiduTokenIfMatches(expired) },
                clearAuth = { clearPanStores(PanId.BAIDU) },
                httpClient = clientFor(PanId.BAIDU)
            )
        )
        ucDriver = UcDriver(
            UcDriverOptions(
                cookieStore = cookieStore,
                getCookieHeader = { url -> cookieStore.cookieHeaderFor(PanId.UC, url) },
                hasAuthCookies = { cookieStore.hasAuthCookies(PanId.UC) },
                clearAuthCookies = { clearPanStores(PanId.UC) },
                httpClient = clientFor(PanId.UC)
            )
        )
        aliyunDriver = AliyunDriver(
            AliyunDriverOptions(
                getCredentials = { credentialStore.getAliyunCredentials() },
                saveCredentials = { credentials -> credentialStore.saveAliyunCredentials(credentials) },
                clearCredentials = { clearPanStores(PanId.ALIYUN) },
                httpClient = baseHttpClient
            )
        )
        pan123Driver = Pan123Driver(
            Pan123DriverOptions(
                getCredentials = { credentialStore.getPan123Credentials() },
                clearCredentials = { clearPanStores(PanId.PAN123) },
                getCookieHeader = { url -> cookieStore.cookieHeaderFor(PanId.PAN123, url) },
                httpClient = baseHttpClient
            )
        )
        tcloudDriver = TCloudDriver(
            TCloudDriverOptions(
                getCookieHeader = { url -> cookieStore.cookieHeaderFor(PanId.TCLOUD, url) },
                hasAuthCookies = { cookieStore.hasAuthCookies(PanId.TCLOUD) },
                clearAuthCookies = { clearPanStores(PanId.TCLOUD) },
                getCachedToken = { credentialStore.getTcloudToken() },
                saveCachedToken = { token -> credentialStore.saveTcloudToken(token) },
                clearCachedToken = { credentialStore.clearTcloudToken() },
                httpClient = clientFor(PanId.TCLOUD)
            )
        )
        mcloudDriver = MCloudDriver(
            MCloudDriverOptions(
                getCookieHeader = { url -> cookieStore.cookieHeaderFor(PanId.MCLOUD, url) },
                hasAuthCookies = { cookieStore.hasAuthCookies(PanId.MCLOUD) },
                clearAuthCookies = { clearPanStores(PanId.MCLOUD) },
                httpClient = clientFor(PanId.MCLOUD)
            )
        )
        xunleiDriver = XunleiDriver(
            XunleiDriverOptions(
                getCredentials = { credentialStore.getXunleiCredentials() },
                saveCredentials = { credentials -> credentialStore.saveXunleiCredentials(credentials) },
                clearCredentials = { clearPanStores(PanId.XUNLEI) },
                httpClient = baseHttpClient
            )
        )
        guangyaDriver = GuangyaDriver(
            GuangyaDriverOptions(
                getCredentials = { credentialStore.getGuangyaCredentials() },
                clearCredentials = { clearPanStores(PanId.GUANGYA) },
                httpClient = baseHttpClient
            )
        )
        lanzouDriver = LanzouDriver(LanzouDriverOptions(httpClient = baseHttpClient))
        driverRegistry.registerAll(
            directLinkDriver,
            quarkDriver,
            baiduDriver,
            ucDriver,
            aliyunDriver,
            pan123Driver,
            tcloudDriver,
            mcloudDriver,
            xunleiDriver,
            guangyaDriver,
            lanzouDriver
        )
        reloadWebDavDrivers()
        linkRefresher = DriverLinkRefresher(driverRegistry)
        downloadManager = DownloadManager(
            context = appContext,
            okHttpClient = baseHttpClient,
            rateLimiter = rateLimiter,
            initialSettings = settingsRepository.settings.value,
            linkRefreshProvider = linkRefresher,
            diagnosticLog = diagnosticLog,
            notifier = notifier,
            payloadCipher = object : DownloadPayloadCipher {
                override fun encode(plaintext: String): String = secretCodec.encode(plaintext)
                override fun decode(encoded: String): String? = secretCodec.decode(encoded)
            },
            networkGate = AndroidNetworkGate(appContext)
        )
        settingsRepository.onChanged = { updated ->
            downloadManager.updateSettings(updated)
        }
        DownloadServiceBridge.commandHandler = object : DownloadServiceBridge.CommandHandler {
            override fun pauseAll() {
                downloadManager.pauseAll()
            }

            override fun resumeAll() {
                downloadManager.resumeAll()
            }

            override fun cancelAll() {
                downloadManager.cancelAllActive()
            }

            override fun activeTaskCount(): Int = downloadManager.telemetry.value.activeCount
        }
    }

    fun clientFor(panId: PanId): OkHttpClient =
        baseHttpClient.newBuilder().cookieJar(PanCookieJar(panId, cookieStore)).build()

    fun reloadWebDavDrivers() {
        driverRegistry.getAll(PanId.WEBDAV).forEach { driverRegistry.unregister(it.id) }
        for (mount in webDavMountStore.listPublic()) {
            driverRegistry.register(WebDavDriver(mount.id, webDavMountStore, baseHttpClient))
        }
    }

    fun upsertWebDavMount(input: WebDavMountInput): WebDavMountConfig {
        val saved = webDavMountStore.upsert(input)
        reloadWebDavDrivers()
        return saved
    }

    fun removeWebDavMount(id: String): Boolean {
        val removed = webDavMountStore.remove(id)
        if (removed) reloadWebDavDrivers()
        return removed
    }

    fun clearPanCredentials(panId: PanId) {
        if (panId == PanId.WEBDAV) {
            webDavMountStore.clearAll()
            reloadWebDavDrivers()
            return
        }
        cookieStore.clearPan(panId)
        authStore.clearPan(panId)
    }

    /**
     * Calls the target driver's logout hook, then clears its isolated cookie
     * partition and encrypted auth bucket. Must be invoked from an IO context.
     */
    suspend fun logoutPan(panId: PanId): Boolean {
        if (panId == PanId.WEBDAV) {
            return runCatching {
                webDavMountStore.clearAll()
                reloadWebDavDrivers()
                true
            }.getOrDefault(false)
        }
        val loggedOut = runCatching {
            when (panId) {
                PanId.QUARK -> quarkDriver.logout()
                PanId.BAIDU -> baiduDriver.logout()
                PanId.UC -> ucDriver.logout()
                PanId.ALIYUN -> aliyunDriver.logout()
                PanId.PAN123 -> pan123Driver.logout()
                PanId.TCLOUD -> tcloudDriver.logout()
                PanId.MCLOUD -> mcloudDriver.logout()
                PanId.XUNLEI -> xunleiDriver.logout()
                PanId.GUANGYA -> guangyaDriver.logout()
                else -> false
            }
        }.getOrDefault(false)
        val cleared = clearPanStores(panId)
        return loggedOut || cleared
    }

    private suspend fun clearPanStores(panId: PanId): Boolean {
        val cookieChanged = withContext(Dispatchers.IO) { cookieStore.clearPan(panId) }
        val authChanged = credentialStore.clearPan(panId)
        return cookieChanged || authChanged
    }

    fun webDavDriver(mountId: String): WebDavDriver? =
        driverRegistry.getById("webdav:$mountId") as? WebDavDriver

    fun shutdown() {
        DownloadServiceBridge.commandHandler = null
        downloadManager.shutdown()
        settingsRepository.close()
        DownloadForegroundService.stop(appContext)
    }
}
