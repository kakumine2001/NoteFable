package com.kakumine.notefable.ui

import com.kakumine.notefable.R
import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.MAX_PROJECT_FILES
import com.kakumine.notefable.data.SystemText
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import java.io.File
import java.io.IOException

class SidebarErrorTest {
    private val systemText: SystemText by lazy {
        val asset = File("src/main/assets/system-text.json")
        SystemText.parse(asset.readText())
    }

    @Test
    fun `re-localizes server detail across languages without losing original detail`() {
        val detailEn = "One or more of the selected pages could not be found."
        val error = SidebarError(detail = detailEn, fallback = R.string.sb_err_save_project_settings)

        val enText = resolveSidebarErrorText(error, systemText.translator("en")::localize) { _, _ -> "fallback-en" }
        val jaText = resolveSidebarErrorText(error, systemText.translator("ja")::localize) { _, _ -> "fallback-ja" }
        val arText = resolveSidebarErrorText(error, systemText.translator("ar")::localize) { _, _ -> "fallback-ar" }

        assertEquals(detailEn, enText)
        assertNotEquals(detailEn, jaText)
        assertNotEquals(detailEn, arText)
        assertEquals(systemText.translator("ja").localize(detailEn), jaText)
        assertEquals(systemText.translator("ar").localize(detailEn), arText)
    }

    @Test
    fun `falls back to resource id and re-resolves when language changes`() {
        val error = SidebarError(detail = null, fallback = R.string.sb_err_save_project_settings)
        val stringsByLocale = mapOf(
            "en" to mapOf(R.string.sb_err_save_project_settings to "Could not save the project settings. Please try again."),
            "ja" to mapOf(R.string.sb_err_save_project_settings to "プロジェクト設定を保存できませんでした。もう一度お試しください。"),
        )

        val enText = resolveSidebarErrorText(error, systemText.translator("en")::localize) { id, _ ->
            stringsByLocale.getValue("en").getValue(id)
        }
        val jaText = resolveSidebarErrorText(error, systemText.translator("ja")::localize) { id, _ ->
            stringsByLocale.getValue("ja").getValue(id)
        }

        assertEquals("Could not save the project settings. Please try again.", enText)
        assertEquals("プロジェクト設定を保存できませんでした。もう一度お試しください。", jaText)
    }

    @Test
    fun `treats blank detail as absent and forwards fallback format args`() {
        val error = SidebarError(
            detail = "   ",
            fallback = R.string.sb_project_files_limit,
            fallbackArgs = listOf(MAX_PROJECT_FILES),
        )

        val enText = resolveSidebarErrorText(error, systemText.translator("en")::localize) { id, args ->
            assertEquals(R.string.sb_project_files_limit, id)
            assertEquals(listOf(MAX_PROJECT_FILES), args)
            "Up to ${args[0]} files per project."
        }
        val jaText = resolveSidebarErrorText(error, systemText.translator("ja")::localize) { id, args ->
            assertEquals(R.string.sb_project_files_limit, id)
            assertEquals(listOf(MAX_PROJECT_FILES), args)
            "1つのプロジェクトに最大${args[0]}件のファイルを追加できます。"
        }

        assertEquals("Up to $MAX_PROJECT_FILES files per project.", enText)
        assertEquals("1つのプロジェクトに最大${MAX_PROJECT_FILES}件のファイルを追加できます。", jaText)
    }

    @Test
    fun `SidebarError of keeps ApiException message and ignores non-ApiException`() {
        val apiErr = SidebarError.of(ApiException(404, "Project not found."), R.string.sb_err_save_project_settings)
        assertEquals("Project not found.", apiErr.detail)
        assertEquals(R.string.sb_err_save_project_settings, apiErr.fallback)

        val blankApiErr = SidebarError.of(ApiException(500, "  "), R.string.sb_err_save_project_settings)
        assertEquals(null, blankApiErr.detail)

        val ioErr = SidebarError.of(IOException("timeout"), R.string.sb_err_save_project_settings)
        assertEquals(null, ioErr.detail)
    }
}
