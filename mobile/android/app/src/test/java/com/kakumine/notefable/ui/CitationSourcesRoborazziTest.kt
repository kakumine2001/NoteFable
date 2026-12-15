package com.kakumine.notefable.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.dp
import coil3.ImageLoader
import coil3.asImage
import coil3.decode.DataSource
import coil3.fetch.Fetcher
import coil3.fetch.ImageFetchResult
import coil3.request.Options
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatCitations
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.IOException
import kotlin.math.abs

/**
 * 回答末尾の検索出典（Option A）の実画面テスト：
 * 閉じた状態（コピー・その他と同じ行の末尾に常時表示のコンパクトボタン + 重なり円形ファビコン最大 3 サイト）と、
 * タップで開くネイティブ Material 3 ボトムシート（タイトル・ホスト一覧・安全 URL タップ・重複 URL 排除・ダーク・大文字）を検証し、
 * `recordRoborazziDebug` で実際のスクリーンショットを書き出す。
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w393dp-h852dp-xxhdpi")
class CitationSourcesRoborazziTest {
    @get:Rule val compose = createComposeRule()

    private val openedUrls = mutableListOf<String>()
    private var copiedText: String? = null

    private val sampleAnswer = """
        もっと具体的なエンジニアリングの工夫や社内の様子が知りたい場合は、**マルイユナイトの公式 note** や **紹介記事（Qiita）** も参考になるよ。

        - 開発体制や技術スタックの変遷
        - AI 活用とレビュー運用の工夫

        Sources:
        - [Qiita](<https://qiita.com/>)
        - [CodeZine](<https://codezine.jp/>)
        - [AI時代に始める大企業での内製開発](<https://note.com/marui_unite/n/nbca5a4604840>)
        - [AI時代に始める大企業での内製開発（重複）](<https://note.com/marui_unite/n/nbca5a4604840>)
        - [marui-unite.co.jp](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ_marui>)
        - [AIが書けるからこそ、書かせない](<https://note.com/marui_unite/n/n72923614f536>)
        - [ローカル検証メモ](<http://192.168.1.10/notes>)
    """.trimIndent()

    /** 実ネットワークへ一切出ずに、テスト用アイコン・頭文字フォールバック・地球フォールバックをすべて再現するテスト用ローダー。 */
    private fun testFaviconLoader(): ImageLoader {
        val app = RuntimeEnvironment.getApplication()
        val badges = mapOf(
            ChatCitations.faviconUrl("qiita.com") to (0xFF55C500.toInt() to "Q"),
            ChatCitations.faviconUrl("codezine.jp") to (0xFF1D4ED8.toInt() to "C"),
            ChatCitations.faviconUrl("note.com") to (0xFF18181B.toInt() to "n"),
        )
        return ImageLoader.Builder(app)
            .components {
                add(
                    Fetcher.Factory<Any> { data, _: Options, _ ->
                        val url = data.toString()
                        val spec = badges[url]
                        Fetcher {
                            if (spec == null) throw IOException("offline test fallback for $url")
                            val bmp = makeBadgeBitmap(spec.first, spec.second)
                            ImageFetchResult(bmp.asImage(), isSampled = false, dataSource = DataSource.MEMORY)
                        }
                    },
                )
            }
            .diskCache(null)
            .build()
    }

    private fun makeBadgeBitmap(bgColor: Int, letter: String): Bitmap {
        val bmp = Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = bgColor }
        canvas.drawRect(RectF(0f, 0f, 64f, 64f), fill)
        val text = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = 0xFFFFFFFF.toInt()
            textSize = 36f
            textAlign = Paint.Align.CENTER
            isFakeBoldText = true
        }
        val baseline = 32f - (text.descent() + text.ascent()) / 2f
        canvas.drawText(letter, 32f, baseline, text)
        return bmp
    }

    private fun showAnswer(
        content: String = sampleAnswer,
        darkTheme: Boolean = false,
        savedPageId: String? = null,
        openNote: (String) -> Unit = {},
    ) {
        openedUrls.clear()
        copiedText = null
        val loader = testFaviconLoader()
        val uriHandler = object : UriHandler {
            override fun openUri(uri: String) {
                openedUrls += uri
            }
        }
        val clipboard = object : Clipboard {
            override suspend fun getClipEntry(): ClipEntry? = null
            override suspend fun setClipEntry(clipEntry: ClipEntry?) {
                copiedText = clipEntry?.clipData?.getItemAt(0)?.text?.toString()
            }
            override val nativeClipboard: android.content.ClipboardManager
                get() = error("unused")
        }
        compose.setContent {
            CompositionLocalProvider(
                LocalFaviconImageLoader provides loader,
                LocalAnswerSessionId provides "s1",
                LocalOpenNote provides openNote,
                LocalUriHandler provides uriHandler,
                LocalClipboard provides clipboard,
            ) {
                NoteFableTheme(darkTheme = darkTheme) {
                    Column(
                        Modifier
                            .fillMaxSize()
                            .background(Sm.Background)
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 20.dp, vertical = 24.dp),
                    ) {
                        AssistantTurn(
                            message = UiMessage(
                                id = "m1",
                                role = MessageRole.Assistant,
                                content = content,
                                savedPageId = savedPageId,
                                modelId = "gpt-5.4",
                            ),
                            modelLabel = "GPT-5.4",
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun shotRoot(name: String) =
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/citations-$name.png")

    private fun shotDialog(name: String) =
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/citations-$name.png")

    @Test
    fun `closed and open citations in light mode align on action row and open safe urls`() {
        val app = RuntimeEnvironment.getApplication()
        val sourcesLabel = app.getString(R.string.chat_sources)
        showAnswer(darkTheme = false)

        // 末尾の Sources: ブロックは本文 Markdown から除かれ、重複 URL を除いた 6 件のコンパクトボタンが常時表示される。
        compose.onAllNodesWithText("Sources:", substring = true).assertCountEquals(0)
        val buttonLabel = "$sourcesLabel 6"
        val sourcesButton = compose.onNodeWithContentDescription(buttonLabel).assertIsDisplayed()
        val copyButton = compose.onNodeWithContentDescription(app.getString(R.string.copy)).assertIsDisplayed()
        val moreButton = compose.onNodeWithContentDescription(app.getString(R.string.answer_more_options)).assertIsDisplayed()

        // コピー・その他と同じ行の末尾端にあることを確認。
        val copyBounds = copyButton.fetchSemanticsNode().boundsInRoot
        val saveBounds = compose.onNodeWithContentDescription(app.getString(R.string.answer_save_to_page))
            .assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val moreBounds = moreButton.fetchSemanticsNode().boundsInRoot
        assertTrue(saveBounds.left >= copyBounds.right && saveBounds.right <= moreBounds.left)
        val sourcesBounds = sourcesButton.fetchSemanticsNode().boundsInRoot
        assertTrue("Sources button should be on same row as Copy", abs(copyBounds.center.y - sourcesBounds.center.y) < 12f)
        assertTrue("Sources button should sit to the trailing side of More", sourcesBounds.left > moreBounds.right)

        shotRoot("closed-light")

        // コピーは生本文（末尾の Sources: ブロックを含む）をそのまま保持する。
        copyButton.performClick()
        compose.waitForIdle()
        assertEquals(sampleAnswer, copiedText)

        // タップしてネイティブ Material ボトムシートを開く。
        sourcesButton.performClick()
        compose.waitForIdle()

        compose.onNodeWithText("AI時代に始める大企業での内製開発").assertIsDisplayed()
        compose.onNodeWithText("marui-unite.co.jp").assertIsDisplayed()
        compose.onAllNodesWithText("AI時代に始める大企業での内製開発（重複）").assertCountEquals(0)
        compose.onNodeWithText("192.168.1.10").assertIsDisplayed()

        shotDialog("open-light")

        // 安全な http(s) 行をタップすると元の URL（Google リダイレクト含む）が開かれる。
        compose.onNodeWithText("Qiita").performClick()
        compose.onNodeWithText("marui-unite.co.jp").performClick()
        assertEquals(
            listOf(
                "https://qiita.com/",
                "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ_marui",
            ),
            openedUrls,
        )
    }

    @Test
    fun `closed and open citations render cleanly in dark mode`() {
        val app = RuntimeEnvironment.getApplication()
        val buttonLabel = "${app.getString(R.string.chat_sources)} 6"
        showAnswer(darkTheme = true)

        val sourcesButton = compose.onNodeWithContentDescription(buttonLabel).assertIsDisplayed()
        shotRoot("closed-dark")

        sourcesButton.performClick()
        compose.waitForIdle()
        compose.onNodeWithText("CodeZine").assertIsDisplayed()
        shotDialog("open-dark")
    }

    @Test
    @Config(qualifiers = "w320dp-h640dp-xhdpi", fontScale = 2f)
    fun `large type keeps closed button and open bottom sheet readable without clipping`() {
        val app = RuntimeEnvironment.getApplication()
        val buttonLabel = "${app.getString(R.string.chat_sources)} 6"
        showAnswer(darkTheme = false)

        val sourcesButton = compose.onNodeWithContentDescription(buttonLabel).performScrollTo().assertIsDisplayed()
        compose.waitForIdle()
        val rootWidth = compose.onRoot().fetchSemanticsNode().size.width
        val sourcesBounds = sourcesButton.fetchSemanticsNode().boundsInRoot
        assertTrue("Sources button stays within viewport width", sourcesBounds.right <= rootWidth + 1f)
        shotRoot("closed-large")

        sourcesButton.performClick()
        compose.waitForIdle()
        compose.onNodeWithText("AI時代に始める大企業での内製開発").assertIsDisplayed()
        shotDialog("open-large")
    }

    @Test
    fun `saved answer opens its page from the row and the menu keeps other actions only`() {
        val app = RuntimeEnvironment.getApplication()
        val opened = mutableListOf<String>()
        showAnswer(savedPageId = "page-one", openNote = { opened.add(it) })
        compose.onAllNodesWithContentDescription(app.getString(R.string.answer_save_to_page)).assertCountEquals(0)
        val open = compose.onNodeWithContentDescription(app.getString(R.string.answer_open_saved_page)).assertIsDisplayed()
        assertTrue(opened.isEmpty())
        shotRoot("saved")
        open.performClick()
        assertEquals(listOf("page-one"), opened)
        compose.onNodeWithContentDescription(app.getString(R.string.answer_more_options)).performClick()
        compose.onNodeWithText(app.getString(R.string.answer_download_conversation)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.report_answer)).assertIsDisplayed()
        compose.onAllNodesWithText(app.getString(R.string.answer_open_saved_page)).assertCountEquals(0)
        compose.onAllNodesWithText(app.getString(R.string.answer_saved_to_page)).assertCountEquals(0)
    }

    @Test
    fun `normal markdown with plain Sources list stays untouched without sources button`() {
        val app = RuntimeEnvironment.getApplication()
        val sourcesLabel = app.getString(R.string.chat_sources)
        val normalMarkdown = "通常の回答です。\n\nSources:\n- [Qiita](https://qiita.com/)"
        showAnswer(content = normalMarkdown)

        compose.onAllNodesWithContentDescription("$sourcesLabel ", substring = true).assertCountEquals(0)
        compose.onNodeWithText("Sources:", substring = true).assertIsDisplayed()
    }
}
