package com.kakumine.notefable.ui

import com.kakumine.notefable.data.AiGenerateFallback
import com.kakumine.notefable.data.AiGenerateTarget
import com.kakumine.notefable.data.EditCommand
import com.kakumine.notefable.data.EditMark
import com.kakumine.notefable.data.EmbedMessage
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.PptxImportTarget
import com.kakumine.notefable.data.SlidesWizardSource
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

internal fun aiGenerateCommand(script: String) =
    Json.parseToJsonElement(script.substringAfter("return e.aiGenerate(").substringBeforeLast(")===true?")).jsonObject

/** App → 网页编辑器的脚本（window.notefableEmbed.reveal，src/lib/native-bridge.ts）。 */
class NoteEmbedBridgeTest {
    @Test
    fun `reveal asks the open editor to jump to the hit`() {
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.reveal==='function')e.reveal(\"el_1-A\")})()",
            NoteEmbedBridge.revealScript("el_1-A"),
        )
        assertNotNull(NoteEmbedBridge.revealScript("a".repeat(120)))
    }

    @Test
    fun `ids the web would not accept are never sent`() {
        // 网页的 REVEAL_TARGET 是 /^[A-Za-z0-9_-]{1,120}$/：别的（空的、太长、带引号或空白、非 ASCII）都不发，也就不会拼出别的脚本。
        for (bad in listOf("", " ", "a b", "x'y", "\"); alert(1); (\"", "a/b", "日本", "a\nb", "a".repeat(121))) {
            assertNull(bad, NoteEmbedBridge.revealScript(bad))
        }
    }

    @Test
    fun `only the first load of an editor carries the hit`() {
        val open = OpenNote("w", "Board", null, reveal = "el-1")
        assertEquals("el-1", loadReveal(open, generation = 0))
        assertNull(loadReveal(open, generation = 1))
        assertNull(loadReveal(open.copy(reveal = null), generation = 0))
    }

    @Test
    fun `openPageScript encodes valid page id and optional fields`() {
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.openPage==='function')return e.openPage({\"id\":\"page_1\"})===true;return false})()",
            NoteEmbedBridge.openPageScript("page_1"),
        )
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.openPage==='function')return e.openPage({\"id\":\"page_1\",\"reveal\":\"blk-2\",\"model\":\"gpt-5\",\"reasoning\":\"high\"})===true;return false})()",
            NoteEmbedBridge.openPageScript("page_1", reveal = "blk-2", model = " gpt-5 ", reasoning = "high"),
        )
        // 非法 reveal 会被忽略，不破坏脚本；非法 id 返回 null。
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.openPage==='function')return e.openPage({\"id\":\"page_1\"})===true;return false})()",
            NoteEmbedBridge.openPageScript("page_1", reveal = "bad reveal!"),
        )
        assertNull(NoteEmbedBridge.openPageScript(""))
        assertNull(NoteEmbedBridge.openPageScript("bad/id"))
    }

    @Test
    fun `prefetchScript lists valid pages with their kind`() {
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.prefetch!=='function')return 'unsupported';" +
                "e.prefetch({\"pages\":[{\"id\":\"p1\",\"kind\":\"note\"},{\"id\":\"w_2\",\"kind\":\"whiteboard\"}]});return 'done'})()",
            NoteEmbedBridge.prefetchScript(listOf("p1" to PageKind.Note, "bad id" to PageKind.Note, "w_2" to PageKind.Whiteboard)),
        )
        assertNull(NoteEmbedBridge.prefetchScript(emptyList()))
        assertNull(NoteEmbedBridge.prefetchScript(listOf("bad/id" to PageKind.Slides)))
    }

    @Test
    fun `pageTrashedScript filters valid ids and returns null when empty`() {
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.pageTrashed==='function')return e.pageTrashed([\"p1\",\"p_2\"])===true;return false})()",
            NoteEmbedBridge.pageTrashedScript(listOf("p1", "bad id", "p_2")),
        )
        assertNull(NoteEmbedBridge.pageTrashedScript(emptyList()))
        assertNull(NoteEmbedBridge.pageTrashedScript(listOf("bad/id")))
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.close==='function')return e.close()===true;return false})()",
            NoteEmbedBridge.CLOSE_SCRIPT,
        )
    }

    @Test
    fun `a cache wipe tells the open page to recheck its cache scope`() {
        // 和网页 src/lib/persistent-cache.ts 的 NATIVE_CACHE_SCOPE_EVENT 同名。
        assertEquals(
            "(function(){try{window.dispatchEvent(new Event('notefable:cache-scope'))}catch(e){}})()",
            NoteEmbedBridge.CACHE_SCOPE_CHANGED_SCRIPT,
        )
    }

    @Test
    fun `the slides wizard opens from a chat, a note or a new page`() {
        fun script(request: String) =
            "(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.slidesWizard!=='function')return 'unsupported';" +
                "return e.slidesWizard($request)===true?'open':'rejected'})()"
        assertEquals(
            script("""{"action":"open","source":{"type":"chat","sessionId":"s_1"},"model":"gpt-5","reasoning":"high"}"""),
            NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.Chat("s_1"), " gpt-5 ", "high"),
        )
        assertEquals(
            script("""{"action":"open","source":{"type":"note","pageId":"p-1"}}"""),
            NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.Note("p-1"), "", null),
        )
        assertEquals(script("""{"action":"open","source":{"type":"new"}}"""), NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.New()))
        assertEquals(
            script("""{"action":"open","source":{"type":"new","groupId":"g1"}}"""),
            NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.New(groupId = "g1")),
        )
        assertEquals(
            script("""{"action":"open","source":{"type":"new","parentId":"p1"}}"""),
            NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.New(parentId = "p1")),
        )
        // 网页不认的 id 不发。
        assertNull(NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.Chat("a b")))
        assertNull(NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.Note("")))
        assertNull(NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.New(groupId = "g/1")))
        assertNull(NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.New(parentId = "x'y")))
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.slidesWizard==='function')return e.slidesWizard({\"action\":\"back\"})===true;return false})()",
            NoteEmbedBridge.SLIDES_WIZARD_BACK_SCRIPT,
        )
    }

    @Test
    fun `opening the wizard keeps asking until the page is ready`() {
        // evaluateJavascript 的结果是 JSON。
        assertEquals(true, NoteEmbedBridge.slidesWizardAnswer("\"open\""))
        assertEquals(false, NoteEmbedBridge.slidesWizardAnswer("\"unsupported\""))
        assertEquals(false, NoteEmbedBridge.slidesWizardAnswer("\"rejected\""))
        assertNull(NoteEmbedBridge.slidesWizardAnswer("\"loading\""))
        assertNull(NoteEmbedBridge.slidesWizardAnswer("null"))
        assertNull(NoteEmbedBridge.slidesWizardAnswer(null))
    }

    @Test
    fun `wizard messages reach the app with or without an open editor`() {
        val closed = EmbedMessage.SlidesWizard(open = false, busy = true)
        val openPage = EmbedMessage.OpenPage("deck")
        val limit = EmbedMessage.UsageLimit("guest", "chat")
        val storage = EmbedMessage.StorageLimit("member", 10L, 20L)
        for (editor in listOf(null, "p1", SLIDES_WIZARD_EDITOR)) {
            assertEquals(EmbedRoute.Wizard, embedRoute(closed, editor))
            assertEquals(EmbedRoute.PagesChanged, embedRoute(EmbedMessage.PagesChanged, editor))
            assertEquals(EmbedRoute.SlidesJobs, embedRoute(EmbedMessage.SlidesJobs(setOf("p1")), editor))
        }
        // 全屏向导：打开幻灯片和上限交给向导，别的（上一个页面晚到的）丢掉。
        assertEquals(EmbedRoute.Wizard, embedRoute(openPage, SLIDES_WIZARD_EDITOR))
        assertEquals(EmbedRoute.Wizard, embedRoute(limit, SLIDES_WIZARD_EDITOR))
        assertEquals(EmbedRoute.Wizard, embedRoute(storage, SLIDES_WIZARD_EDITOR))
        assertEquals(EmbedRoute.Drop, embedRoute(EmbedMessage.SaveState("saved"), SLIDES_WIZARD_EDITOR))
        assertEquals(EmbedRoute.Drop, embedRoute(EmbedMessage.Ready("p1", "T", null), SLIDES_WIZARD_EDITOR))
        // 盖在编辑器上时和编辑器的消息一样处理；停靠中的丢掉。
        assertEquals(EmbedRoute.Editor, embedRoute(openPage, "p1"))
        assertEquals(EmbedRoute.Editor, embedRoute(limit, "p1"))
        assertEquals(EmbedRoute.Editor, embedRoute(storage, "p1"))
        assertEquals(EmbedRoute.Drop, embedRoute(openPage, null))
        assertEquals(EmbedRoute.Drop, embedRoute(limit, null))
        assertEquals(EmbedRoute.Drop, embedRoute(storage, null))
    }

    @Test
    fun `the canvas proposal preview opens in place only through a safe script and drops editor messages`() {
        val script = NoteEmbedBridge.proposalPreviewScript("prop_1")!!
        assertTrue(script.contains("""e.proposalPreview({"action":"open","id":"prop_1"})"""))
        assertTrue(script.contains("return 'loading'"))
        assertTrue(script.contains("return 'unsupported'"))
        // 网页不认的 id 不进脚本。
        for (bad in listOf("", "bad id", "a'b", "x\\\"y", "../p")) assertNull(NoteEmbedBridge.proposalPreviewScript(bad))
        assertEquals(true, NoteEmbedBridge.proposalPreviewAnswer("\"shown\""))
        assertEquals(false, NoteEmbedBridge.proposalPreviewAnswer("\"unsupported\""))
        assertEquals(false, NoteEmbedBridge.proposalPreviewAnswer("\"refused\""))
        assertNull(NoteEmbedBridge.proposalPreviewAnswer("\"loading\""))
        assertNull(NoteEmbedBridge.proposalPreviewAnswer("null"))
        assertNull(NoteEmbedBridge.proposalPreviewAnswer(null))

        // 预览借着常驻 WebView 时：页面和面板的消息都不交给编辑页，全局的照旧。
        assertEquals(EmbedRoute.Drop, embedRoute(EmbedMessage.OpenPage("deck"), PROPOSAL_PREVIEW_EDITOR))
        assertEquals(EmbedRoute.Drop, embedRoute(EmbedMessage.Ready("p1", "T", null), PROPOSAL_PREVIEW_EDITOR))
        assertEquals(EmbedRoute.Drop, embedRoute(EmbedMessage.UsageLimit("guest", "chat"), PROPOSAL_PREVIEW_EDITOR))
        assertEquals(EmbedRoute.PagesChanged, embedRoute(EmbedMessage.PagesChanged, PROPOSAL_PREVIEW_EDITOR))
        assertEquals(EmbedRoute.Wizard, embedRoute(EmbedMessage.SlidesWizard(open = false, busy = true), PROPOSAL_PREVIEW_EDITOR))
        assertTrue(PROPOSAL_PREVIEW_EDITOR in SCREEN_EDITORS)
        assertEquals(setOf(SLIDES_WIZARD_EDITOR, PPTX_IMPORT_EDITOR, AI_GENERATE_EDITOR, PROPOSAL_PREVIEW_EDITOR), SCREEN_EDITORS)
    }

    @Test
    fun `notes and slide decks both expose presentation in the page menu`() {
        assertTrue(supportsPresentation(PageKind.Note))
        assertTrue(supportsPresentation(PageKind.Slides))
        assertFalse(supportsPresentation(PageKind.Whiteboard))
    }

    @Test
    fun `pptx import parses messages, builds scripts, routes events and expands file chooser mime types`() {
        assertEquals(EmbedMessage.PptxImport(open = true), EmbedMessage.parse("""{"type":"pptxImport","state":"open"}"""))
        assertEquals(EmbedMessage.PptxImport(open = false), EmbedMessage.parse("""{"type":"pptxImport","state":"closed"}"""))
        assertNull(EmbedMessage.parse("""{"type":"pptxImport","state":"other"}"""))

        fun script(request: String) =
            "(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.pptxImport!=='function')return 'unsupported';" +
                "return e.pptxImport($request)===true?'open':'rejected'})()"
        assertEquals(script("""{"action":"open"}"""), NoteEmbedBridge.pptxImportOpenScript())
        assertEquals(script("""{"action":"open","groupId":"g_1"}"""), NoteEmbedBridge.pptxImportOpenScript(PptxImportTarget(groupId = "g_1")))
        assertEquals(script("""{"action":"open","parentId":"p-2"}"""), NoteEmbedBridge.pptxImportOpenScript(PptxImportTarget(parentId = "p-2")))
        assertNull(NoteEmbedBridge.pptxImportOpenScript(PptxImportTarget(groupId = "bad/id")))
        assertNull(NoteEmbedBridge.pptxImportOpenScript(PptxImportTarget(parentId = "x'y")))
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.pptxImport==='function')return e.pptxImport({\"action\":\"back\"})===true;return false})()",
            NoteEmbedBridge.PPTX_IMPORT_BACK_SCRIPT,
        )

        val opened = EmbedMessage.PptxImport(open = true)
        val openPage = EmbedMessage.OpenPage("deck_1")
        val storage = EmbedMessage.StorageLimit("member", 10L, 20L)
        for (editor in listOf(null, "p1", PPTX_IMPORT_EDITOR)) {
            assertEquals(EmbedRoute.PptxImport, embedRoute(opened, editor))
        }
        assertEquals(EmbedRoute.PptxImport, embedRoute(openPage, PPTX_IMPORT_EDITOR))
        assertEquals(EmbedRoute.PptxImport, embedRoute(storage, PPTX_IMPORT_EDITOR))
        assertEquals(EmbedRoute.Drop, embedRoute(EmbedMessage.SaveState("saved"), PPTX_IMPORT_EDITOR))
        assertEquals(EmbedRoute.Editor, embedRoute(openPage, "p1"))
        assertEquals(EmbedRoute.Drop, embedRoute(openPage, null))

        val pptxMimes = webFileChooserMimeTypes(arrayOf(".pptx,$PPTX_MIME_TYPE"))
        assertTrue(PPTX_MIME_TYPE in pptxMimes)
        assertTrue("application/octet-stream" in pptxMimes)
        assertTrue("application/zip" in pptxMimes)
        assertEquals(listOf("application/pdf"), webFileChooserMimeTypes(arrayOf(".pdf")))
        assertEquals(emptyList<String>(), webFileChooserMimeTypes(arrayOf("*/*")))
        assertEquals(emptyList<String>(), webFileChooserMimeTypes(emptyArray()))
    }

    @Test
    fun `ai generate parses messages, builds scripts and routes events`() {
        assertEquals(EmbedMessage.AiGenerate(open = true, busy = false), EmbedMessage.parse("""{"type":"aiGenerate","state":"open"}"""))
        assertEquals(EmbedMessage.AiGenerate(open = false, busy = true), EmbedMessage.parse("""{"type":"aiGenerate","state":"closed","busy":true}"""))
        assertEquals(EmbedMessage.AiGenerate(open = false, busy = false), EmbedMessage.parse("""{"type":"aiGenerate","state":"closed"}"""))
        assertNull(EmbedMessage.parse("""{"type":"aiGenerate","state":"other"}"""))
        assertEquals(EmbedMessage.BlockDrag("start"), EmbedMessage.parse("""{"type":"blockDrag","state":"start"}"""))
        assertEquals(EmbedMessage.BlockDrag("move"), EmbedMessage.parse("""{"type":"blockDrag","state":"move"}"""))
        assertEquals(EmbedMessage.BlockDrag("end"), EmbedMessage.parse("""{"type":"blockDrag","state":"end"}"""))
        assertNull(EmbedMessage.parse("""{"type":"blockDrag","state":"unknown"}"""))

        val script = NoteEmbedBridge.aiGenerateOpenScript(
            AiGenerateTarget(
                kind = PageKind.Whiteboard,
                groupId = "g_1",
                prompt = "System architecture",
                autoStart = true,
                openId = "abc-1234",
            ),
            model = "gpt-6-luna",
            reasoning = "high",
        )
        assertEquals(
            Json.parseToJsonElement("""{"action":"open","openId":"abc-1234","kind":"whiteboard","groupId":"g_1","prompt":"System architecture","autoStart":true,"model":"gpt-6-luna","reasoning":"high"}"""),
            aiGenerateCommand(requireNotNull(script)),
        )
        assertNull(NoteEmbedBridge.aiGenerateOpenScript(AiGenerateTarget(groupId = "bad/id")))
        assertNull(NoteEmbedBridge.aiGenerateOpenScript(AiGenerateTarget(parentId = "bad id")))
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.aiGenerate==='function')return e.aiGenerate({\"action\":\"back\"})===true;return false})()",
            NoteEmbedBridge.AI_GENERATE_BACK_SCRIPT,
        )

        val opened = EmbedMessage.AiGenerate(open = true)
        val openPage = EmbedMessage.OpenPage("p_new")
        val usage = EmbedMessage.UsageLimit("guest", "chat")
        val storage = EmbedMessage.StorageLimit("member", 10L, 20L)
        for (editor in listOf(null, "p1", AI_GENERATE_EDITOR)) {
            assertEquals(EmbedRoute.AiGenerate, embedRoute(opened, editor))
        }
        assertEquals(EmbedRoute.AiGenerate, embedRoute(openPage, AI_GENERATE_EDITOR))
        assertEquals(EmbedRoute.AiGenerate, embedRoute(usage, AI_GENERATE_EDITOR))
        assertEquals(EmbedRoute.AiGenerate, embedRoute(storage, AI_GENERATE_EDITOR))
        assertEquals(EmbedRoute.Drop, embedRoute(EmbedMessage.SaveState("saved"), AI_GENERATE_EDITOR))
    }

    @Test
    fun `draft readiness requires a valid string id and belongs only to the generation flow`() {
        for (id in listOf("a_98-Bz0", "a".repeat(64))) {
            val ready = EmbedMessage.AiGenerateReady(id)
            assertEquals(ready, EmbedMessage.parse("""{"type":"aiGenerateReady","openId":"$id"}"""))
            assertEquals(EmbedRoute.AiGenerate, embedRoute(ready, AI_GENERATE_EDITOR))
            assertEquals(EmbedRoute.AiGenerate, embedRoute(ready, "p1"))
            for (other in listOf(null, SLIDES_WIZARD_EDITOR, PPTX_IMPORT_EDITOR, PROPOSAL_PREVIEW_EDITOR)) {
                assertEquals(EmbedRoute.Drop, embedRoute(ready, other))
            }
        }
        assertNull(EmbedMessage.parse("""{"type":"aiGenerateReady"}"""))
        assertNull(EmbedMessage.parse("""{"type":"aiGenerateReady","openId":12345678}"""))
        for (bad in listOf("", "a".repeat(7), "a".repeat(65), "1234567/", "中文123456", " abc-1234")) {
            assertNull(EmbedMessage.parse("""{"type":"aiGenerateReady","openId":"$bad"}"""))
            assertNull(NoteEmbedBridge.aiGenerateOpenScript(AiGenerateTarget(openId = bad)))
        }
    }

    @Test
    fun `fallback fields are optional and never sent as initial inputs`() {
        val target = AiGenerateTarget(openId = "a_98-Bz0", parentId = "p1")
        fun command(kind: PageKind?, prompt: String?) = aiGenerateCommand(
            requireNotNull(NoteEmbedBridge.aiGenerateOpenScript(target.copy(fallback = AiGenerateFallback(kind, prompt)))),
        )
        assertEquals(
            Json.parseToJsonElement("""{"action":"open","openId":"a_98-Bz0","parentId":"p1","fallback":{"kind":"note"}}"""),
            command(PageKind.Note, null),
        )
        assertEquals(
            Json.parseToJsonElement("""{"action":"open","openId":"a_98-Bz0","parentId":"p1","fallback":{"prompt":"a\\b\n\"日本語\""}}"""),
            command(null, " a\\b\n\"日本語\" "),
        )
        assertNull(NoteEmbedBridge.aiGenerateOpenScript(AiGenerateTarget(fallback = AiGenerateFallback(PageKind.Note, null))))
    }

    @Test
    fun `edit sends the command only to a web that has the function`() {
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.edit==='function')return e.edit({\"action\":\"mark\",\"mark\":\"bold\"})===true;return false})()",
            NoteEmbedBridge.editScript(EditCommand.Mark(EditMark.Bold)),
        )
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.edit==='function')return e.edit({\"action\":\"menus\"})===true;return false})()",
            NoteEmbedBridge.editScript(EditCommand.Menus),
        )
        // 网页不会收的值不拼脚本；地址里的引号、换行是 JSON 转义过的，不会拼出别的脚本。
        assertNull(NoteEmbedBridge.editScript(EditCommand.Insert("\");alert(1);(\"")))
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.edit==='function')return e.edit({\"action\":\"link\",\"url\":\"a\\\"});alert(1);({\\\"b\\nc\"})===true;return false})()",
            NoteEmbedBridge.editScript(EditCommand.Link("a\"});alert(1);({\"b\nc")),
        )
    }

    @Test
    fun `editBar reports a height the web accepts`() {
        assertEquals(
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.editBar==='function')e.editBar(0)})()",
            NoteEmbedBridge.editBarScript(0),
        )
        assertTrue(NoteEmbedBridge.editBarScript(48).contains("e.editBar(48)"))
        assertTrue(NoteEmbedBridge.editBarScript(-5).contains("e.editBar(0)"))
        assertTrue(NoteEmbedBridge.editBarScript(9000).contains("e.editBar(400)"))
    }
}
