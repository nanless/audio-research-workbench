package com.nanless.paperdigest.cloud

import java.io.File
import java.nio.file.Files
import org.json.JSONObject

internal object TransferPrivacy {
    const val personal = "收藏、待读、笔记、批注和阅读进度"
    const val research = "已保存导读、PDF、研究输入与回答、归档和导出文件"
    const val backup = "完整研究库，含个人笔记、批注、原件、研究回答、历史和用量"
    const val warning = "云端传输使用 HTTPS，文件没有额外端到端加密。自由文本可能含私人信息，请核对保存位置。"
    fun description(command:String,format:String) = when(command) {
        "cloud.syncPersonal" -> personal
        "cloud.syncWorkspace" -> "$personal，以及$research"
        "cloud.upload" -> backup
        "export.prepare" -> if (format=="backup") backup else "所选文件（$format），可能包含论文原件、研究内容或当前笔记"
        "retained.export.prepare","export.retained.prepare" -> "保留的原始快照或导出文件，可能包含私人资料"
        else -> null
    }

    // Local capability, never part of the backup profile or transport.
    private fun receipt(root: File) = File(root,"automatic-scope.json")
    private fun scope(target:String,epoch:String) = BackupCodec.hash("full-v1|$target|$epoch|$backup".toByteArray())
    fun authorize(root:File,target:String,epoch:String) {
        BackupCodec.checkedDirectory(root)
        BackupCodec.atomicJSON(receipt(root),JSONObject().put("digest",scope(target,epoch)))
    }
    fun revoke(root:File) {
        BackupCodec.checkedDirectory(root)
        Files.deleteIfExists(receipt(root).toPath())
    }
    fun authorized(root:File,target:String,epoch:String):Boolean = runCatching {
        val file=BackupCodec.checkedFile(root,receipt(root).name)
        require(file.length() in 1..512)
        JSONObject(String(com.nanless.paperdigest.data.JsonFiles.read(file,512))).getString("digest")==scope(target,epoch)
    }.getOrDefault(false)

    fun requireNoControlFields(personalRecord:JSONObject) {
        val forbidden=setOf("apikey","authorization","password","applicationpassword","accesstoken","refreshtoken","modelapikey","webdavpassword")
        listOfNotNull(personalRecord,personalRecord.optJSONObject("settings")).forEach { scope ->
            require(scope.keys().asSequence().none { it.lowercase().replace("_","").replace("-","") in forbidden }) {
                "个人设置中检测到受限连接字段，未生成传输文件。"
            }
        }
    }
}
