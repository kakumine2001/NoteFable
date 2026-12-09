package com.kakumine.notefable.ui

import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.ChatSearchResult
import com.kakumine.notefable.data.NoteSearchResult
import com.kakumine.notefable.data.SearchMode
import com.kakumine.notefable.data.SearchResponse
import com.kakumine.notefable.data.SearchScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import com.kakumine.notefable.data.PageKind
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class SearchViewModelTest {
    private data class Call(val query: String, val scope: SearchScope, val projectId: String?)

    private val projects = listOf(ChatProjectSummary("p1", "One"), ChatProjectSummary("p2", "Two"))
    private fun response(query: String) = SearchResponse(
        query,
        notes = listOf(NoteSearchResult("n1", "Note $query")),
        chats = listOf(ChatSearchResult("c1", "Chat $query", projectId = "p2")),
    )

    @Test
    fun `waits 250ms after typing stops and searches only the latest input`() = runTest {
        val calls = mutableListOf<Call>()
        val vm = SearchViewModel(backgroundScope, { q, s, p, _, m -> if (m == SearchMode.Keyword) calls += Call(q, s, p); response(q) })
        vm.setInput("ap")
        advanceTimeBy(200)
        vm.setInput("  api  ")
        advanceTimeBy(249)
        runCurrent()
        assertTrue(calls.isEmpty())
        assertTrue(vm.state.value.view(projects, null, true).loading)
        advanceTimeBy(2)
        runCurrent()
        assertEquals(listOf(Call("api", SearchScope.All, null)), calls)
        val view = vm.state.value.view(projects, null, true)
        assertFalse(view.loading)
        assertEquals(listOf(true, false), view.groups.map { it.isChats })
        assertEquals(listOf("api"), view.terms)
        // 在笔记界面时 Notes 在前。
        assertEquals(listOf(false, true), vm.state.value.view(projects, null, false).groups.map { it.isChats })
    }

    @Test
    fun `the Notes type filter is sent only when two or more kinds can be created, and a vanished kind searches again`() = runTest {
        val kinds = mutableListOf<String?>()
        val vm = SearchViewModel(backgroundScope, { q, _, _, k, m -> if (m == SearchMode.Keyword) kinds += k; response(q) })
        val all = listOf(PageKind.Note, PageKind.Whiteboard, PageKind.Slides)
        vm.setKinds(all)
        vm.setScope(SearchScope.Notes)
        vm.setKind("slides")
        vm.setInput("plan")
        advanceTimeBy(251)
        runCurrent()
        assertEquals(listOf<String?>("slides"), kinds)
        assertEquals(all, vm.state.value.view(projects, null, true, all).kindOptions)
        // 开关关掉了：筛选消失，按全部类型重新检索（不会一直停在"检索中"）。
        vm.setKinds(listOf(PageKind.Note))
        advanceTimeBy(251)
        runCurrent()
        assertEquals(listOf("slides", null), kinds)
        val view = vm.state.value.view(projects, null, true, listOf(PageKind.Note))
        assertTrue(view.kindOptions.isEmpty())
        assertFalse(view.loading)
    }

    @Test
    fun `keeps the previous results while a new search runs and drops late stale answers`() = runTest {
        val gates = mutableMapOf<String, CompletableDeferred<SearchResponse>>()
        val vm = SearchViewModel(backgroundScope, { q, _, _, _, m -> if (m == SearchMode.Semantic) SearchResponse(q) else gates.getOrPut(q) { CompletableDeferred() }.await() })
        vm.setInput("a")
        advanceTimeBy(300)
        gates["a"]!!.complete(response("a"))
        runCurrent()
        vm.setInput("ab")
        advanceTimeBy(300)
        runCurrent()
        val stale = vm.state.value.view(projects, null, true)
        assertTrue(stale.loading)
        assertEquals("a", stale.data?.query)
        vm.setInput("abc")
        // "ab" 的请求被取消；即使晚到也不会写回。
        gates["ab"]!!.complete(response("ab"))
        advanceTimeBy(300)
        gates["abc"]!!.complete(response("abc"))
        runCurrent()
        assertEquals("abc", vm.state.value.view(projects, null, true).data?.query)
    }

    @Test
    fun `a failed search shows the failure and retry searches again`() = runTest {
        var fail = true
        var count = 0
        val vm = SearchViewModel(backgroundScope, { q, _, _, _, _ -> count++; if (fail) throw IOException("down") else response(q) })
        vm.setInput("x")
        advanceTimeBy(300)
        runCurrent()
        val failed = vm.state.value.view(projects, null, true)
        assertTrue(failed.failed)
        assertNull(failed.data)
        fail = false
        vm.retry()
        advanceTimeBy(300)
        runCurrent()
        assertEquals(2, count)
        assertFalse(vm.state.value.view(projects, null, true).failed)
    }

    @Test
    fun `the unified project filter applies across All, Chats, and Pages scopes and only to existing projects`() = runTest {
        val calls = mutableListOf<Call>()
        val vm = SearchViewModel(backgroundScope, { q, s, p, _, m -> if (m == SearchMode.Keyword) calls += Call(q, s, p); response(q) })
        vm.setProjects(projects)
        vm.setInput("x")
        vm.setProject("p1")
        advanceTimeBy(300)
        runCurrent()
        vm.setScope(SearchScope.Notes)
        advanceTimeBy(300)
        runCurrent()
        vm.setScope(SearchScope.Chats)
        advanceTimeBy(300)
        runCurrent()
        vm.setProject("gone")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(
            listOf(
                Call("x", SearchScope.All, "p1"),
                Call("x", SearchScope.Notes, "p1"),
                Call("x", SearchScope.Chats, "p1"),
                Call("x", SearchScope.Chats, null),
            ),
            calls,
        )
        val view = vm.state.value.view(projects, "p2", true)
        assertEquals(listOf("p2", "p1"), view.projectOptions.map { it.id })
        assertEquals(listOf(true), view.groups.map { it.isChats })
        assertEquals("Two", view.projectNames["p2"])
    }

    @Test
    fun `empty input stays idle without a request`() = runTest {
        var count = 0
        val vm = SearchViewModel(backgroundScope, { q, _, _, _, _ -> count++; response(q) })
        vm.setInput("   ")
        advanceTimeBy(1000)
        runCurrent()
        assertEquals(0, count)
        assertTrue(vm.state.value.view(projects, null, true).idle)
    }

    private fun note(id: String) = NoteSearchResult(id, "Note $id")

    @Test
    fun `shows keyword results first, then appends deduplicated semantic notes without resetting the highlight`() = runTest {
        val modes = mutableListOf<SearchMode>()
        val semanticGate = CompletableDeferred<SearchResponse>()
        val vm = SearchViewModel(backgroundScope, { q, _, _, _, m ->
            modes += m
            if (m == SearchMode.Keyword) SearchResponse(q, notes = listOf(note("a"), note("b")), chats = listOf(ChatSearchResult("c1", "Chat"))) else semanticGate.await()
        })
        vm.setInput("plan")
        advanceTimeBy(251)
        runCurrent()
        assertEquals(listOf(SearchMode.Keyword, SearchMode.Semantic), modes)
        val first = vm.state.value.view(projects, null, true)
        assertFalse(first.loading)
        assertTrue(first.semanticPending)
        assertEquals(listOf("c1", "a", "b"), first.rows.map { it.id })
        vm.setActive(2)
        semanticGate.complete(SearchResponse("plan", notes = listOf(note("b"), note("c"))))
        runCurrent()
        val merged = vm.state.value.view(projects, null, true)
        assertFalse(merged.semanticPending)
        assertEquals(listOf("c1", "a", "b", "c"), merged.rows.map { it.id })
        assertEquals(2, vm.state.value.active)
    }

    @Test
    fun `asks for semantic notes only when notes are not full, the query has 2+ characters and pages are searched`() = runTest {
        val modes = mutableListOf<Pair<String, SearchMode>>()
        val vm = SearchViewModel(backgroundScope, { q, _, _, _, m ->
            modes += q to m
            if (q == "full") SearchResponse(q, notes = (1..15).map { note("n$it") }) else SearchResponse(q)
        })
        vm.setInput("a")
        advanceTimeBy(251)
        runCurrent()
        vm.setInput("full")
        advanceTimeBy(251)
        runCurrent()
        vm.setScope(SearchScope.Chats)
        vm.setInput("plan")
        advanceTimeBy(251)
        runCurrent()
        assertEquals(listOf("a" to SearchMode.Keyword, "full" to SearchMode.Keyword, "plan" to SearchMode.Keyword), modes)
        assertFalse(vm.state.value.view(projects, null, true).semanticPending)
    }

    @Test
    fun `keeps the keyword results when the semantic search fails, and drops a late semantic answer for an old query`() = runTest {
        val gates = mutableMapOf<String, CompletableDeferred<SearchResponse>>()
        val vm = SearchViewModel(backgroundScope, { q, _, _, _, m ->
            if (m == SearchMode.Keyword) SearchResponse(q, notes = listOf(note("k-$q"))) else gates.getOrPut(q) { CompletableDeferred() }.await()
        })
        vm.setInput("plan")
        advanceTimeBy(251)
        runCurrent()
        gates["plan"]!!.completeExceptionally(IOException("down"))
        runCurrent()
        val failedSemantic = vm.state.value.view(projects, null, true)
        assertFalse(failedSemantic.failed)
        assertFalse(failedSemantic.semanticPending)
        assertEquals(listOf("k-plan"), failedSemantic.rows.map { it.id })

        vm.setInput("tree")
        advanceTimeBy(251)
        runCurrent()
        vm.setInput("treehouse")
        // "tree" 的语义检索被取消；即使晚到也不会写回。
        gates["tree"]!!.complete(SearchResponse("tree", notes = listOf(note("late"))))
        advanceTimeBy(251)
        runCurrent()
        gates["treehouse"]!!.complete(SearchResponse("treehouse", notes = listOf(note("s"))))
        runCurrent()
        assertEquals(listOf("k-treehouse", "s"), vm.state.value.view(projects, null, true).rows.map { it.id })
    }

    @Test
    fun `while only semantic notes are pending and there are no rows yet, the view is not empty`() = runTest {
        val gate = CompletableDeferred<SearchResponse>()
        val vm = SearchViewModel(backgroundScope, { q, _, _, _, m -> if (m == SearchMode.Keyword) SearchResponse(q) else gate.await() })
        vm.setInput("plan")
        advanceTimeBy(251)
        runCurrent()
        val pending = vm.state.value.view(projects, null, false)
        assertTrue(pending.semanticPending)
        assertTrue(pending.rows.isEmpty())
        gate.complete(SearchResponse("plan", notes = listOf(note("s"))))
        runCurrent()
        assertEquals(listOf("s"), vm.state.value.view(projects, null, false).rows.map { it.id })
    }
}
