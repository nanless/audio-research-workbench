package com.nanless.paperdigest.ui

import com.nanless.paperdigest.data.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class WebsiteLibraryIndexTest {
    private fun fixture():JSONObject {val root=generateSequence(File(System.getProperty("user.dir")).absoluteFile){it.parentFile}.first{File(it,"tests/fixtures/workbench-website-taxonomy-golden.json").isFile};return JSONObject(File(root,"tests/fixtures/workbench-website-taxonomy-golden.json").readText())}
    private fun paper(id:String,vararg records:JSONObject)=Paper(id,id,original=JSONObject().put("websiteTagRecords",JSONArray(records.toList())))
    @Test fun fullCatalogKeepsZeroNodesAndAllFacetsEvenWhenThereAreNoPapers(){
        val graph=WebsiteTaxonomy.parse(fixture().getJSONObject("display"));val index=WebsiteLibraryIndex(graph,emptyList());val view=index.select(emptyList(),WebsiteLibraryCriteria(),WebsiteDirection())
        assertTrue(graph.nodes.isNotEmpty());assertEquals(9,WebsiteTaxonomy.facets.size);assertTrue(graph.nodes.values.all{(view.counts[it.id]?:0)==0})
    }
    @Test fun sameFacetOrCrossFacetAndStayWithinOneGuideAndHonorPrimaryAndDirectScope(){
        val f=fixture();val graph=WebsiteTaxonomy.parse(f.getJSONObject("display"));val row=f.getJSONArray("cases").getJSONObject(0).getJSONObject("record");val p=paper("one",row);val index=WebsiteLibraryIndex(graph,listOf(p))
        fun result(vararg ids:String,subtree:Boolean=true,primary:Boolean=false)=index.select(listOf(p),WebsiteLibraryCriteria(),WebsiteDirection(ids.toSet(),subtree,primary)).papers
        assertEquals(listOf(p),result("task.audio-editing","method.statistical-analysis"))
        assertTrue(result("task.audio-editing",subtree=false).isEmpty());assertEquals(listOf(p),result("task.music-mixing",subtree=false))
        assertEquals(listOf(p),result("method.subjective-evaluation","method.statistical-analysis",primary=true))
        assertTrue(result("method.subjective-evaluation",primary=true).isEmpty())
        val pair=f.getJSONArray("groupingCases").getJSONObject(0).getJSONArray("records");val split=paper("split",pair.getJSONObject(0),pair.getJSONObject(1));val splitIndex=WebsiteLibraryIndex(graph,listOf(split))
        assertTrue(splitIndex.select(listOf(split),WebsiteLibraryCriteria(),WebsiteDirection(setOf("task.music-mixing","method.statistical-analysis"))).papers.isEmpty())
    }
    @Test fun countsUseOrdinaryEligibilityAndUniquePapersBeforeDirectionSelection(){
        val f=fixture();val graph=WebsiteTaxonomy.parse(f.getJSONObject("display"));val row=f.getJSONArray("cases").getJSONObject(0).getJSONObject("record");val p=paper("one",row,row.copy());val index=WebsiteLibraryIndex(graph,listOf(p))
        val view=index.select(listOf(p),WebsiteLibraryCriteria(),WebsiteDirection(setOf("scientific_topic.sound-propagation")))
        assertTrue(view.papers.isEmpty());assertEquals(1,view.counts["task.audio-editing"])
        assertTrue(index.select(listOf(p),WebsiteLibraryCriteria(minimum="9"),WebsiteDirection()).counts.isEmpty())
    }
    @Test fun sourceTaskAndClassificationCannotBorrowDifferentGuidesAndIndexReuseRequiresOriginalIdentity(){
        val f=fixture();val graph=WebsiteTaxonomy.parse(f.getJSONObject("display"));val original=f.getJSONArray("cases").getJSONObject(0).getJSONObject("record")
        val a=original.copy().put("sourceKind","arxiv").put("task","甲任务").put("tagConcepts",JSONArray().put(original.getJSONArray("tagConcepts").getJSONObject(1)))
        val b=original.copy().put("sourceKind","conference").put("task","乙任务").put("tagConcepts",JSONArray().put(original.getJSONArray("tagConcepts").getJSONObject(0)))
        val p=paper("one",a,b);val papers=listOf(p);val index=WebsiteLibraryIndex(graph,papers)
        assertTrue(index.select(papers,WebsiteLibraryCriteria(source="arxiv"),WebsiteDirection(setOf("task.music-mixing"))).papers.isEmpty())
        assertTrue(index.select(papers,WebsiteLibraryCriteria(task="甲任务"),WebsiteDirection(setOf("task.music-mixing"))).papers.isEmpty())
        assertEquals(listOf(p),index.select(papers,WebsiteLibraryCriteria(source="conference",task="乙任务"),WebsiteDirection(setOf("task.music-mixing"))).papers)
        assertTrue(index.hasSameSource(listOf(p.copy()),graph));assertFalse(index.hasSameSource(listOf(Paper.fromJson(p.json())),graph))
    }
    @Test fun websiteDateBoundsAreInclusiveAndInvalidOrMissingDatesCannotCrossExplicitRanges(){
        assertTrue(websiteDateMatches("2026-10-30","2026-10-30","2026-10-30"));assertFalse(websiteDateMatches("2026-10-29","2026-10-30",""))
        assertFalse(websiteDateMatches("","2026-10-30",""));assertFalse(websiteDateMatches("2026-02-30","2026-01-01",""));assertFalse(websiteDateMatches("0000-01-01","0000-01-01",""))
        assertFalse(websiteDateMatches("2026-10-30","2026-11-01","2026-10-01"));assertTrue(websiteDateMatches("","",""))
    }


    @Test fun sortByMatchedGuideWithoutReplacingTheDefault() {
        val a=Paper("a","a",blogURL="default",score=7.5)
        val b=Paper("b","b",blogURL="another",score=8.0)
        val guides=listOf(PublishedGuideLink("older","old","2026-04-01",10.0))
        val view=WebsiteLibraryView(listOf(b,a),emptyMap(),0,matchingGuides=mapOf(a.id to guides))
        assertEquals(listOf(a,b),view.sortedForDisplay(WebsiteLibraryIndex(null,listOf(a,b)),"评分","").papers)
        assertEquals("older",view.displayGuide(a)?.url)
        assertEquals(7.5,a.score)
    }

    @Test fun warmedResultsRequireTheExactListAndUnfilteredDefaultSort() {
        val p = Paper("one", "Original", date = "2026-12-01")
        val other = Paper("two", "Other", date = "2026-11-01", score = 9.0)
        val papers = listOf(other, p)
        val index = WebsiteLibraryIndex(null, papers)
        val defaults = WebsiteLibraryCriteria()
        val direction = WebsiteDirection()
        assertNull(index.preparedView(papers, defaults, direction, "最新"))
        index.warmDefaultView()
        val initial = requireNotNull(index.preparedView(papers, defaults, direction, "最新"))
        assertSame(initial, index.preparedView(papers, defaults.copy(cachedDemoIds = setOf("one")), direction, "最新"))
        assertEquals(listOf(p, other), initial.papers)
        assertNull(index.preparedView(papers, defaults, direction, "评分"))
        assertNull(index.preparedView(papers, defaults.copy(minimum = "8"), direction, "最新"))
        assertNull(index.preparedView(listOf(p.copy(title = "Updated")), defaults, direction, "最新"))
        assertNull(index.preparedView(papers, defaults, direction.copy(ids = setOf("task.a")), "最新"))
    }

    @Test fun guideLinksAndSourceKindCannotSurviveSourceChangesWithSharedRecords() {
        val a = CatalogRepository.SITE + "posts/a/"
        val b = CatalogRepository.SITE + "posts/b/"
        val p = paper("one", JSONObject().put("permalink", a).put("title", "A")).copy(blogURL = a, appearances = listOf(a))
        val index = WebsiteLibraryIndex(null, listOf(p))
        assertTrue(index.hasSameSource(listOf(p.copy()), null))
        assertFalse(index.hasSameSource(listOf(p.copy(sourceKind = "conference")), null))
        assertFalse(index.hasSameSource(listOf(p.copy(blogURL = b)), null))
        assertFalse(index.hasSameSource(listOf(p.copy(appearances = listOf(b))), null))
        val changed = listOf(p.copy(blogURL = b, appearances = listOf(b)))
        val rebuilt = WebsiteLibraryIndex(null, changed)
        assertTrue(rebuilt.select(changed, WebsiteLibraryCriteria(), WebsiteDirection()).matchingGuides["one"].isNullOrEmpty())
    }

    @Test fun repeatedHeadersDoNotAuthorizeChangedFingerprintsOrWithheldRows() {
        val f = fixture()
        val graph = WebsiteTaxonomy.parse(f.getJSONObject("display"))
        val row = f.getJSONArray("cases").getJSONObject(0).getJSONObject("record")
        val prefix = if (row.has("tagContract")) "tag" else "taxonomy"
        assertEquals("verified", graph.classify(row).status)
        for (bad in listOf("not-a-fingerprint", JSONObject.NULL, 3)) {
            assertEquals("legacy", graph.classify(row.copy().put(prefix + "SchemaFingerprint", bad)).status)
        }
        assertEquals("withheld", graph.classify(row.copy().put(prefix + "PublicationStatus", "withheld")).status)
        assertEquals("verified", graph.classify(row).status)
    }

    @Test fun cancelledWarmupCannotPublishPartialDefaultResults() {
        val papers = List(20) { Paper("id-$it", "Title $it") }
        val index = WebsiteLibraryIndex(null, papers)
        var checks = 0
        assertThrows(java.util.concurrent.CancellationException::class.java) {
            index.warmDefaultView { if (++checks == 6) throw java.util.concurrent.CancellationException() }
        }
        assertEquals(6, checks)
        assertNull(index.preparedView(papers, WebsiteLibraryCriteria(), WebsiteDirection(), "最新"))
        index.warmDefaultView()
        assertEquals(20, index.preparedView(papers, WebsiteLibraryCriteria(), WebsiteDirection(), "最新")!!.papers.size)
    }
}
