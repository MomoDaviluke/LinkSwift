package com.linkswift.app.auth

import android.webkit.CookieManager
import android.webkit.WebStorage
import android.webkit.WebView
import com.linkswift.core.auth.IsolatedCookieStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext

/** Outcome of importing a captured Cookie header into a pan's isolated partition. */
data class PanAuthImportResult(
    val importedCount: Int,
    val detectedLoginCookies: Set<String>,
    val loginCookieDetected: Boolean
) {
    val success: Boolean get() = importedCount > 0
}

/**
 * Pure-Kotlin capture/import helpers (no Android framework calls) so the capture
 * rules and isolated-store import path can be unit tested on the JVM.
 */
object PanAuthCookieCapture {
    fun mergeCookieHeaders(vararg headers: String?): String =
        PanAuthCookieRules.mergeCookieHeaders(headers.toList())

    fun parseCookieHeader(rawHeader: String?): Map<String, String> =
        PanAuthCookieRules.parseCookieHeader(rawHeader)

    fun matchedLoginCookieNames(spec: PanAuthSpec, rawHeader: String?): Set<String> =
        PanAuthCookieRules.matchedLoginCookies(spec, rawHeader)

    fun isLoginCookiePresent(spec: PanAuthSpec, rawHeader: String?): Boolean =
        PanAuthCookieRules.hasLoginCookie(spec, rawHeader)

    fun isLoginComplete(spec: PanAuthSpec, rawHeader: String?): Boolean =
        PanAuthCookieRules.isLoginSatisfied(spec, rawHeader)

    fun isLoginSatisfied(spec: PanAuthSpec, rawHeader: String?): Boolean =
        PanAuthCookieRules.isLoginSatisfied(spec, rawHeader)

    fun collectCookieUrls(spec: PanAuthSpec, currentUrl: String? = null): List<String> =
        PanAuthCookieRules.collectCookieUrls(spec, currentUrl)

    /**
     * Reads cookies from an injected provider (CookieManager on device, fake map
     * in tests) only for URLs inside the pan's target cookie domains.
     */
    fun readCapturedCookies(
        spec: PanAuthSpec,
        urls: List<String>,
        getCookie: (String) -> String?
    ): String {
        val headers = mutableListOf<String?>()
        for (url in urls) {
            if (!PanAuthCookieRules.isTargetCookieUrl(spec, url)) continue
            headers.add(runCatching { getCookie(url) }.getOrNull())
        }
        return PanAuthCookieRules.mergeCookieHeaders(headers)
    }

    /**
     * Imports the merged raw header into the pan's isolated partition. Empty,
     * malformed, oversized or (when required) login-cookie-less headers import 0
     * cookies and never touch other pan partitions.
     */
    fun importIntoStore(
        store: IsolatedCookieStore,
        spec: PanAuthSpec,
        rawHeaders: List<String?>,
        requireLoginCookie: Boolean = true
    ): PanAuthImportResult {
        val merged = PanAuthCookieRules.mergeCookieHeaders(rawHeaders)
        if (merged.isBlank()) {
            return PanAuthImportResult(importedCount = 0, detectedLoginCookies = emptySet(), loginCookieDetected = false)
        }
        val matched = PanAuthCookieRules.matchedLoginCookies(spec, merged)
        val loginDetected = matched.isNotEmpty()
        if (requireLoginCookie && !loginDetected) {
            return PanAuthImportResult(importedCount = 0, detectedLoginCookies = matched, loginCookieDetected = false)
        }
        val cleaned = PanAuthCookieRules.normalizeCookieHeader(merged)
            ?: return PanAuthImportResult(importedCount = 0, detectedLoginCookies = matched, loginCookieDetected = loginDetected)
        val imported = runCatching {
            store.importRawCookieHeader(spec.panId, spec.cookieDomain, cleaned)
        }.getOrDefault(0)
        return PanAuthImportResult(
            importedCount = imported,
            detectedLoginCookies = matched,
            loginCookieDetected = loginDetected
        )
    }
}

/**
 * Android bridge that captures cookies from the global [CookieManager] for the
 * target pan domains, imports them into [IsolatedCookieStore], and wipes the
 * global CookieManager + WebStorage session before and after login. Cookie
 * values are never logged.
 */
class PanAuthCookieBridge(
    private val cookieStore: IsolatedCookieStore,
    private val cookieManagerProvider: () -> CookieManager = { CookieManager.getInstance() }
) {
    /** Captures the merged raw Cookie header for the pan's own domains only. */
    fun captureCookieHeader(spec: PanAuthSpec, currentUrl: String? = null): String {
        val manager = runCatching { cookieManagerProvider() }.getOrNull() ?: return ""
        val urls = PanAuthCookieCapture.collectCookieUrls(spec, currentUrl)
        return PanAuthCookieCapture.readCapturedCookies(spec, urls) { url ->
            manager.getCookie(url)
        }
    }

    suspend fun importCapturedCookies(
        spec: PanAuthSpec,
        rawCookieHeader: String?,
        requireLoginCookie: Boolean = true
    ): PanAuthImportResult = withContext(Dispatchers.IO) {
        PanAuthCookieCapture.importIntoStore(
            store = cookieStore,
            spec = spec,
            rawHeaders = listOf(rawCookieHeader),
            requireLoginCookie = requireLoginCookie
        )
    }

    /**
     * Clears all global cookies (including session cookies), flushes the cookie
     * store and deletes all WebStorage data. Best-effort WebView cleanup is
     * applied when a WebView instance is supplied.
     */
    suspend fun clearGlobalBrowserSession(webView: WebView? = null): Boolean =
        withContext(Dispatchers.Main.immediate) {
            val manager = runCatching { cookieManagerProvider() }.getOrNull()
            val cleared = if (manager == null) {
                false
            } else {
                suspendCancellableCoroutine { continuation ->
                    var finished = false
                    fun finish(value: Boolean) {
                        if (finished) return
                        finished = true
                        if (continuation.isActive) {
                            continuation.resumeWith(Result.success(value))
                        }
                    }
                    try {
                        manager.removeAllCookies { allRemoved ->
                            try {
                                manager.removeSessionCookies { sessionRemoved ->
                                    runCatching { manager.flush() }
                                    runCatching { WebStorage.getInstance().deleteAllData() }
                                    finish(allRemoved || sessionRemoved)
                                }
                            } catch (_: Exception) {
                                runCatching { WebStorage.getInstance().deleteAllData() }
                                finish(allRemoved)
                            }
                        }
                    } catch (_: Exception) {
                        finish(false)
                    }
                }
            }
            runCatching { webView?.stopLoading() }
            runCatching { webView?.clearHistory() }
            runCatching { webView?.clearCache(true) }
            runCatching { webView?.loadUrl("about:blank") }
            cleared
        }

    /**
     * Captures cookies, imports them into the pan partition, and only wipes the
     * browser session when the import succeeded.
     */
    suspend fun completeImportAndClear(
        spec: PanAuthSpec,
        currentUrl: String? = null,
        webView: WebView? = null,
        requireLoginCookie: Boolean = true
    ): PanAuthImportResult {
        val header = captureCookieHeader(spec, currentUrl)
        val result = importCapturedCookies(spec, header, requireLoginCookie)
        if (result.success) {
            clearGlobalBrowserSession(webView)
        }
        return result
    }
}
