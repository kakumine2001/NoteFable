package com.kakumine.notefable.data

import com.kakumine.notefable.ui.AccountViewModel
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** 冷启动时闸门是否一开始就放开（IdentityGate 的 IdentityMemory）。 */
class IdentityGateColdStartTest {
    /** 像 PersistentCookieJar 一样：只给这个地址的、没过期的 Cookie。 */
    private class SiteJar : CookieJar {
        val cookies: MutableList<Cookie> = Collections.synchronizedList(mutableListOf())
        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = synchronized(this.cookies) {
            for (cookie in cookies) {
                this.cookies.removeAll { it.name == cookie.name && it.domain == cookie.domain && it.path == cookie.path }
                if (cookie.expiresAt > System.currentTimeMillis()) this.cookies += cookie
            }
        }
        override fun loadForRequest(url: HttpUrl): List<Cookie> = synchronized(cookies) {
            cookies.filter { it.expiresAt > System.currentTimeMillis() && it.matches(url) }
        }
        fun put(name: String, value: String, domain: String, expiresAt: Long = Long.MAX_VALUE) {
            cookies += Cookie.Builder().name(name).value(value).domain(domain).path("/").expiresAt(expiresAt).build()
        }
    }

    private class Memory(override var settledIdentity: String? = null) : IdentityMemory

    /**
     * 没带设备 Cookie 的请求各签发一个新身份；第一个请求停在服务端，等 [release]。
     * 闸门没放开时，第二个请求到不了服务端；放开时两个请求同时到。
     */
    private class Server(val release: CountDownLatch = CountDownLatch(1)) {
        val arrived = CountDownLatch(1)
        val bothArrived = CountDownLatch(2)
        val seen: MutableList<String?> = Collections.synchronizedList(mutableListOf())
        private var minted = 0
        val web = MockWebServer().apply {
            dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (request.path == "/api/account") {
                        val signedIn = request.getHeader("Cookie")?.contains("authjs.session-token=") == true
                        return MockResponse().setBody(if (signedIn) """{"user":{"name":"Ann"}}""" else """{"user":null}""")
                    }
                    val device = request.getHeader("Cookie")?.split("; ")
                        ?.firstOrNull { it.startsWith("notefable_device=") }?.substringAfter('=')
                    seen += device
                    arrived.countDown()
                    bothArrived.countDown()
                    release.await(5, TimeUnit.SECONDS)
                    val response = MockResponse().setBody("""{"sessions":[],"pages":[],"groups":[]}""")
                    if (device != null && device != "linked") return response
                    val id = synchronized(this) { "d${++minted}" }
                    return response.addHeader("Set-Cookie", "notefable_device=$id; Path=/; Max-Age=31536000")
                }
            }
            start()
        }
        val base: String get() = web.url("/").toString().trimEnd('/')
        val host: String get() = web.hostName
    }

    @Test
    @OptIn(ExperimentalCoroutinesApi::class)
    fun `foreground expiry serializes the first guest requests behind one new device cookie`() {
        val dispatcher = StandardTestDispatcher()
        Dispatchers.setMain(dispatcher)
        try {
            runTest(dispatcher) {
                val server = Server()
                server.web.use {
                    val jar = SiteJar().apply {
                        put("notefable_device", "linked", server.host)
                        put("authjs.session-token", "jwt", server.host)
                    }
                    val memory = Memory(IdentityGate.identityFingerprint(jar, server.web.url("/")))
                    val api = NoteFableApi(server.base, jar, identityMemory = memory)
                    val account = AccountViewModel(api, AccountApi(api.http))
                    account.state.first { it.user != null }
                    assertTrue(api.identityGate.isSettled)

                    val reload = CompletableDeferred<Unit>()
                    account.observeSession({}) { reload.complete(Unit) }
                    jar.cookies.removeAll { it.name == "authjs.session-token" }
                    account.onForeground()
                    reload.await()
                    assertFalse(api.identityGate.isSettled)
                    assertNull(memory.settledIdentity)
                    val sessions = async(Dispatchers.IO) { api.sessions() }
                    assertTrue(server.arrived.await(5, TimeUnit.SECONDS))
                    val notes = async(Dispatchers.IO) { api.notes() }
                    assertFalse(server.bothArrived.await(300, TimeUnit.MILLISECONDS))
                    server.release.countDown()
                    sessions.await()
                    notes.await()
                    assertEquals(listOf("linked", "d1"), server.seen.toList())
                    assertEquals(IdentityGate.identityFingerprint(jar, server.web.url("/")), api.identityGate.confirmedIdentity())
                }
            }
        } finally {
            Dispatchers.resetMain()
        }
    }

    @Test
    fun `a fresh install starts unsettled and remembers the identity the first response settled`() = runBlocking {
        val server = Server()
        server.web.use {
            val jar = SiteJar()
            val memory = Memory()
            val api = NoteFableApi(server.base, jar, identityMemory = memory)
            assertFalse(api.identityGate.isSettled)
            val sessions = async(Dispatchers.IO) { api.sessions() }
            assertTrue(server.arrived.await(5, TimeUnit.SECONDS))
            val notes = async(Dispatchers.IO) { api.notes() }
            Thread.sleep(300)
            // 第一个请求还没回来：第二个请求被闸门拦着。
            assertEquals(1, server.web.requestCount)
            server.release.countDown()
            sessions.await()
            notes.await()
            assertEquals(listOf(null, "d1"), server.seen.toList())
            assertTrue(api.identityGate.isSettled)
            assertEquals(IdentityGate.identityFingerprint(jar.loadForRequest(server.web.url("/"))), memory.settledIdentity)
            assertNotNull(memory.settledIdentity)
        }
    }

    @Test
    fun `a returning launch with the remembered identity loads in parallel right away`() = runBlocking {
        val server = Server()
        server.web.use {
            val jar = SiteJar().apply { put("notefable_device", "d0", server.host) }
            val memory = Memory(IdentityGate.identityFingerprint(jar.loadForRequest(server.web.url("/"))))
            val api = NoteFableApi(server.base, jar, identityMemory = memory)
            assertTrue(api.identityGate.isSettled)
            val sessions = async(Dispatchers.IO) { api.sessions() }
            val notes = async(Dispatchers.IO) { api.notes() }
            // 两个请求都到了服务端（第一个还停着）：没有排队。
            assertTrue(server.bothArrived.await(5, TimeUnit.SECONDS))
            server.release.countDown()
            sessions.await()
            notes.await()
            assertEquals(listOf("d0", "d0"), server.seen.toList())
        }
    }

    @Test
    fun `stays unsettled when the stored cookies do not match what was remembered`() {
        val host = "notefable.test"
        val site = HttpUrl.Builder().scheme("https").host(host).build()
        fun gate(jar: SiteJar, memory: Memory) =
            IdentityGate(host, currentIdentity = { IdentityGate.identityFingerprint(jar, site) }, memory = memory)

        // 升级后第一次启动：Cookie 在，但还没记过指纹。
        val upgraded = SiteJar().apply { put("notefable_device", "d0", host) }
        assertFalse(gate(upgraded, Memory()).isSettled)

        val signedIn = SiteJar().apply {
            put("notefable_device", "d0", host)
            put("__Secure-authjs.session-token", "jwt", host)
        }
        val remembered = IdentityGate.identityFingerprint(signedIn, site)
        assertTrue(gate(signedIn, Memory(remembered)).isSettled)

        // 会话 Cookie 过期了（服务端会把设备 Cookie 指向的账号行换成新的匿名身份）：第一个请求单独走。
        val expiredSession = SiteJar().apply { put("notefable_device", "d0", host) }
        assertFalse(gate(expiredSession, Memory(remembered)).isSettled)

        // 设备 Cookie 换了、过期了、或只剩别的站的：都不算。
        assertFalse(gate(SiteJar().apply { put("notefable_device", "d9", host); put("authjs.session-token", "jwt", host) }, Memory(remembered)).isSettled)
        assertFalse(gate(SiteJar().apply { put("notefable_device", "d0", host, expiresAt = System.currentTimeMillis() - 1000) }, Memory(IdentityGate.identityFingerprint(upgraded, site))).isSettled)
        assertFalse(gate(SiteJar().apply { put("notefable_device", "d0", "other.test") }, Memory(IdentityGate.identityFingerprint(upgraded, site))).isSettled)
        assertFalse(gate(SiteJar(), Memory(remembered)).isSettled)
        // 没有存储（单元测试、旧的构造方式）时从"未确定"开始。
        assertFalse(IdentityGate(host, currentIdentity = { remembered }).isSettled)
    }

    @Test
    fun `the start-up warm-up only sees an identity the server already confirmed`() = runBlocking {
        val server = Server()
        server.release.countDown()
        server.web.use {
            // 新装：没有身份，WebView 不能先加载（预热等列表读到、冷加载先等身份确定）。
            val fresh = NoteFableApi(server.base, SiteJar(), identityMemory = Memory())
            assertNull(fresh.identityGate.confirmedIdentity())
            assertEquals(WebIdentity(settled = false, fingerprint = null), fresh.identityGate.webIdentity())
            fresh.sessions()
            // 第一个响应定下身份之后：之后的启动就能并行预热（这次启动照旧等列表）。
            val settled = fresh.identityGate.webIdentity()
            assertTrue(settled.settled)
            assertNotNull(settled.fingerprint)
            assertEquals(settled.fingerprint, fresh.identityGate.confirmedIdentity())

            // 回来的用户：存着的身份和记下的一致，启动时就是"已确认"。
            val jar = SiteJar().apply { put("notefable_device", "d0", server.host) }
            val remembered = IdentityGate.identityFingerprint(jar.loadForRequest(server.web.url("/")))
            val returning = NoteFableApi(server.base, jar, identityMemory = Memory(remembered))
            assertEquals(remembered, returning.identityGate.confirmedIdentity())
            assertEquals(WebIdentity(settled = true, fingerprint = remembered), returning.identityGate.webIdentity())

            // 运行中 jar 里的身份变了（服务端换了设备 Cookie）：不再算"已确认"，WebView 不能接着用加载时的身份。
            jar.cookies.clear()
            jar.put("notefable_device", "d7", server.host)
            assertNull(returning.identityGate.confirmedIdentity())
            assertNotEquals(remembered, returning.identityGate.webIdentity().fingerprint)

            // 存着的 Cookie 和记下的对不上（升级后第一次、会话过期）：照旧等第一个请求。
            val mismatch = NoteFableApi(server.base, SiteJar().apply { put("notefable_device", "d9", server.host) }, identityMemory = Memory(remembered))
            assertNull(mismatch.identityGate.confirmedIdentity())
            assertFalse(mismatch.identityGate.webIdentity().settled)
        }
    }

    @Test
    fun `sign-in, sign-out and account deletion make the web view wait for the next identity`() {
        val host = "notefable.test"
        val memory = Memory("fp")
        val gate = IdentityGate(host, currentIdentity = { "fp" }, memory = memory)
        assertEquals("fp", gate.confirmedIdentity())
        assertEquals(WebIdentity(settled = true, fingerprint = "fp"), gate.webIdentity())
        // 登录 / 退出 / 删号都走 reset：设备 Cookie 还在，但 WebView 要等下一个请求定下新身份。
        gate.reset()
        assertNull(gate.confirmedIdentity())
        assertEquals(WebIdentity(settled = false, fingerprint = "fp"), gate.webIdentity())
    }

    @Test
    fun `reset forgets the remembered identity so the next launch runs the first request alone`() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"csrfToken":"t"}"""))
            server.enqueue(MockResponse())
            val jar = SiteJar().apply {
                put("notefable_device", "d0", server.hostName)
                put("authjs.session-token", "jwt", server.hostName)
            }
            val memory = Memory(IdentityGate.identityFingerprint(jar.loadForRequest(server.url("/"))))
            val api = NoteFableApi(server.url("/").toString().trimEnd('/'), jar, identityMemory = memory)
            assertTrue(api.identityGate.isSettled)
            api.signOut()
            assertFalse(api.identityGate.isSettled)
            assertNull(memory.settledIdentity)
            // App 被杀掉后再启动：设备 Cookie 还在（指向已登录的账号），但指纹已经清掉，第一个请求单独走。
            val relaunched = NoteFableApi(server.url("/").toString().trimEnd('/'), jar, identityMemory = memory)
            assertFalse(relaunched.identityGate.isSettled)
        }
    }

    @Test
    fun `a request that was in flight across a reset does not remember the old identity`() {
        val host = "notefable.test"
        val memory = Memory()
        val gate = IdentityGate(host, currentIdentity = { "old" }, memory = memory)
        // 登录发生在请求途中：这个请求带回的是旧身份，既不能标成已确定，也不能记下来。
        call(gate, "https://$host/api/sessions") { gate.reset() }
        assertFalse(gate.isSettled)
        assertNull(memory.settledIdentity)
        call(gate, "https://$host/api/sessions") {}
        assertTrue(gate.isSettled)
        assertEquals("old", memory.settledIdentity)
    }

    @Test
    fun `only a successful response is remembered for the next launch`() {
        val host = "notefable.test"
        val memory = Memory("stale")
        val gate = IdentityGate(host, currentIdentity = { "d0" }, memory = memory)
        // 服务端出错（可能还没认这组 Cookie）：这次照旧放开，但不记，下次启动第一个请求还是单独走。
        call(gate, "https://$host/api/sessions", code = 503) {}
        assertTrue(gate.isSettled)
        assertNull(memory.settledIdentity)
        gate.reset()
        call(gate, "https://$host/api/sessions") {}
        assertEquals("d0", memory.settledIdentity)
    }

    @Test
    fun `account reads neither queue nor settle the gate (signed out they issue no identity)`() {
        val host = "notefable.test"
        val memory = Memory()
        val gate = IdentityGate(host, currentIdentity = { "linked-device" }, memory = memory)
        // 退出后：GET /api/account 不签发新的设备 Cookie，它回来不能让闸门打开，也不能记下旧的设备 Cookie。
        call(gate, "https://$host/api/account") {}
        assertFalse(gate.isSettled)
        assertNull(memory.settledIdentity)
        call(gate, "https://$host/api/sessions") {}
        assertTrue(gate.isSettled)
    }

    @Test
    fun `auth and native-auth endpoints do not prematurely settle the identity gate`() {
        assertFalse(IdentityGate.isIdentityFreePath("/api/native-auth/apple"))
        assertFalse(IdentityGate.isIdentityFreePath("/api/auth/apple/callback"))
        val host = "notefable.test"
        val memory = Memory()
        val gate = IdentityGate(host, currentIdentity = { "old-device" }, memory = memory)
        for (path in listOf(
            "/api/native-auth/nonce",
            "/api/native-auth/google",
            "/api/auth/email/start",
            "/api/auth/email/verify",
            "/api/auth/csrf",
            "/api/auth/signout",
        )) {
            call(gate, "https://$host$path") {}
            assertFalse(path, gate.isSettled)
            assertNull(path, memory.settledIdentity)
        }
        call(gate, "https://$host/api/sessions") {}
        assertTrue(gate.isSettled)
    }

    /** 经过 [gate] 发一个请求；[during] 在"服务端"处理时执行（不走网络）。 */
    private fun call(gate: IdentityGate, url: String, code: Int = 200, during: () -> Unit) {
        val client = OkHttpClient.Builder().addInterceptor(gate).addInterceptor { chain ->
            during()
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(code).message("OK")
                .body("{}".toResponseBody()).build()
        }.build()
        client.newCall(Request.Builder().url(url).build()).execute().close()
    }

    @Test
    fun `fingerprints depend on the device cookie and sign-in state only`() {
        fun cookie(name: String, value: String) = Cookie.Builder().name(name).value(value).domain("n.test").build()
        val anonymous = IdentityGate.identityFingerprint(listOf(cookie("notefable_device", "a")))
        assertNotNull(anonymous)
        assertEquals(anonymous, IdentityGate.identityFingerprint(listOf(cookie("notefable_device", "a"), cookie("notefable-locale", "ja"))))
        val signedIn = IdentityGate.identityFingerprint(listOf(cookie("notefable_device", "a"), cookie("authjs.session-token.0", "x")))
        assertNotEquals(anonymous, signedIn)
        // 会话 Cookie 续期（值变了）不影响指纹。
        assertEquals(signedIn, IdentityGate.identityFingerprint(listOf(cookie("notefable_device", "a"), cookie("authjs.session-token.0", "y"))))
        assertNotEquals(anonymous, IdentityGate.identityFingerprint(listOf(cookie("notefable_device", "b"))))
        assertNull(IdentityGate.identityFingerprint(listOf(cookie("authjs.session-token", "x"))))
        // 存的是散列（16 位十六进制），不是 Cookie 本身。
        assertTrue(anonymous!!.matches(Regex("[0-9a-f]{16}")))
    }
}
