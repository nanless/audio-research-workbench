package com.nanless.paperdigest.ui

import android.os.Bundle
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import com.nanless.paperdigest.data.*
import com.nanless.paperdigest.pdf.PdfSelection
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.nio.file.Files
import java.time.LocalDate
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Reads and selects a synthetic list through actual controls, without network or personal workspace access. */
class LibraryContextInstrumentedTest {
    @get:Rule val compose=createComposeRule()
    private class Controller:AppController {
        val store=PersonalStore(Files.createTempDirectory("library-context-ui-").toRealPath().toFile())
        val papers=(1..120).map { index->Paper("context:$index","Synthetic $index","上下文论文 ${index.toString().padStart(3,'0')}",date=LocalDate.of(2026,1,1).plusDays(index.toLong()).toString(),score=(index%10).toDouble()) }
        override val state=MutableStateFlow(UiState(papers=papers,personal=store.snapshot()))
        val calls=mutableListOf<String>()
        override suspend fun execute(command:String,payload:JSONObject):JSONObject {
            calls+=command
            val result=when(command) {
                "paper.open"->{val paper=papers.single {it.id==payload.getString("paperID")};state.value=state.value.copy(selectedPaperId=paper.id,viewedPaper=paper);JSONObject().put("status","opened")}
                "personal.list.edit"->store.editList(payload.getString("key"),payload.getString("action"),FavoriteCollections.paperIDs(payload.getJSONArray("ids")))
                "library.search"->JSONObject().put("query",payload.getString("query")).put("scope","cached-published-guides").put("paperIDs",JSONArray()).put("scannedArticles",0).put("unavailableArticles",0)
                else->JSONObject()
            }
            state.value=state.value.copy(personal=store.snapshot());return result
        }
        override suspend fun updateSecret(kind:SecretKind,value:String?){error("No credentials in context fixture")}
        override suspend fun updatePdfSelection(selection:PdfSelection){}
    }
    private fun open():Controller {val controller=Controller();compose.setContent{PaperDigestApp(controller)};compose.onNodeWithText("论文库").performClick();return controller}
    private fun libraryList()=compose.onNodeWithTag("library-results")
    private fun scroll(label:String)=libraryList().performScrollToNode(hasText(label))
    private fun relativeTopPx(anchor:SemanticsMatcher):Float{
        val viewport=libraryList().assertIsDisplayed().fetchSemanticsNode()
        val card=compose.onNode(anchor).assertIsDisplayed().fetchSemanticsNode()
        assertTrue("锚点必须在列表可见区域内",viewport.boundsInRoot.overlaps(card.boundsInRoot))
        // positionInRoot 保留部分可见卡片的负偏移；裁剪后的 bounds 顶边不能区分这些位置。
        return card.positionInRoot.y-viewport.positionInRoot.y
    }
    private val inLibrary=hasAnyAncestor(hasTestTag("library-results"))
    private val readyCard=inLibrary and hasText("上下文论文 ",substring=true) and hasClickAction() and isEnabled()
    private fun awaitLibraryResults(){
        // 顶部可能只有匹配数，列表中段则只有卡片。加载时的占位卡片不可点击。
        val ready=readyCard or (inLibrary and hasText("120 篇匹配"))
        compose.waitUntil(5000){compose.onAllNodes(ready).fetchSemanticsNodes().isNotEmpty()}
        compose.waitForIdle()
    }
    @Test fun returningToEqualScoreWhileIntermediateFilterIsStillRunningPublishesOnlyLatestCards() {
        val controller = Controller()
        val arm = AtomicBoolean(false)
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val finished = CountDownLatch(1)
        // Block only the next background traversal of the catalog. The UI
        // and the reselected eight-point projection continue independently.
        val papers = object : AbstractList<Paper>() {
            override val size = controller.papers.size
            override fun get(index: Int) = controller.papers[index]
            override fun iterator(): Iterator<Paper> {
                val rows = controller.papers.iterator()
                if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper() ||
                    !arm.compareAndSet(true, false)) return rows
                started.countDown()
                check(release.await(45, TimeUnit.SECONDS))
                return object : Iterator<Paper> by rows {
                    override fun hasNext() = rows.hasNext().also { if (!it) finished.countDown() }
                }
            }
        }
        val state = controller.state.value.copy(papers = papers)
        val index = WebsiteLibraryIndex(null, papers).apply { warmDefaultView() }
        compose.setContent { LibraryPane(state, controller, { _, _ -> }, {}, index, true) }
        fun choose(label: String) = compose.onNode(inLibrary and hasText(label) and hasClickAction()).performClick()
        fun assertFeatured() {
            compose.waitUntil(10000) { compose.onAllNodes(inLibrary and hasText("24 篇匹配")).fetchSemanticsNodes().size == 1 }
            compose.onNodeWithText("正在更新结果…").assertDoesNotExist()
            compose.onNodeWithText("36 篇匹配").assertDoesNotExist()
            val first = readyCard and hasText("上下文论文 119")
            libraryList().performScrollToNode(first)
            compose.onNode(first).assertIsDisplayed().assertIsEnabled().assertHasClickAction()
        }
        try {
            awaitLibraryResults()
            choose("精选 ≥ 8.0")
            assertFeatured()
            libraryList().performScrollToIndex(0)
            compose.waitForIdle()
            arm.set(true)
            choose("高分 ≥ 7.0")
            compose.waitUntil(10000) { started.count == 0L }
            compose.onNodeWithText("正在更新结果…").assertExists()
            choose("精选 ≥ 8.0")
            assertFeatured()
            assertEquals(1L, finished.count)
            release.countDown()
            compose.waitUntil(10000) { finished.count == 0L }
            compose.waitForIdle()
            libraryList().performScrollToIndex(0)
            assertFeatured()
        } finally {
            release.countDown()
        }
    }

    @Test fun readingAndReturningKeepsTheExactLibraryListAnchor(){
        val controller=open()
        awaitLibraryResults()
        val anchor=readyCard and hasText("上下文论文 060")
        libraryList().performScrollToNode(anchor)
        val before=relativeTopPx(anchor)
        compose.onNode(anchor).performClick();compose.onNodeWithContentDescription("论文操作与导出").assertIsDisplayed()
        assertEquals("context:60",controller.state.value.selectedPaperId)
        compose.onNodeWithText("论文库").performClick()
        // 返回后不滚动。等待列表可用与核对锚点分开，避免位置错误被报成加载超时。
        awaitLibraryResults()
        val titles=compose.onAllNodes(readyCard).fetchSemanticsNodes().flatMap { node ->
            node.config[SemanticsProperties.Text].map { it.text }.filter { it.startsWith("上下文论文 ") }
        }
        assertTrue("返回后丢失论文 060，原偏移 ${before}px，已加载卡片 $titles","上下文论文 060" in titles)
        val after=relativeTopPx(anchor)
        InstrumentationRegistry.getInstrumentation().addResults(Bundle().apply {
            putString("libraryAnchor060", "beforePx=$before afterPx=$after deltaPx=${after-before}")
        })
        assertEquals("论文 060 相对列表顶部的偏移变化（px），已加载卡片 $titles",before,after,0.05f)
    }
    @Test fun explicitSortChangeStartsAtTheTopRatherThanKeepingAnOldResultIndex(){
        open();awaitLibraryResults()
        val heading=inLibrary and hasText("论文库")
        val top=relativeTopPx(heading)
        scroll("上下文论文 030");scroll("筛选与排序 · 最新")
        compose.onNodeWithText("筛选与排序 · 最新").performClick();compose.onNodeWithText("评分").performClick()
        compose.onNodeWithText("查看 120 篇结果").performScrollTo().performClick()
        awaitLibraryResults()
        assertEquals("改排序后应回到列表初始顶部（px）",top,relativeTopPx(heading),0.05f)
    }
    @Test fun hiddenSelectionIsExplicitAndCanBeLimitedToTheCurrentResultBeforeBatchAdd(){
        val controller=open();compose.onNodeWithText("多选").performClick();scroll("加选匹配 120 篇");compose.onNodeWithText("加选匹配 120 篇").performClick()
        scroll("论文、作者、编号或笔记");compose.onNodeWithText("论文、作者、编号或笔记").performTextInput("上下文论文 001");compose.onNode(hasSetTextAction()).performImeAction();androidx.test.uiautomator.UiDevice.getInstance(androidx.test.platform.app.InstrumentationRegistry.getInstrumentation()).waitForIdle(1500)
        scroll("已选 120 篇，其中 119 篇不在当前结果中");compose.onNodeWithText("已选 120 篇，其中 119 篇不在当前结果中").assertIsDisplayed()
        compose.onNodeWithText("仅保留当前结果内已选").performScrollTo().performClick()
        compose.onNodeWithText("加入待读").performScrollTo().performClick();compose.waitForIdle()
        assertEquals(listOf("context:1"),controller.store.list("reading"));assertFalse(controller.calls.contains("personal.setList"))
    }
    @Test fun emptyFavoritesExplainCollectionAndAnEmptySearchHasADirectRecovery(){
        val controller=open();compose.onNodeWithText("收藏").performScrollTo().performClick();scroll("还没有收藏");compose.onNodeWithText("还没有收藏").assertIsDisplayed()
        val scopeRow=SemanticsMatcher.keyIsDefined(SemanticsProperties.HorizontalScrollAxisRange) and hasAnyDescendant(hasText("收藏"))
        val allPapers=hasText("全部") and hasClickAction() and hasAnyAncestor(scopeRow)
        libraryList().performScrollToNode(allPapers)
        compose.onNode(allPapers).assertIsDisplayed().assertIsNotSelected().performClick()
        compose.onNode(allPapers).assertIsSelected()
        compose.onNodeWithText("论文、作者、编号或笔记").performTextInput("no-synthetic-match")
        compose.waitUntil(5000){controller.calls.contains("library.search")};compose.waitForIdle()
        scroll("清除搜索和筛选");compose.onNodeWithText("当前搜索或筛选没有匹配").assertExists();compose.onNodeWithText("清除搜索和筛选").performClick()
        compose.onNodeWithText("120 篇匹配").assertExists();compose.onNodeWithContentDescription("清除搜索").assertDoesNotExist()
    }
}
