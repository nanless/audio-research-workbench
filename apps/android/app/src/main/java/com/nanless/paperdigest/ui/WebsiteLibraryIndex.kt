package com.nanless.paperdigest.ui

import com.nanless.paperdigest.data.Paper
import com.nanless.paperdigest.data.ResourceBadgeSignals
import com.nanless.paperdigest.data.WebsiteTaxonomy
import org.json.JSONObject
import java.text.Normalizer
import java.util.Locale

internal data class ConferenceVenue(val key: String, val label: String)
internal data class ScoreTierInfo(val key: String, val label: String)

private val CONFERENCE_VENUE_NAMES = mapOf(
    // Audio, speech & music
    "icassp" to "ICASSP",
    "interspeech" to "Interspeech",
    "speech_prosody" to "Speech Prosody",
    "speech-prosody" to "Speech Prosody",
    "speechprosody" to "Speech Prosody",
    "waspaa" to "WASPAA",
    "asru" to "ASRU",
    "slt" to "SLT",
    "ismir" to "ISMIR",
    "dcase" to "DCASE",
    "taslp" to "TASLP",
    "ieee_acm_taslp" to "TASLP",
    "ieee-acm-taslp" to "TASLP",
    "ieeeacmtaslp" to "TASLP",
    "dafx" to "DAFx",
    "eusipco" to "EUSIPCO",
    "nime" to "NIME",
    "odyssey" to "Odyssey",
    "icmc" to "ICMC",
    "jep" to "JEP",
    "iwslt" to "IWSLT",
    "chime" to "CHiME",
    "spl" to "SPL",
    "smc" to "SMC",
    "iwsds" to "IWSDS",
    "speakable" to "Speakable",
    "dc" to "DC",
    "sigdial" to "SIGDIAL",
    "salma" to "SALMA",
    "mlcslm" to "MLCSLM",
    "avsp" to "AVSP",
    "impactspeech" to "ImpactSpeech",
    "audio_aaai" to "Audio-AAAI",
    "audio-aaai" to "Audio-AAAI",
    "audioaaai" to "Audio-AAAI",
    "sigul" to "SIGUL",
    "nlp4musa" to "NLP4MusA",
    "trustaudio" to "TrustAudio",
    "wochat" to "WOCHAT",
    // ML, NLP & AI
    "neurips" to "NeurIPS",
    "nips" to "NeurIPS",
    "icml" to "ICML",
    "iclr" to "ICLR",
    "acl" to "ACL",
    "emnlp" to "EMNLP",
    "naacl" to "NAACL",
    "eacl" to "EACL",
    "aacl" to "AACL",
    "lrec" to "LREC",
    "coling" to "COLING",
    "conll" to "CoNLL",
    "starsem" to "*SEM",
    "aaai" to "AAAI",
    "ijcai" to "IJCAI",
    "uai" to "UAI",
    "aistats" to "AISTATS",
    "kdd" to "KDD",
    "www" to "WWW",
    "jmlr" to "JMLR",
    "tmlr" to "TMLR",
    "tacl" to "TACL",
    // Vision, multimedia, HCI, robotics & systems
    "cvpr" to "CVPR",
    "iccv" to "ICCV",
    "eccv" to "ECCV",
    "wacv" to "WACV",
    "acmmm" to "ACM MM",
    "acm_mm" to "ACM MM",
    "acm-mm" to "ACM MM",
    "mm" to "ACM MM",
    "siggraph" to "SIGGRAPH",
    "chi" to "CHI",
    "ubicomp" to "UbiComp",
    "mobicom" to "MobiCom",
    "mobisys" to "MobiSys",
    "sensys" to "SenSys",
    "icra" to "ICRA",
    "iros" to "IROS",
    "corl" to "CoRL",
)
private val VENUE_TOKEN_REGEX = Regex("^[a-z0-9][a-z0-9._-]{0,63}$")
private val YEAR_REGEX = Regex("^(19|20)\\d{2}$")
private val COMBINING_MARKS_REGEX = Regex("\\p{Mn}+")
private val BARE_ARXIV_ID_REGEX = Regex("^(\\d{4}\\.\\d{4,5})(?:v\\d+)?$", RegexOption.IGNORE_CASE)
internal const val MAX_SEARCH_TOKENS = 32

/** Resolves exact IDs, sourceVersion matches, or bare/versioned arXiv IDs (e.g. "2611.10001v1") to catalog Paper. */
internal fun resolvePaperByCanonicalId(papers: List<Paper>, rawId: String): Paper? {
    val pid = rawId.trim()
    if (pid.isEmpty()) return null
    papers.firstOrNull { it.id == pid }?.let { return it }
    papers.firstOrNull { it.sourceVersion == pid }?.let { return it }
    val match = BARE_ARXIV_ID_REGEX.matchEntire(pid)
    if (match != null) {
        val canonical = "arxiv:${match.groupValues[1]}"
        papers.firstOrNull { it.id == canonical }?.let { return it }
    }
    return null
}

internal fun parseConferenceVenue(paperId: String): ConferenceVenue? {
    if (!paperId.startsWith("conference:")) return null
    val parts = paperId.split(':')
    if (parts.size < 3) return null
    val rawVenue = parts[1].trim().lowercase(Locale.ROOT)
    val rawYear = parts[2].trim()
    if (!VENUE_TOKEN_REGEX.matches(rawVenue) || !YEAR_REGEX.matches(rawYear)) return null
    val normalizedVenue = rawVenue.replace('-', '_')
    val compactVenue = normalizedVenue.replace("_", "")
    val display = CONFERENCE_VENUE_NAMES[rawVenue]
        ?: CONFERENCE_VENUE_NAMES[normalizedVenue]
        ?: CONFERENCE_VENUE_NAMES[compactVenue]
        ?: rawVenue.uppercase(Locale.ROOT)
    return ConferenceVenue(key = "conference:$rawVenue:$rawYear", label = "$display $rawYear")
}

internal fun scoreTierInfo(score: Double?): ScoreTierInfo? {
    if (score == null || !score.isFinite()) return null
    return when {
        score >= 8.0 -> ScoreTierInfo("featured", "精选")
        score >= 7.0 -> ScoreTierInfo("high", "高分")
        score >= 6.0 -> ScoreTierInfo("recommended", "推荐")
        else -> ScoreTierInfo("standard", "常规")
    }
}

internal fun normalizeLibrarySearchText(value: String): String {
    if (value.isEmpty()) return ""
    if (value.all { it.code < 128 }) return value.lowercase(Locale.ROOT)
    val nfkc = Normalizer.normalize(value, Normalizer.Form.NFKC)
    val stripped = COMBINING_MARKS_REGEX.replace(Normalizer.normalize(nfkc, Normalizer.Form.NFD), "")
    return stripped.lowercase(Locale.ROOT)
}

internal fun tokenizeLibraryQuery(query: String): List<String> =
    normalizeLibrarySearchText(query)
        .split(Regex("\\s+"))
        .asSequence()
        .filter { it.isNotEmpty() }
        .distinct()
        .take(MAX_SEARCH_TOKENS)
        .toList()

internal fun collectConferenceVenues(papers: List<Paper>): List<Pair<ConferenceVenue, Int>> {
    val counts = LinkedHashMap<String, Pair<ConferenceVenue, Int>>()
    for (paper in papers) {
        val venue = parseConferenceVenue(paper.id) ?: continue
        val existing = counts[venue.key]
        counts[venue.key] = if (existing == null) venue to 1 else venue to (existing.second + 1)
    }
    return counts.values.sortedWith(
        compareByDescending<Pair<ConferenceVenue, Int>> { it.first.key.substringAfterLast(':') }
            .thenBy { it.first.label }
    )
}

internal fun paperArtifactConceptIds(paper: Paper): Set<String> {
    val ids = linkedSetOf<String>()
    WebsiteTaxonomy.records(paper).forEach { row ->
        listOf("tagConcepts", "taxonomyConcepts").forEach { key ->
            val arr = row.optJSONArray(key) ?: return@forEach
            for (i in 0 until arr.length()) {
                val id = arr.optJSONObject(i)?.optString("id").orEmpty()
                if (id.isNotEmpty()) ids.add(id)
            }
        }
        val flatIds = row.optJSONArray("tagConceptIds")
        if (flatIds != null) {
            for (i in 0 until flatIds.length()) {
                val id = flatIds.optString(i)
                if (id.isNotEmpty()) ids.add(id)
            }
        }
    }
    return ids
}

internal fun resolvePaperResources(
    paper: Paper,
    resourceBadges: Map<String, ResourceBadgeSignals> = emptyMap(),
    cachedDemoIds: Set<String> = emptySet(),
): ResourceBadgeSignals {
    val conceptIds = paperArtifactConceptIds(paper)
    val t1Code = conceptIds.any {
        it == "artifact.open-source-tool" || it == "artifact.software" ||
            it.startsWith("artifact.open-source-tool.") || it.startsWith("artifact.software.")
    }
    val t1Model = conceptIds.any { it == "artifact.model-weights" || it.startsWith("artifact.model-weights.") }
    val t1Dataset = conceptIds.any {
        it == "artifact.dataset" || it == "artifact.benchmark" ||
            it.startsWith("artifact.dataset.") || it.startsWith("artifact.benchmark.")
    }
    val t1Demo = paper.id in cachedDemoIds
    val t2 = resourceBadges[paper.id]
    return ResourceBadgeSignals(
        hasCode = t1Code || t2?.hasCode == true,
        hasModel = t1Model || t2?.hasModel == true,
        hasDataset = t1Dataset || t2?.hasDataset == true,
        hasDemo = t1Demo || t2?.hasDemo == true,
        hasProjectPage = t2?.hasProjectPage == true,
        codeUrls = t2?.codeUrls.orEmpty(),
        demoUrls = t2?.demoUrls.orEmpty(),
        projectUrls = t2?.projectUrls.orEmpty(),
    )
}

internal fun matchesResourceFilter(
    paper: Paper,
    filter: String,
    resourceBadges: Map<String, ResourceBadgeSignals> = emptyMap(),
    cachedDemoIds: Set<String> = emptySet(),
): Boolean {
    if (filter.isBlank() || filter == "all") return true
    val sig = resolvePaperResources(paper, resourceBadges, cachedDemoIds)
    return when (filter) {
        "open-source", "any" -> sig.hasAny
        "code" -> sig.hasCode
        "model" -> sig.hasModel
        "dataset" -> sig.hasDataset
        "demo" -> sig.hasDemo
        "project" -> sig.hasProjectPage
        else -> true
    }
}

internal fun matchesMinimumScore(score: Double?, minimum: String): Boolean {
    if (minimum.isBlank()) return true
    if (minimum == "scored") return score != null
    val threshold = minimum.toDoubleOrNull() ?: 0.0
    return (score ?: -1.0) >= threshold
}

internal fun libraryRelevanceScore(
    paper: Paper,
    query: String,
    tokens: List<String> = tokenizeLibraryQuery(query),
    taxonomyLabels: List<String> = emptyList(),
): Int {
    if (tokens.isEmpty()) return 0
    val phrase = normalizeLibrarySearchText(query).trim()
    val titleNorm = normalizeLibrarySearchText("${paper.title} ${paper.titleZh}")
    val idNorm = normalizeLibrarySearchText("${paper.id} ${paper.sourceVersion.orEmpty()} ${parseConferenceVenue(paper.id)?.label.orEmpty()}")
    val authorsNorm = normalizeLibrarySearchText(paper.authors.joinToString(" "))
    val tagsNorm = normalizeLibrarySearchText((listOf(paper.task, paper.method) + paper.tags + taxonomyLabels).joinToString(" "))
    var score = 0
    if (phrase.isNotEmpty()) {
        if (titleNorm.contains(phrase)) score += 100
        if (idNorm.contains(phrase)) score += 80
    }
    for (token in tokens) {
        if (titleNorm.contains(token)) score += 40
        if (idNorm.contains(token)) score += 35
        if (tagsNorm.contains(token)) score += 20
        if (authorsNorm.contains(token)) score += 18
    }
    return score
}

internal data class WebsiteDirection(val ids:Set<String> = emptySet(),val subtree:Boolean=true,val primary:Boolean=false,val domain:String="all",val research:String="all",val unclassified:Boolean=false)
internal data class WebsiteLibraryCriteria(
    val source:String="",
    val task:String="",
    val method:String="",
    val minimum:String="",
    val query:String="",
    val personalHits:Set<String> = emptySet(),
    val cachedHits:Set<String> = emptySet(),
    val from:String="",
    val until:String="",
    val venue:String="",
    val resource:String="",
    val resourceBadges:Map<String, ResourceBadgeSignals> = emptyMap(),
    val cachedDemoIds:Set<String> = emptySet(),
)
internal data class PublishedGuideLink(val url:String,val title:String,val date:String,val score:Double?=null,val authors:List<String> = emptyList(),val paths:List<String> = emptyList(),val source:String="")
internal data class WebsiteLibraryView(val papers:List<Paper>,val counts:Map<String,Int>,val unclassified:Int,val facetCounts:Map<String,Int> = emptyMap(),val matchingGuides:Map<String,List<PublishedGuideLink>> = emptyMap(),val countTotal:Int=0)

/** Pure immutable display projection. Construct once per native catalog/record identity, never a source capability. */
internal class WebsiteLibraryIndex(val taxonomy:WebsiteTaxonomy?,private val sourcePapers:List<Paper>,check:()->Unit = {}) {
    private data class Guide(val nodes:List<WebsiteTaxonomy.Node>,val primary:Map<String,Set<String>>,val domain:String,val research:String,
        val source:String,val task:String,val method:String,val score:Double?,val search:List<String>,val status:String,val link:PublishedGuideLink?,val date:String,val permalink:String)
    private val recordArrays=sourcePapers.map{it.original?.optJSONArray("websiteTagRecords")}
    private val guides = buildGuides(check)
    private fun buildGuides(check: () -> Unit): Map<String, List<Guide>> {
        // Share repeated author names and taxonomy labels for this build only.
        val normalized = HashMap<String, String>()
        fun normalize(text: String): String {
            if (text.length > 80) return normalizeLibrarySearchText(text)
            return normalized[text] ?: normalizeLibrarySearchText(text).also {
                if (normalized.size < 4096) normalized[text] = it
            }
        }
        val pathLabels = HashMap<String, String>()
        val fields = listOf("title", "titleZh", "originalTitle", "summary", "task", "method", "date", "sourceKind", "permalink", "arxivId")
        val primaryFields = listOf("task" to "primaryTaskId", "method" to "primaryMethodId")
        return sourcePapers.associate { paper ->
            check()
            val venue = parseConferenceVenue(paper.id)?.label.orEmpty()
            paper.id to WebsiteTaxonomy.records(paper).map { row ->
                check()
                val classification = taxonomy?.classify(row)
                val nodes = classification?.concepts.orEmpty()
                val primary = linkedMapOf<String, Set<String>>()
                for ((facet, key) in primaryFields) {
                    val id = row.optString(key)
                    if (nodes.any { it.id == id && it.facet == facet }) primary[facet] = setOf(id)
                }
                val role = row.optJSONObject("primaryResearchRole")
                val classified = (row.optString("tagClassificationContract").isNotEmpty() ||
                    row.optString("taxonomyClassificationContract").isNotEmpty()) &&
                    classification?.status == "verified" && row.optString("researchType").isNotEmpty() &&
                    role != null && nodes.any { it.id == role.optString("conceptId") }
                if (classified) primary[role.optString("kind")] = setOf(role.optString("conceptId"))

                val citation = row.optJSONObject("citation")
                val authors = citation?.optJSONArray("authors")?.let { a -> List(a.length()) { a.optString(it) } }.orEmpty()
                val search = ArrayList<String>()
                fun add(text: String) { if (text.isNotEmpty()) search.add(normalize(text)) }
                add(paper.id)
                add(venue)
                for (key in fields) add(row.optString(key))
                row.optJSONArray("tags")?.let { tags -> for (i in 0 until tags.length()) add(tags.optString(i)) }
                for (author in authors) add(author)
                for (node in nodes) {
                    for (ancestor in node.ancestors) add(taxonomy!!.nodes.getValue(ancestor).label)
                    add(node.label)
                }

                val date = row.optString("date")
                val score = Paper.score(row.opt("score"))
                val permalink = row.optString("permalink")
                val link = runCatching { com.nanless.paperdigest.data.CatalogRepository.sameSite(row.getString("permalink")) }
                    .getOrNull()?.takeIf { it == paper.blogURL || it in paper.appearances }?.let { url ->
                        val labels = nodes.map { node ->
                            pathLabels.getOrPut(node.id) {
                                (node.ancestors + node.id).joinToString(" › ") { taxonomy!!.nodes.getValue(it).label }
                            }
                        }
                        PublishedGuideLink(url, row.optString("titleZh", row.optString("title")), date,
                            score, authors, labels, row.optString("sourceKind"))
                    }
                Guide(nodes, primary, if (classified) row.optString("domainScope") else "",
                    if (classified) row.optString("researchType") else "",
                    row.optString("sourceKind", citation?.optString("sourceKind", paper.sourceKind) ?: paper.sourceKind),
                    row.optString("task"), row.optString("method"), score, search,
                    classification?.status ?: "missing", link, date, permalink)
            }
        }
    }
    val tasks by lazy { guides.values.flatten().map{it.task}.filter{it.isNotBlank()}.distinct().sorted() }
    val methods by lazy { guides.values.flatten().map{it.method}.filter{it.isNotBlank()}.distinct().sorted() }
    val paths = run {
        val byNode = HashMap<String, List<WebsiteTaxonomy.Node>>()
        guides.mapValues { (_, rows) ->
            rows.flatMap { it.nodes }.distinctBy { it.id }.map { node ->
                byNode.getOrPut(node.id) { (node.ancestors + node.id).map { taxonomy!!.nodes.getValue(it) } }
            }
        }
    }
    val counts by lazy { paths.values.fold(linkedMapOf<String,Int>()){out,paths->paths.flatten().map{it.id}.toSet().forEach{out[it]=(out[it]?:0)+1};out} }
    val unclassified by lazy { sourcePapers.count{paths[it.id].isNullOrEmpty()} }

    private val initialCriteria = WebsiteLibraryCriteria()
    private val initialDirection = WebsiteDirection()
    private var initialView: WebsiteLibraryView? = null
    private val allVenues by lazy { collectConferenceVenues(sourcePapers) }
    fun venues(papers: List<Paper>) = if (papers === sourcePapers) allVenues else collectConferenceVenues(papers)
    fun preparedView(papers: List<Paper>, criteria: WebsiteLibraryCriteria, direction: WebsiteDirection, sort: String): WebsiteLibraryView? {
        // An unchanged tag array permits index reuse, but never reuse Paper
        // objects from another list, even when every ID still matches.
        if (papers !== sourcePapers || sort != "最新" || direction != initialDirection) return null
        if (criteria.copy(resourceBadges = emptyMap(), cachedDemoIds = emptySet()) != initialCriteria) return null
        return initialView
    }
    // Called on the constructing worker before publishing the index to Compose.
    fun warmDefaultView(check: () -> Unit = {}) {
        check()
        allVenues
        val filtered = select(sourcePapers, initialCriteria, initialDirection, check = check)
        check()
        val sorted = filtered.sortedForDisplay(this, "最新", "")
        check()
        initialView = sorted
    }
    fun hasSameSource(papers: List<Paper>, graph: WebsiteTaxonomy?): Boolean =
        taxonomy === graph && (papers === sourcePapers || papers.size == sourcePapers.size && papers.indices.all { i ->
            val old = sourcePapers[i]
            val next = papers[i]
            next.id == old.id && next.sourceKind == old.sourceKind && next.blogURL == old.blogURL &&
                next.appearances == old.appearances && next.original?.optJSONArray("websiteTagRecords") === recordArrays[i]
        })

    private fun ids(guide:Guide,facet:String,primary:Boolean):Set<String> = when {
        primary&&guide.primary.containsKey(facet)->guide.primary.getValue(facet)
        primary&&facet in setOf("task","method","scientific_topic","research_focus","artifact")->emptySet()
        else->guide.nodes.filter{it.facet==facet}.mapTo(linkedSetOf()){it.id}
    }
    private fun directionMatches(guide:Guide,direction:WebsiteDirection):Boolean {
        if(direction.domain!="all"&&(if(direction.domain=="unclassified")guide.domain.isNotEmpty()else guide.domain!=direction.domain))return false
        if(direction.research!="all"&&(if(direction.research=="unclassified")guide.research.isNotEmpty()else guide.research!=direction.research))return false
        if (direction.ids.isEmpty()) return true
        return direction.ids.groupBy{taxonomy?.nodes?.get(it)?.facet}.all{(facet,selected)->facet!=null&&selected.any{target->
            taxonomy?.nodes?.get(target)?.active==true&&ids(guide,facet,direction.primary).any{id->id==target||direction.subtree&&target in taxonomy.nodes.getValue(id).ancestors}
        }}
    }
    private fun ordinary(guide:Guide,paper:Paper,criteria:WebsiteLibraryCriteria,tokens:List<String>):Boolean =
        websiteDateMatches(guide.date,criteria.from,criteria.until)&&
            (criteria.source.isEmpty()||guide.source==criteria.source)&&
            (criteria.task.isEmpty()||guide.task==criteria.task)&&
            (criteria.method.isEmpty()||guide.method==criteria.method)&&
            (criteria.venue.isEmpty()||parseConferenceVenue(paper.id)?.key==criteria.venue)&&
            matchesMinimumScore(guide.score,criteria.minimum)&&
            matchesResourceFilter(paper,criteria.resource,criteria.resourceBadges,criteria.cachedDemoIds)&&
            (tokens.isEmpty()||paper.id in criteria.personalHits||paper.id in criteria.cachedHits||tokens.all{tok->guide.search.any{it.contains(tok)}})

    fun relevanceScore(paper: Paper, query: String, tokens: List<String> = tokenizeLibraryQuery(query)): Int {
        val labels = paths[paper.id]?.flatten()?.map { it.label }.orEmpty()
        return libraryRelevanceScore(paper, query, tokens, labels)
    }

    fun select(papers:List<Paper>,criteria:WebsiteLibraryCriteria,direction:WebsiteDirection,countFiltered:Boolean=false,countSubtree:Boolean=direction.subtree,check:()->Unit={}):WebsiteLibraryView {
        val tokens=tokenizeLibraryQuery(criteria.query)
        val counts=linkedMapOf<String,Int>();val facetCounts=linkedMapOf<String,Int>();val links=linkedMapOf<String,List<PublishedGuideLink>>();val results=ArrayList<Paper>();var unclassified=0;var countTotal=0
        val countDirection = if (countFiltered) direction else direction.copy(ids = emptySet(), unclassified = false)
        val countedNodes = HashSet<String>()
        val countedFacets = HashSet<String>()
        for(paper in papers) {
            check()
            val rows=guides[paper.id].orEmpty()
            if(rows.isEmpty()) {
                val eligible=websiteDateMatches(paper.date,criteria.from,criteria.until)&&
                    (criteria.source.isEmpty()||paper.sourceKind==criteria.source)&&
                    (criteria.task.isEmpty()||paper.task==criteria.task)&&
                    (criteria.method.isEmpty()||paper.method==criteria.method)&&
                    (criteria.venue.isEmpty()||parseConferenceVenue(paper.id)?.key==criteria.venue)&&
                    matchesMinimumScore(paper.score,criteria.minimum)&&
                    matchesResourceFilter(paper,criteria.resource,criteria.resourceBadges,criteria.cachedDemoIds)&&
                    (tokens.isEmpty()||paper.id in criteria.personalHits||paper.id in criteria.cachedHits||matchesLibrarySearch(paper,criteria.query,null))
                if(eligible){unclassified++;if(direction.ids.isEmpty()&&direction.domain in setOf("all","unclassified")&&direction.research in setOf("all","unclassified"))results+=paper};continue
            }
            val eligible=rows.filter{ordinary(it,paper,criteria,tokens)}
            if(eligible.isEmpty())continue
            // Counts respond to ordinary conditions and scope/role, not the selected nodes.
            countedNodes.clear()
            countedFacets.clear()
            var counted = false
            for (guide in eligible) {
                if (!directionMatches(guide, countDirection)) continue
                counted = true
                for (node in guide.nodes) {
                    if (direction.primary && node.id !in ids(guide, node.facet, true)) continue
                    countedFacets.add(node.facet)
                    countedNodes.add(node.id)
                    if (countSubtree) countedNodes.addAll(node.ancestors)
                }
            }
            if (counted) countTotal++
            for (id in countedNodes) counts[id] = (counts[id] ?: 0) + 1
            for (facet in countedFacets) facetCounts[facet] = (facetCounts[facet] ?: 0) + 1
            val missing=eligible.all{it.nodes.isEmpty()};if(missing)unclassified++
            val matched=eligible.filter{directionMatches(it,direction)}
            if((!direction.unclassified||missing)&&matched.isNotEmpty()){results+=paper;links[paper.id]=matched.mapNotNull{it.link}.distinctBy{it.url}}
        }
        return WebsiteLibraryView(results,counts,unclassified,facetCounts,links,countTotal)
    }
    fun matchingPermalinks(paper:Paper,criteria:WebsiteLibraryCriteria,direction:WebsiteDirection):List<String> {
        val tokens=tokenizeLibraryQuery(criteria.query)
        return guides[paper.id].orEmpty().filter{ordinary(it,paper,criteria,tokens)&&directionMatches(it,direction)}.map{it.permalink}.distinct()
    }
    // Compatibility helpers for the previously shipped single-node display tests.
    fun matches(id:String,category:String)=when(category){""->true;"unclassified"->paths[id].isNullOrEmpty();else->paths[id].orEmpty().any{path->path.any{it.id==category}}}
    fun matchesCriteria(paper:Paper,category:String,source:String,minimum:String,query:String,personalSearchHit:Boolean)=select(listOf(paper),WebsiteLibraryCriteria(source=source,minimum=minimum,query=query,personalHits=if(personalSearchHit)setOf(paper.id)else emptySet()),WebsiteDirection(ids=if(category !in setOf("","unclassified"))setOf(category)else emptySet(),unclassified=category=="unclassified")).papers.isNotEmpty()
    fun explanation(paper:Paper):String=when(guides[paper.id]?.firstOrNull()?.status){"withheld"->"网站暂缓展示该论文分类";"legacy"->"网站未提供已核验的多级分类";"unknown-version","unbound-version"->"缺少对应分类词表，请同步网站资料";"invalid-roles","invalid"->"网站分类暂不可验证，请同步后查看";else->"本机缺少网站分类资料，请同步已发布内容"}
}
internal typealias WebsiteFavoriteIndex = WebsiteLibraryIndex

internal fun websiteDateMatches(date:String,from:String,until:String):Boolean {
    if(from.isEmpty()&&until.isEmpty())return true
    fun valid(value:String)=value.matches(Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}"))&&runCatching{java.time.LocalDate.parse(value).year in 1..9999}.getOrDefault(false)
    return valid(date)&&(from.isEmpty()||valid(from)&&date>=from)&&(until.isEmpty()||valid(until)&&date<=until)&&(from.isEmpty()||until.isEmpty()||from<=until)
}

internal fun websiteDirectionFromJSON(value:JSONObject,taxonomy:WebsiteTaxonomy):WebsiteDirection {
    val scope=value.optString("scope","subtree");val role=value.optString("role","any");require(scope in setOf("subtree","direct")&&role in setOf("any","primary"))
    val domain=value.optString("domainScope","all");val research=value.optString("researchType","all")
    require(domain in setOf("all","unclassified","in-domain","cross-domain","adjacent-domain","out-of-domain"))
    require(research in setOf("all","unclassified","engineering","science","analysis","evaluation","resource","review","experience","position"))
    val facets=if(value.has("facets"))value.getJSONObject("facets")else JSONObject();val ids=linkedSetOf<String>()
    facets.keys().forEach{facet->require(facet in WebsiteTaxonomy.facets);val array=facets.getJSONArray(facet);for(i in 0 until array.length()){val id=array.get(i);require(id is String&&taxonomy.nodes[id]?.facet==facet&&taxonomy.nodes[id]?.active==true);ids+=id as String}}
    return WebsiteDirection(ids,scope=="subtree",role=="primary",domain,research)
}

internal fun WebsiteLibraryView.displayGuide(paper:Paper):PublishedGuideLink? {
    val matches = matchingGuides[paper.id].orEmpty()
    return matches.firstOrNull { it.url == paper.blogURL }
        ?: matches.minWithOrNull(compareByDescending<PublishedGuideLink> { it.date }.thenBy { it.url })
}

internal fun WebsiteLibraryView.sortedForDisplay(index:WebsiteLibraryIndex, order:String, query:String):WebsiteLibraryView {
    val links = papers.associate { it.id to displayGuide(it) }
    val byScore = compareByDescending<Paper> { paper ->
        val guide = links[paper.id]
        if (guide != null) guide.score ?: -1.0 else paper.score ?: -1.0
    }
    val byDate = compareByDescending<Paper> { links[it.id]?.date ?: it.date }.thenBy { it.id }
    val comparator = when {
        order == "相关度" && query.isNotBlank() -> {
            val tokens = tokenizeLibraryQuery(query)
            val scores = papers.associate { it.id to index.relevanceScore(it,query,tokens) }
            compareByDescending<Paper> { scores[it.id] ?: 0 }.then(byScore).then(byDate)
        }
        order == "评分" -> byScore.then(byDate)
        else -> byDate
    }
    return copy(papers = papers.sortedWith(comparator))
}
