package com.linkswift.android

import android.app.Application

class LinkSwiftApplication : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(this)
    }

    override fun onTerminate() {
        container.shutdown()
        super.onTerminate()
    }
}
