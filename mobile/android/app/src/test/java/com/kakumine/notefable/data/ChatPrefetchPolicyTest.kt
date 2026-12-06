package com.kakumine.notefable.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatPrefetchPolicyTest {
    private fun session(
        id: String,
        pinned: Boolean = false,
        position: Int = 0,
        projectId: String? = null,
        updatedAt: String = "2026-12-01T00:00:00Z",
    ) = SessionSummary(id = id, title = id, pinned = pinned, position = position, projectId = projectId, updatedAt = updatedAt)

    @Test
    fun `orders sessions like the sidebar pinned first then position then recency`() {
        val list = listOf(
            session("old", updatedAt = "2026-12-01T01:00:00Z"),
            session("newest", updatedAt = "2026-12-03T01:00:00Z"),
            session("pinned-late", pinned = true, position = 1, updatedAt = "2026-12-04T01:00:00Z"),
            session("pinned-first", pinned = true, position = 0, updatedAt = "2026-12-01T01:00:00Z"),
            session("mid", updatedAt = "2026-12-02T01:00:00Z"),
        )
        assertEquals(
            listOf("pinned-first", "pinned-late", "newest", "mid", "old"),
            orderSessionsForPrefetch(list).map { it.id },
        )
    }

    @Test
    fun `matches sidebar visible chat list pinned rows then loose rows excluding chats in known projects`() {
        val knownProjects = setOf("proj-a")
        val list = listOf(
            session("in-proj-1", projectId = "proj-a", updatedAt = "2026-12-09T00:00:00Z"),
            session("in-proj-2", projectId = "proj-a", updatedAt = "2026-12-08T00:00:00Z"),
            session("pinned-in-proj", pinned = true, projectId = "proj-a", updatedAt = "2026-12-01T00:00:00Z"),
            session("loose-1", updatedAt = "2026-12-05T00:00:00Z"),
            session("orphan-proj", projectId = "deleted-proj", updatedAt = "2026-12-04T00:00:00Z"),
            session("loose-2", updatedAt = "2026-12-03T00:00:00Z"),
        )

        assertFalse(isSidebarVisibleSession(list[0], knownProjects))
        assertTrue(isSidebarVisibleSession(list[2], knownProjects))
        assertTrue(isSidebarVisibleSession(list[4], knownProjects))
        assertFalse(isSidebarVisibleSession(list[4], null))

        assertEquals(
            listOf("pinned-in-proj", "loose-1", "orphan-proj"),
            selectIdleChatPrefetchIds(list, null, emptySet(), emptySet(), emptySet(), knownProjectIds = knownProjects),
        )
        assertEquals(
            listOf("pinned-in-proj", "loose-1", "loose-2"),
            selectIdleChatPrefetchIds(list, null, emptySet(), emptySet(), emptySet(), knownProjectIds = null),
        )
    }

    @Test
    fun `selects only from the top 3 deduplicated sessions and skips cached active busy and inflight`() {
        val list = listOf(
            session("s1", updatedAt = "2026-12-05T00:00:00Z"),
            session("s1", updatedAt = "2026-12-05T00:00:00Z"),
            session("s2", updatedAt = "2026-12-04T00:00:00Z"),
            session("s3", updatedAt = "2026-12-03T00:00:00Z"),
            session("s4", updatedAt = "2026-12-02T00:00:00Z"),
        )

        assertEquals(
            listOf("s1", "s2", "s3"),
            selectIdleChatPrefetchIds(list, null, emptySet(), emptySet(), emptySet()),
        )

        // s1 cached, s3 active -> only s2; s4 is outside the top 3 window.
        assertEquals(
            listOf("s2"),
            selectIdleChatPrefetchIds(list, "s3", setOf("s1"), emptySet(), emptySet()),
        )

        // s1 busy, s2 inflight -> only s3.
        assertEquals(
            listOf("s3"),
            selectIdleChatPrefetchIds(list, null, emptySet(), setOf("s1"), setOf("s2")),
        )
    }

    @Test
    fun `start guard checks list membership and active cached busy inflight flags`() {
        val inList = setOf("s1", "s2")
        assertTrue(canStartChatPrefetch("s1", inList, null, emptySet(), emptySet(), emptySet()))
        assertFalse(canStartChatPrefetch("", inList, null, emptySet(), emptySet(), emptySet()))
        assertFalse(canStartChatPrefetch("missing", inList, null, emptySet(), emptySet(), emptySet()))
        assertFalse(canStartChatPrefetch("s1", inList, "s1", emptySet(), emptySet(), emptySet()))
        assertFalse(canStartChatPrefetch("s1", inList, null, setOf("s1"), emptySet(), emptySet()))
        assertFalse(canStartChatPrefetch("s1", inList, null, emptySet(), setOf("s1"), emptySet()))
        assertFalse(canStartChatPrefetch("s1", inList, null, emptySet(), emptySet(), setOf("s1")))
    }

    @Test
    fun `write guard requires matching epoch session in list no cache entry not busy and not active`() {
        val inList = setOf("s1", "s2")
        assertTrue(
            canCommitChatPrefetch(
                sessionId = "s1",
                startedEpoch = 1L,
                currentEpoch = 1L,
                sessionIdsInList = inList,
                activeSessionId = null,
                hasCacheEntry = false,
                isBusy = false,
            ),
        )
        assertFalse(canCommitChatPrefetch("s1", 1L, 2L, inList, null, false, false))
        assertFalse(canCommitChatPrefetch("s1", 1L, 1L, setOf("s2"), null, false, false))
        assertFalse(canCommitChatPrefetch("s1", 1L, 1L, inList, null, true, false))
        assertFalse(canCommitChatPrefetch("s1", 1L, 1L, inList, null, false, true))
        assertFalse(canCommitChatPrefetch("s1", 1L, 1L, inList, "s1", false, false))
    }

    @Test
    fun `network policy allows prefetch only when online and data saver is off`() {
        assertTrue(allowsChatPrefetchOnNetwork(online = true, dataSaverEnabled = false))
        assertFalse(allowsChatPrefetchOnNetwork(online = false, dataSaverEnabled = false))
        assertFalse(allowsChatPrefetchOnNetwork(online = true, dataSaverEnabled = true))
        assertFalse(allowsChatPrefetchOnNetwork(online = false, dataSaverEnabled = true))
    }
}
