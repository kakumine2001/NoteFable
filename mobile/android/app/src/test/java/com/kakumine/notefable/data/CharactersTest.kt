package com.kakumine.notefable.data

import com.kakumine.notefable.ui.ChatUiState
import com.kakumine.notefable.ui.MessageRole
import com.kakumine.notefable.ui.UiMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CharactersTest {
    @Test
    fun `all 7 round-1 characters are registered with D Quill as the default and contrast-fixed`() {
        assertEquals(
            listOf("quill", "foldie", "piko", "velo", "sora", "loop", "orbit"),
            CharacterId.entries.map { it.id },
        )
        assertEquals(CharacterId.Quill, CharacterId.Default)
        assertEquals(listOf(CharacterId.Quill), CharacterId.entries.filter { it.isDefault })

        val quill = CharacterCatalog.spec(CharacterId.Quill)
        val bodyFill = quill.bodyPaths.first().fillArgb
        // Contrast fix: Quill body fill is warm vellum (not cream 0xFFF7F6F2 or white 0xFFFFFFFF) and contour >= 8f.
        assertNotEquals(0xFFF7F6F2L, bodyFill)
        assertNotEquals(0xFFFFFFFFL, bodyFill)
        val contour = quill.bodyPaths.first { it.strokeArgb == 0xFF0F172AL }
        assertTrue(contour.strokeWidth >= 8f)

        for (id in CharacterId.entries) {
            val spec = CharacterCatalog.spec(id)
            assertTrue(spec.bodyPaths.isNotEmpty())
            assertTrue(spec.eyes.size >= 2)
            assertTrue(spec.motion.floatDurationMs >= 3000)
            for (state in CharacterState.entries) {
                val pose = CharacterCatalog.pose(id, state)
                assertTrue(pose.bodyScale.isFinite())
                assertTrue(pose.eyeScaleY.isFinite())
            }
            assertTrue(CharacterCatalog.pose(id, CharacterState.Typing).gazeY > 0f)
            assertTrue(CharacterCatalog.pose(id, CharacterState.Thinking).gazeX > 0f)
            assertTrue(CharacterCatalog.pose(id, CharacterState.Error).bodyOffsetY > 0f)
        }
    }

    @Test
    fun `state machine enforces priority Hidden gt Error gt Responding gt Thinking gt Completed gt Typing gt Idle`() {
        assertEquals(CharacterState.Idle, resolveCharacterState())
        assertEquals(CharacterState.Typing, resolveCharacterState(isTyping = true))
        assertEquals(CharacterState.Completed, resolveCharacterState(isTyping = true, isCompleted = true))
        assertEquals(CharacterState.Thinking, resolveCharacterState(isTyping = true, isCompleted = true, isThinking = true))
        assertEquals(CharacterState.Responding, resolveCharacterState(isTyping = true, isThinking = true, isResponding = true))
        assertEquals(
            CharacterState.Error,
            resolveCharacterState(hasError = true, isResponding = true, isThinking = true, isCompleted = true, isTyping = true),
        )
        assertEquals(
            CharacterState.Hidden,
            resolveCharacterState(hidden = true, hasError = true, isResponding = true, isThinking = true, isTyping = true),
        )
    }

    @Test
    fun `ChatUiState maps real chat turn events to character states and exits Thinking immediately on stop`() {
        val base = ChatUiState()
        assertEquals(CharacterState.Idle, base.heroCharacterState(isTyping = false))
        assertEquals(CharacterState.Typing, base.heroCharacterState(isTyping = true))

        // Waiting for first token -> Thinking
        val waiting = base.copy(
            sending = true,
            messages = listOf(
                UiMessage("u1", MessageRole.User, "Hi"),
                UiMessage("a1", MessageRole.Assistant, "", streaming = true),
            ),
        )
        assertEquals(CharacterState.Thinking, waiting.heroCharacterState(isTyping = true))
        assertEquals(CharacterState.Thinking, waiting.activeReplyCharacterState())

        // Streaming response -> Responding
        val streaming = waiting.copy(
            messages = listOf(
                UiMessage("u1", MessageRole.User, "Hi"),
                UiMessage("a1", MessageRole.Assistant, "Hello", streaming = true),
            ),
        )
        assertEquals(CharacterState.Responding, streaming.activeReplyCharacterState())

        // Stop requested -> exits Thinking/Responding immediately without lingering
        val stopping = waiting.copy(stopping = true)
        assertEquals(CharacterState.Idle, stopping.activeReplyCharacterState())
        assertEquals(CharacterState.Typing, stopping.heroCharacterState(isTyping = true))

        // Completed -> Completed then Idle
        val completed = base.copy(
            sending = false,
            characterOutcome = CharacterOutcome.Completed,
            messages = listOf(
                UiMessage("u1", MessageRole.User, "Hi"),
                UiMessage("a1", MessageRole.Assistant, "Done"),
            ),
        )
        assertEquals(CharacterState.Completed, completed.activeReplyCharacterState())

        // Error overrides Typing (e.g. 429 rejected draft restored to input)
        val errored = base.copy(sending = false, characterOutcome = CharacterOutcome.Error)
        assertEquals(CharacterState.Error, errored.heroCharacterState(isTyping = true))
        assertEquals(CharacterState.Hidden, errored.heroCharacterState(isTyping = true, hidden = true))
    }

    @Test
    fun `all nine static frames are distinct and bursts stop at rest`() {
        for (id in CharacterId.entries) {
            val visible = CharacterState.entries.filter { it != CharacterState.Hidden }
            assertEquals(9, visible.map { CharacterCatalog.pose(id, it) }.toSet().size)
            for (state in visible) {
                val frame = characterFrame(id, state)
                assertEquals(state.hasProps, frame.parts.isNotEmpty())
                assertTrue(frame.parts.all { it.name in CharacterProps.paths })
                state.burstMs?.let {
                    for (time in listOf(it / 1000f, 4.9f)) {
                        val end = characterFrame(id, state, time)
                        assertTrue(end.parts.all { part -> part.opacity == 0f })
                        assertTrue(end.bodyX == 0f && end.pose.bodyOffsetY == 0f && end.pose.bodyTiltDeg == 0f)
                    }
                }
            }
            assertEquals(240f, characterFrame(id, CharacterState.Drafting).parts.first().x)
            assertEquals(1f, characterFrame(id, CharacterState.Completed).joy)
        }
    }

    @Test
    fun `last running step overrides output and only active transitions dwell`() {
        val web = ActivityStep.Web("a", false)
        val read = ActivityStep.Tool("b", false, "read_note")
        assertEquals(CharacterActivityState.Searching, deriveRunningCharacterActivity(listOf(web)))
        assertEquals(CharacterActivityState.Reading, deriveRunningCharacterActivity(listOf(web, read, ActivityStep.Web("c", true))))
        for (name in listOf("propose_note_create", "finish_page_draft")) {
            val message = UiMessage("a", MessageRole.Assistant, "Text", activity = listOf(web, read, ActivityStep.Tool("d", false, name)))
            val state = ChatUiState(sending = true, messages = listOf(message))
            assertEquals(CharacterState.Drafting, state.activeReplyCharacterState())
            assertEquals(CharacterState.Idle, state.copy(stopping = true).activeReplyCharacterState())
        }
        assertEquals(250L, characterDwellMs(CharacterState.Thinking, CharacterState.Reading, 70))
        for (state in CharacterState.entries.filterNot { it.active }) {
            assertEquals(0L, characterDwellMs(CharacterState.Reading, state, 10))
            assertEquals(0L, characterDwellMs(state, CharacterState.Reading, 10))
        }
    }

    @Test
    fun `pure image headers stay hidden with reasoning but return for text or failure`() {
        val image = UiMessage("a", MessageRole.Assistant, "", generatingImage = true)
        assertTrue(image.hideAssistantHeader(""))
        assertTrue(image.copy(generatingImage = false).hideAssistantHeader(" "))
        assertTrue(!image.hideAssistantHeader("Text"))
        assertTrue(image.copy(activity = listOf(ActivityStep.Thought("a", "Wait"))).hideAssistantHeader(""))
        assertTrue(image.copy(content = "Text").drawingImage)
        assertTrue(!image.copy(errorDetail = "Failed").hideAssistantHeader(""))
    }

    @Test
    fun `postcard has a composed still frame and a continuous live cycle`() {
        val still = postcardPose(null)
        assertEquals(0.681f, still.u)
        assertEquals(0f, still.intro)
        assertTrue(!still.hills)
        assertEquals(0.05f, postcardPose(0f).u)
        assertTrue(postcardPose(8.6f).hills)
        val from = characterFrame(CharacterId.Loop, CharacterState.Searching, 0.8f)
        val to = characterFrame(CharacterId.Loop, CharacterState.Reading, 0.4f)
        assertEquals(from.pose, to.blendFrom(from, 0).pose)
        assertEquals(to, to.blendFrom(from, 140))
    }

    @Test
    fun restingPencilOnlyAppliesInIdleWithoutAlteringActiveStates() {
        for (id in CharacterId.entries) {
            val idlePencil = characterFrame(id, CharacterState.Idle, restingPencil = true)
            assertEquals(listOf("pencil"), idlePencil.parts.map { it.name })
            assertTrue(characterFrame(id, CharacterState.Idle).parts.isEmpty())
            for (state in CharacterState.entries) {
                if (state == CharacterState.Idle) continue
                assertEquals(characterFrame(id, state, 0.5f), characterFrame(id, state, 0.5f, restingPencil = true))
            }
        }
    }
}
