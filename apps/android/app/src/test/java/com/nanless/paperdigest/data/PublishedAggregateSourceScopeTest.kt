package com.nanless.paperdigest.data

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.UUID

/** Scope optimizes native decoding only; real manifest/shard/activation bytes remain mandatory. */
class PublishedAggregateSourceScopeTest {
 private fun fixture(test:(PublishedAggregateStore,PublishedAggregate,String,File,ByteArray)->Unit){
  val root=Files.createTempDirectory("aggregate-source-scope-").toFile().canonicalFile
  try {
   val rows=JSONArray().put(JSONObject().put("pageType","daily").put("permalink","/audio-paper-digest-blog/source-scope/").put("title","Synthetic source scope").put("date","2026-10-31"))
   val shard=OfflineFoundationJSON.encode(rows);val hash=sha256(shard);val shardFile=File(root,"index/$hash.json").apply{requireNotNull(parentFile).mkdirs();writeBytes(shard)}
   val manifest=OfflineFoundationJSON.encode(JSONObject().put("contract","paper-search-index-manifest-v1").put("recordCount",1).put("totalBytes",shard.size).put("shards",JSONArray().put(JSONObject().put("url","search-index/part-0001-${hash.take(12)}.json").put("sha256",hash).put("bytes",shard.size).put("recordCount",1))))
   val epoch=UUID.randomUUID().toString();val store=PublishedAggregateStore(root);val record=store.stage(manifest,epoch).records.single()
   val html="<div id='article-body' class='post-content'><p>Original scope source</p><a href='#original'>Original link</a><img src='https://arxiv.org/html/2610.00001v1/image.png' alt='Original image'/></div>".toByteArray()
   store.cacheDocument(html,record,record.sourceURL,"2026-10-31T00:00:00Z")
   test(store,record,epoch,shardFile,shard)
  }finally{root.deleteRecursively()}
 }
 @Test fun nativeCatalogIsDecodedOnceWithinCombinedReadAndNeverReusedAcrossCalls()=fixture { store,record,epoch,_,_->
  val one=store.withSourceReadScope {
   val first=store.load(record.source.manifestSHA256,epoch)!!
   val revisions=store.cachedRevisions(record);val document=store.cachedDocument(record,revisions.single().rawHTMLSHA256)
   assertTrue(document.getString("plainText").contains("Original scope source"))
   assertSame(first,store.load(record.source.manifestSHA256,epoch))
   assertNull(store.latestImageRendering(record,revisions.single().rawHTMLSHA256))
   first
  }
  assertNotSame(one,store.withSourceReadScope{store.load(record.source.manifestSHA256,epoch)!!})
 }
 @Test fun reusedRowIsPrivateAndStillRequiresCurrentShardBytes()=fixture { store,record,epoch,file,original->
  val timestamp=Files.getLastModifiedTime(file.toPath())
  store.withSourceReadScope {
   store.load(record.source.manifestSHA256,epoch)
   val bytes=store.originalRow(record)
   bytes.fill(0)
   assertEquals(record.source.normalizedRowSHA256,sha256(store.originalRow(record)))
   val impostor=record.copy(source=record.source.copy(rowIndex=1))
   assertThrows(IllegalArgumentException::class.java){store.originalRow(impostor)}
   file.writeBytes(original.copyOf().apply{this[0]=32})
   Files.setLastModifiedTime(file.toPath(),timestamp)
   assertThrows(IllegalArgumentException::class.java){store.originalRow(record)}
   file.writeBytes(original)
  }
 }

 @Test fun sourceShardChangedAfterReadIsRejectedBeforeTheCombinedResultCanEscape()=fixture { store,record,epoch,file,original->
  val failed=runCatching{store.withSourceReadScope {
   store.load(record.source.manifestSHA256,epoch)
   store.withSourceReadScope{store.cachedRevisions(record)}
   val changed=original.copyOf();changed[changed.lastIndex]=(changed.last().toInt() xor 1).toByte();file.writeBytes(changed)
   "must not return"
  }}
  assertTrue(failed.isFailure)
  file.writeBytes(original)
  assertNotNull(store.withSourceReadScope{store.load(record.source.manifestSHA256,epoch)})
 }
 @Test fun activationChangedAfterReadIsAlsoRejectedAndScopeIsAlwaysClosed()=fixture { store,record,epoch,file,_->
  val marker=File(requireNotNull(file.parentFile).parentFile,"aggregate-activations/${record.source.manifestSHA256}/$epoch.json")
  val original=marker.readBytes()
  assertTrue(runCatching{store.withSourceReadScope {
   store.load(record.source.manifestSHA256,epoch)
   marker.writeBytes(original+byteArrayOf(32))
  }}.isFailure)
  marker.writeBytes(original)
  assertNotNull(store.load(record.source.manifestSHA256,epoch))
 }
 @Test fun mutatedNativeCatalogCannotBecomeAReusablePassedJsonObject()=fixture { store,record,epoch,_,_->
  assertTrue(runCatching{store.withSourceReadScope {
   val catalog=store.load(record.source.manifestSHA256,epoch)!!
   @Suppress("UNCHECKED_CAST")
   (catalog.records as MutableList<PublishedAggregate>).clear()
  }}.isFailure)
  assertEquals(1,store.load(record.source.manifestSHA256,epoch)!!.records.size)
 }
 @Test fun anotherThreadCannotBorrowTheOwnersParsedCatalog()=fixture { store,record,epoch,_,_->
  store.withSourceReadScope {
   val owned=store.load(record.source.manifestSHA256,epoch)!!
   val foreign=java.util.concurrent.atomic.AtomicReference<PublishedAggregateCatalog>()
   val failure=java.util.concurrent.atomic.AtomicReference<Throwable>()
   val thread=Thread{try{foreign.set(store.load(record.source.manifestSHA256,epoch))}catch(error:Throwable){failure.set(error)}}
   thread.start();thread.join(10000);assertFalse(thread.isAlive);assertNull(failure.get())
   assertNotNull(foreign.get());assertNotSame(owned,foreign.get())
   assertSame(owned,store.load(record.source.manifestSHA256,epoch))
  }
 }

 @Test fun imagePlanReuseStillReReadsOriginalHtmlBeforeTheScopeReturns()=fixture { store,record,_,file,_->
  val raw=store.cachedRevisions(record).single().rawHTMLSHA256
  val original=File(requireNotNull(file.parentFile).parentFile,"aggregate-documents-android/${sha256(record.id.toByteArray())}/${record.source.manifestSHA256}/$raw/original.html")
  val bytes=original.readBytes()
  lateinit var first:AggregateImagePlan
  assertTrue(runCatching{store.withSourceReadScope {
   first=store.imagePlan(record,raw);assertSame(first,store.imagePlan(record,raw))
   original.writeBytes(bytes+byteArrayOf(32))
  }}.isFailure)
  original.writeBytes(bytes)
  assertNotSame(first,store.withSourceReadScope{store.imagePlan(record,raw)})
 }
 @Test fun aMutatedPlanCannotEscapeThePrivateSynchronousMemo()=fixture { store,record,_,_,_->
  val raw=store.cachedRevisions(record).single().rawHTMLSHA256
  assertTrue(runCatching{store.withSourceReadScope {
   val plan=store.imagePlan(record,raw)
   @Suppress("UNCHECKED_CAST") val slots=plan.slots as MutableList<AggregateImageSlot>
   slots[0]=slots[0].copy(alternative="tampered plan")
  }}.isFailure)
  assertEquals("Original image",store.withSourceReadScope{store.imagePlan(record,raw)}.slots.first().alternative)
 }


 @Test fun supplementalReferenceAppearingBeforeExitInvalidatesTheRead() = fixture { store,record,epoch,file,_ ->
  val root = requireNotNull(requireNotNull(file.parentFile).parentFile)
  val sha = record.source.manifestSHA256
  val manifest = File(root,"aggregate-manifests/$sha.json").readBytes()
  val extra = JSONObject().put("pageType","page").put("permalink","/audio-research-portal/review-extra/").put("title","Extra")
  assertThrows(IllegalArgumentException::class.java) {
   store.withSourceReadScope {
    assertEquals(1, store.load(sha,epoch)!!.records.size)
    assertEquals(2, PublishedAggregateStore(root).stage(manifest,epoch,listOf(extra)).records.size)
   }
  }
  assertEquals(2, store.withSourceReadScope { store.load(sha,epoch)!!.records.size })
 }

 @Test fun hashedShardStillRejectsDuplicateKeysAndTrailingTokens() = fixture { _,record,_,file,bytes ->
  val root = requireNotNull(requireNotNull(file.parentFile).parentFile)
  val manifest = File(root,"aggregate-manifests/${record.source.manifestSHA256}.json").readText()
  assertTrue(runCatching { PublishedAggregateReader.manifest((manifest + " {}").toByteArray()) }.isFailure)
  for (text in listOf(String(bytes) + " []", String(bytes).replaceFirst("{","{\"pageType\":\"paper\","))) {
   val shard = text.toByteArray()
   val hash = sha256(shard)
   val m = JSONObject(manifest).put("totalBytes", shard.size)
   m.getJSONArray("shards").getJSONObject(0).put("bytes",shard.size).put("sha256",hash)
    .put("url","search-index/part-0001-${hash.take(12)}.json")
   val raw = m.toString().toByteArray()
   assertEquals(hash, PublishedAggregateReader.manifest(raw).shards.single().sha256)
   assertTrue(runCatching { PublishedAggregateReader.read(raw) { shard } }.isFailure)
  }
 }

 @Test fun warmBaseRequiresEveryShardAndActivationAndCannotLeakMutableRows() = fixture { _,record,epoch,file,bytes ->
  val root = requireNotNull(requireNotNull(file.parentFile).parentFile)
  val decoder = PublishedAggregateStore.BaseDecoder()
  fun store() = PublishedAggregateStore(root, decoder)
  val sha = record.source.manifestSHA256
  val first = store().load(sha, epoch)!!
  val next = store()
  next.withSourceReadScope {
   val loaded = next.load(sha, epoch)!!
   assertEquals(first, loaded)
   assertNotSame(first, loaded)
   assertNotSame(first.records.single(), loaded.records.single())
   next.originalRow(record).fill(0)
  }
  val changed = bytes.copyOf().apply { this[0] = 32 }
  val time = Files.getLastModifiedTime(file.toPath())
  file.writeBytes(changed)
  Files.setLastModifiedTime(file.toPath(), time)
  assertThrows(IllegalArgumentException::class.java) { store().load(sha, epoch) }
  file.writeBytes(bytes)
  val marker = File(root,"aggregate-activations/$sha/$epoch.json")
  val original = marker.readBytes()
  marker.writeText("{}")
  assertTrue(runCatching { store().load(sha,epoch) }.isFailure)
  marker.writeBytes(original)
  assertNull(store().load(sha,UUID.randomUUID().toString()))
  val finalStore = store()
  assertThrows(IllegalArgumentException::class.java) {
   finalStore.withSourceReadScope {
    assertEquals(first,finalStore.load(sha,epoch))
    assertEquals(record.source.normalizedRowSHA256,sha256(finalStore.originalRow(record)))
    file.writeBytes(changed)
   }
  }
 }

 @Test fun activationSidecarAndSupplementalRefRejectDuplicateKeysAndTrailingValues() = fixture { store,record,epoch,file,_ ->
  val root = requireNotNull(requireNotNull(file.parentFile).parentFile)
  val sha = record.source.manifestSHA256
  val manifest = File(root,"aggregate-manifests/$sha.json").readBytes()
  val extra = JSONObject().put("pageType","page").put("permalink","/audio-research-portal/review-extra/").put("title","Extra")
  store.stage(manifest,epoch,listOf(extra))
  for (path in listOf("aggregate-activations/$sha/$epoch.json", "aggregate-pages-refs/$sha.json", "aggregate-index/$sha.json")) {
   val target = File(root,path)
   val valid = target.readText()
   for (invalid in listOf(valid + " {}", valid.replaceFirst("{", "{\"snapshotSHA256\":\"$sha\","))) {
    target.writeText(invalid)
    assertTrue(path, runCatching { store.load(sha,epoch) }.isFailure)
   }
   target.writeText(valid)
   assertEquals(2, store.load(sha,epoch)!!.records.size)
  }
 }
}
