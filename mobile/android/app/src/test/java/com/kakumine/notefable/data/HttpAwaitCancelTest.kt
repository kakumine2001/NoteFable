package com.kakumine.notefable.data

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.ResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.BufferedSource
import okio.ForwardingSource
import okio.buffer
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.coroutines.CoroutineContext

class HttpAwaitCancelTest {
    /** 只在测试线程上手动跑的分发器（代替 Dispatchers.Main.immediate 排队的那一步）。 */
    private class ManualDispatcher : CoroutineDispatcher() {
        val tasks = ConcurrentLinkedQueue<Runnable>()
        override fun dispatch(context: CoroutineContext, block: Runnable) {
            tasks.add(block)
        }

        fun runAll() {
            while (true) (tasks.poll() ?: return).run()
        }
    }

    @Test
    fun responseCanceledAtDispatchIsClosedOffTheDispatchingThread() {
        val server = MockWebServer()
        // 分块的正文：关闭时 OkHttp 会去读掉剩下的分块（真机主线程上就是 NetworkOnMainThreadException）。
        server.enqueue(MockResponse().setChunkedBody("x".repeat(64 * 1024), 1024))
        server.start()
        val closedOn = Collections.synchronizedList(mutableListOf<Thread>())
        val closed = CountDownLatch(1)
        val client = OkHttpClient.Builder()
            .addNetworkInterceptor { chain ->
                val response = chain.proceed(chain.request())
                response.newBuilder().body(TrackedBody(response.body) { closedOn += Thread.currentThread(); closed.countDown() }).build()
            }
            .build()
        val dispatcher = ManualDispatcher()
        val errors = Collections.synchronizedList(mutableListOf<Throwable>())
        val scope = CoroutineScope(dispatcher + Job() + CoroutineExceptionHandler { _, e -> errors += e })
        try {
            val call = client.newCall(Request.Builder().url(server.url("/api/sessions/s1/messages")).build())
            val pending = scope.async(start = CoroutineStart.UNDISPATCHED) { call.await() }
            // 响应到了：恢复协程的那一步排进了"主线程"的队列，还没跑。
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (dispatcher.tasks.isEmpty() && System.nanoTime() < deadline) Thread.sleep(5)
            assertTrue("the response should have been delivered", dispatcher.tasks.isNotEmpty())
            // 这时换了聊天，取消了请求；"主线程"跑到排队的恢复时才发现被取消，由取消回调收拾响应。
            pending.cancel()
            dispatcher.runAll()
            assertTrue("the canceled response should be closed", closed.await(10, TimeUnit.SECONDS))
            assertNotSame("closing must not read the network on the dispatching (main) thread", Thread.currentThread(), closedOn.single())
            assertTrue("closing must not throw back into the coroutine: $errors", errors.isEmpty())
            assertTrue(pending.isCancelled)
        } finally {
            scope.coroutineContext[Job]?.cancel()
            server.shutdown()
        }
    }

    /** 记下谁关了正文的包装。 */
    private class TrackedBody(private val delegate: ResponseBody, private val onClose: () -> Unit) : ResponseBody() {
        private val tracked: BufferedSource by lazy {
            object : ForwardingSource(delegate.source()) {
                override fun close() {
                    onClose()
                    super.close()
                }
            }.buffer()
        }

        override fun contentType() = delegate.contentType()
        override fun contentLength() = delegate.contentLength()
        override fun source(): BufferedSource = tracked
    }
}
