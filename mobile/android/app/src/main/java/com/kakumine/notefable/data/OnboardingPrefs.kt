package com.kakumine.notefable.data

import android.content.Context
import androidx.core.content.edit

const val ONBOARDING_STEP_COUNT = 3

/** Device-local across guests, sign-ins and sign-outs. A future guide can use a new key. */
class OnboardingPrefs(private val read: () -> Boolean, private val write: () -> Unit) {
    val seen: Boolean get() = read()

    fun markSeen() = write()

    companion object {
        private const val SEEN = "seen_v1"

        fun forDevice(context: Context): OnboardingPrefs {
            val prefs = context.getSharedPreferences("onboarding", Context.MODE_PRIVATE)
            return OnboardingPrefs(
                read = { prefs.getBoolean(SEEN, false) },
                write = { prefs.edit { putBoolean(SEEN, true) } },
            )
        }
    }
}

enum class OnboardingAutoAction { Wait, MarkSeen, Show, Skip }

fun resolveOnboardingAutoAction(
    alreadySeen: Boolean,
    sessionsLoaded: Boolean,
    sessionsError: Boolean,
    sessionCount: Int,
    notesLoaded: Boolean,
    notesError: Boolean,
    pageCount: Int,
    hasActiveSession: Boolean,
    hasOpenNote: Boolean,
    hasDraft: Boolean,
    hasOpenOverlay: Boolean,
    hasPendingShare: Boolean,
): OnboardingAutoAction = when {
    alreadySeen -> OnboardingAutoAction.Skip
    !sessionsLoaded || sessionsError || !notesLoaded || notesError -> OnboardingAutoAction.Wait
    sessionCount > 0 || pageCount > 0 -> OnboardingAutoAction.MarkSeen
    hasActiveSession || hasOpenNote || hasDraft || hasOpenOverlay || hasPendingShare -> OnboardingAutoAction.Skip
    else -> OnboardingAutoAction.Show
}
