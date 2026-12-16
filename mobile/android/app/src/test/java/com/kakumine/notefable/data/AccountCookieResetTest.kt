package com.kakumine.notefable.data

import android.app.Application
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class AccountCookieResetTest {
    @Test
    fun verifiedGuestDropsOnlyTheRevokedSessionAcrossColdStarts() {
        val app = RuntimeEnvironment.getApplication()
        val site = "https://app.example.test".toHttpUrl()
        val jar = PersistentCookieJar(app)
        val names = listOf("notefable_device", "__Secure-authjs.session-token.0", "__Secure-authjs.session-token.1")
        jar.saveFromResponse(site, names.map { Cookie.Builder().name(it).value("test").hostOnlyDomain(site.host).secure().build() })
        val api = NoteFableApi(site.toString().trimEnd('/'), jar)

        api.resetSession(guest = false)
        assertEquals(names.toSet(), jar.loadForRequest(site).map { it.name }.toSet())
        api.resetSession(guest = true)
        assertEquals(listOf("notefable_device"), PersistentCookieJar(app).loadForRequest(site).map { it.name })
    }
}
