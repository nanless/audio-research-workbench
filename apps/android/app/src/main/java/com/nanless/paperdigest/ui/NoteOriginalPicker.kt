package com.nanless.paperdigest.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.nanless.paperdigest.cloud.NoteConflictItem
import kotlinx.coroutines.*

@Composable internal fun NoteOriginalPicker(controller: AppController, id:String, enabled:Boolean, restore:(String)->Unit) {
    val scope = rememberCoroutineScope()
    var files by remember(id) { mutableStateOf<List<String>?>(null) }
    var record by remember(id) { mutableStateOf<NoteConflictItem?>(null) }
    var error by remember(id) { mutableStateOf(false) }
    fun read(name:String?) {
        scope.launch {
            try {
                if (name == null) {
                    val list = controller.execute("cloud.noteOriginals",obj("paperID" to id)).getJSONArray("files")
                    files = List(list.length()) { list.getString(it) }
                } else {
                    val row = controller.execute("cloud.noteOriginal",obj("paperID" to id,"name" to name))
                    record = NoteConflictItem.fromJson(row.getJSONObject("original"))
                }
                error = false
            } catch (e:CancellationException) { throw e }
            catch (_:Exception) { error=true }
        }
    }
    TextButton({read(null)}) { Text("查看本机保留的冲突原稿") }
    if (error) Text("冲突原稿未能核验，当前笔记未改动。")
    files?.let { names ->
        fun close() { files=null;record=null }
        AlertDialog(onDismissRequest=::close,title={Text("本机冲突原稿")},text={
            Column(Modifier.heightIn(max=400.dp).verticalScroll(rememberScrollState())) {
                if(names.isEmpty()) Text("当前资料库没有这篇论文的冲突原稿。")
                record?.let { item ->
                    val versions = listOf("处理前本机稿" to item.localNote) +
                        if(item.heads.isEmpty()) item.allRemoteCandidates().map { it.remoteDeviceId to it.remoteNote }
                        else item.heads.map { it.device + " · " + it.revision to it.text }
                    versions.forEach { (label,text) ->
                        Text(label)
                        SelectionContainer { Text(text ?: "此版本为删除记录") }
                        if (text!=null) TextButton({restore(text);close()},enabled=enabled) {
                            Text(if(text.isEmpty()) "载入空白草稿，确认保存后清空" else "载入草稿，核对后另行保存")
                        }
                    }
                } ?: names.forEachIndexed { n,name -> TextButton({read(name)}) { Text("第 ${n+1} 份 · ${name.take(8)}") } }
            }
        },confirmButton={TextButton(::close){Text("关闭")}})
    }
}
