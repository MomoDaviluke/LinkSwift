package com.linkswift.core.driver

import com.linkswift.core.model.PanDriver
import com.linkswift.core.model.PanId

class DriverRegistry {
    private val lock = Any()
    private val drivers = LinkedHashMap<String, PanDriver>()

    fun register(driver: PanDriver) {
        synchronized(lock) { drivers[driver.id] = driver }
    }

    fun registerAll(vararg drivers: PanDriver) {
        for (driver in drivers) register(driver)
    }

    fun unregister(id: String): Boolean = synchronized(lock) {
        drivers.remove(id) != null
    }

    fun getById(id: String): PanDriver? = synchronized(lock) { drivers[id] }

    fun get(panId: PanId): PanDriver? = synchronized(lock) {
        drivers.values.firstOrNull { it.panId == panId }
    }

    fun getAll(panId: PanId): List<PanDriver> = synchronized(lock) {
        drivers.values.filter { it.panId == panId }
    }

    fun list(): List<PanDriver> = synchronized(lock) { drivers.values.toList() }

    fun clear() = synchronized(lock) { drivers.clear() }
}
