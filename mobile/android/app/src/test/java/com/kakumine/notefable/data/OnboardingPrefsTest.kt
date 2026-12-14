package com.kakumine.notefable.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OnboardingPrefsTest {
    private fun resolve(
        alreadySeen: Boolean = false,
        sessionsLoaded: Boolean = true,
        sessionsError: Boolean = false,
        sessionCount: Int = 0,
        notesLoaded: Boolean = true,
        notesError: Boolean = false,
        pageCount: Int = 0,
        hasActiveSession: Boolean = false,
        hasOpenNote: Boolean = false,
        hasDraft: Boolean = false,
        hasOpenOverlay: Boolean = false,
        hasPendingShare: Boolean = false,
    ) = resolveOnboardingAutoAction(
        alreadySeen, sessionsLoaded, sessionsError, sessionCount, notesLoaded, notesError, pageCount,
        hasActiveSession, hasOpenNote, hasDraft, hasOpenOverlay, hasPendingShare,
    )

    @Test
    fun seenPersistsAcrossInstancesAndAlwaysSkips() {
        var stored = false
        fun prefs() = OnboardingPrefs(read = { stored }, write = { stored = true })
        val initial = prefs()
        assertFalse(initial.seen)
        initial.markSeen()
        assertTrue(prefs().seen)
        assertEquals(OnboardingAutoAction.Skip, resolve(alreadySeen = prefs().seen, sessionsLoaded = false))
        assertEquals(OnboardingAutoAction.Skip, resolve(alreadySeen = true, pageCount = 1))
    }

    @Test
    fun waitsForBothListsEvenWhenOneAlreadyHasContent() {
        assertEquals(OnboardingAutoAction.Wait, resolve(sessionsLoaded = false, pageCount = 1))
        assertEquals(OnboardingAutoAction.Wait, resolve(notesLoaded = false, sessionCount = 1))
        assertEquals(OnboardingAutoAction.Wait, resolve(sessionsError = true))
        assertEquals(OnboardingAutoAction.Wait, resolve(notesError = true))
    }

    @Test
    fun existingContentTakesPrecedenceOverTemporaryBlockers() {
        assertEquals(OnboardingAutoAction.MarkSeen, resolve(sessionCount = 1, hasActiveSession = true))
        assertEquals(OnboardingAutoAction.MarkSeen, resolve(pageCount = 1, hasOpenNote = true))
    }

    @Test
    fun leavesOngoingWorkAlone() {
        assertEquals(OnboardingAutoAction.Skip, resolve(hasActiveSession = true))
        assertEquals(OnboardingAutoAction.Skip, resolve(hasOpenNote = true))
        assertEquals(OnboardingAutoAction.Skip, resolve(hasDraft = true))
        assertEquals(OnboardingAutoAction.Skip, resolve(hasOpenOverlay = true))
        assertEquals(OnboardingAutoAction.Skip, resolve(hasPendingShare = true))
    }

    @Test
    fun emptyIdleWorkspaceShowsGuide() {
        assertEquals(OnboardingAutoAction.Show, resolve())
    }
}
