package com.kakumine.notefable.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReasoningSliderTest {
    private val allEfforts = listOf("none", "low", "medium", "high", "xhigh", "max")

    @Test
    fun spreadsEffortsAcrossFullRange() {
        val six = reasoningSliderPositions(allEfforts)
        assertEquals(listOf(0f, 20f, 40f, 60f, 80f, 100f), allEfforts.map { six.getValue(it) })

        val deepSeek = listOf("low", "high", "max")
        val three = reasoningSliderPositions(deepSeek)
        assertEquals(listOf(0f, 50f, 100f), deepSeek.map { three.getValue(it) })
        assertEquals("low", snapReasoningEffort(20f, deepSeek, three))
        assertEquals("max", snapReasoningEffort(80f, deepSeek, three))
    }

    @Test
    fun mapsPointerCoordinateToThumbCenterTravelRange() {
        assertEquals(0f, sliderPositionFromX(15f, 230f, 30f), 0.001f)
        assertEquals(50f, sliderPositionFromX(115f, 230f, 30f), 0.001f)
        assertEquals(100f, sliderPositionFromX(215f, 230f, 30f), 0.001f)
        assertEquals(0f, sliderPositionFromX(-20f, 230f, 30f), 0.001f)
        assertEquals(100f, sliderPositionFromX(300f, 230f, 30f), 0.001f)
        assertEquals(0f, sliderPositionFromX(10f, 20f, 30f), 0.001f)
    }

    @Test
    fun snapsToNearestAndResolvesTiesDownward() {
        val positions = reasoningSliderPositions(allEfforts)
        assertEquals("none", snapReasoningEffort(0f, allEfforts, positions))
        assertEquals("none", snapReasoningEffort(10f, allEfforts, positions))
        assertEquals("low", snapReasoningEffort(11f, allEfforts, positions))
        assertEquals("medium", snapReasoningEffort(40f, allEfforts, positions))
        assertEquals("max", snapReasoningEffort(100f, allEfforts, positions))
        assertNull(snapReasoningEffort(50f, emptyList()))
    }

    @Test
    fun stepsWithinBounds() {
        assertEquals("high", stepReasoningEffort("medium", allEfforts, +1))
        assertEquals("low", stepReasoningEffort("medium", allEfforts, -1))
        assertEquals("none", stepReasoningEffort("none", allEfforts, -1))
        assertEquals("max", stepReasoningEffort("max", allEfforts, +1))
        assertNull(stepReasoningEffort("low", emptyList(), +1))
    }
}
