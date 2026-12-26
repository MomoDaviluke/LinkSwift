package com.linkswift.core.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Base64

class WebDavMountStoreTest {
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

    private fun file() = File(temp.root, "webdav.json")
    private fun store() = WebDavMountStore(file(), SecretCodec(FakeCipher(), "webdav"))

    @Test
    fun upsertsEncryptsPasswordAndPreservesItWithKeepExistingPassword() {
        val mounts = store()
        val created = mounts.upsert(
            WebDavMountInput(
                name = "家庭 NAS",
                baseUrl = "https://dav.example.com:8443/remote.php/dav/files/alice/",
                username = "alice",
                password = "webdavPasswordSecret",
                rootPath = "/共享 目录"
            )
        )
        assertTrue(created.hasPassword)
        assertEquals("https://dav.example.com:8443/remote.php/dav/files/alice", created.baseUrl)
        assertEquals("/共享 目录", created.rootPath)
        val disk = file().readText()
        assertFalse(disk.contains("webdavPasswordSecret"))
        assertTrue(disk.contains("enc:"))
        assertEquals("webdavPasswordSecret", mounts.getCredentials(created.id)?.password)

        val updated = mounts.upsert(
            WebDavMountInput(
                id = created.id,
                name = "NAS 改名",
                baseUrl = "https://dav.example.com:8443/remote.php/dav/files/alice",
                username = "alice2",
                keepExistingPassword = true,
                rootPath = "/共享 目录"
            )
        )
        assertEquals("NAS 改名", updated.name)
        assertEquals("webdavPasswordSecret", mounts.getCredentials(created.id)?.password)

        assertThrows(IllegalArgumentException::class.java) {
            mounts.upsert(
                WebDavMountInput(
                    id = created.id,
                    name = "NAS",
                    baseUrl = "https://other.example.com/dav",
                    username = "alice",
                    keepExistingPassword = true,
                    rootPath = "/"
                )
            )
        }
        assertEquals("webdavPasswordSecret", store().getCredentials(created.id)?.password)
    }

    @Test
    fun limitsMountsRejectsDuplicatesAndUnsafeUrls() {
        val mounts = store()
        for (index in 1..MAX_WEBDAV_MOUNTS) {
            mounts.upsert(
                WebDavMountInput(
                    name = "Mount $index",
                    baseUrl = "https://dav$index.example.com/dav",
                    username = "u",
                    password = "p$index"
                )
            )
        }
        assertEquals(MAX_WEBDAV_MOUNTS, mounts.listPublic().size)
        assertThrows(IllegalArgumentException::class.java) {
            mounts.upsert(WebDavMountInput(name = "Overflow", baseUrl = "https://dav-overflow.example.com/dav"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            mounts.upsert(WebDavMountInput(name = "Dup", baseUrl = "https://dav1.example.com/dav/"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            mounts.upsert(WebDavMountInput(name = "Creds", baseUrl = "https://user:davtestpass@dav.example.com/dav"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            mounts.upsert(WebDavMountInput(name = "Traversal", baseUrl = "https://safe.example.com/dav", rootPath = "/../etc"))
        }
        val first = mounts.listPublic().first()
        assertTrue(mounts.remove(first.id))
        assertFalse(mounts.remove("missing-id"))
        assertNotNull(mounts.getPublic(mounts.listPublic().first().id))
    }
}
