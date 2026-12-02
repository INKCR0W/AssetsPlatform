# 批量入库

运行 `npm start`，打开目录里的「批量入库」。Node 服务会自动发现可入库的索引目录，网页和 agent 都能在同一个本机服务上上传文件、编辑草稿、校验和发布。

[查看 Agent 接入说明](../apps/reviewer/agent.md)。服务运行时可直接读取 `/agent.md`。从 `GET /api/v1/ingest-batches` 获取实际启用的项目和数据集。

可一次选择多个文件或整个文件夹。界面按文件名和相对目录建议归属，明确匹配的空字段会自动填写，已有选择会保留。到「待确认」检查剩余条目，预览后校验并发布。所有本机客户端共用草稿箱，也可以通过草稿链接打开同一份计划。

草稿里可以删除错传的文件或丢弃整批。删除模型会移除对应版本，其附件仍可重新分配。删除后需要重新校验。系统只回收已无草稿或发布记录引用的文件。

从模型详情点「追加版本」可以给现有模型上传新 GLB 和附件。发布后新版本出现在原模型下，原版本的投票、评论和选配仍能按原版本查找。用户自己的 agent 可以在每个版本的 `tags` 提交标签，发布后进入目录搜索和筛选。

仅补贴图、着色器或动作时，在模型详情选到目标版本，再点「补充选项」。这条入口直接绑定已有版本，保留它的模型文件和标识。自动化调用同时传 `targetObjectId` 和 `targetVersionId`。[Agent 接口](../apps/reviewer/agent.md)

模型和动画使用自包含 GLB。外置 PNG/JPG 贴图可绑定到材质槽的底色、法线、金属粗糙度或自发光通道。着色器可登记 PBR 或无光照材质，也可登记目标 Unity 工程的自有着色器映射键。入库保留原始文件，网页使用轻量预览，选配导出读取原件。图片处理需要 Python 3 和 Pillow（9.1+）。[Unity 映射配置](UNITY-ASSET-IMPORT.md#使用项目专用着色器)

## 本机数据

默认数据写入用户目录下的 `.assets-platform`，不同的程序目录分别存放。可用 `ASSETS_STATE_DIR` 指定目录。如果原来通过 `ASSETS_INGEST_CONFIG` 启动，请继续使用原配置，原有草稿、文件和发布记录会从原状态目录读取。配置里的 `stateDir`、`projects` 仍生效。

服务在读取入库与共享评阅状态前取得独占锁。另一个进程如果指向同一状态库，会在读取或回收文件前停止启动。Windows 使用系统命名管道。Linux 和 macOS 需要 `flock`，或带 `fcntl` 的 Python 3。进程退出后由系统释放锁。

首次升级到带锁版本时，先停止使用该状态库的旧版服务，再启动新版本。受管状态的路径和现有数据格式可以继续使用。

每批最多 48 个文件、192 MiB、20 个模型版本和 80 个附件关联。最多同时保留 256 个未发布草稿，已发布批次继续提供结果和重试回执。状态文件上限为 16 MiB，文件总量上限为 2 GiB。服务监听本机 `127.0.0.1`。旧项目多批归档需要保存批次 ID，重复创建新批次会生成新的逻辑对象。

## 备份与恢复受管状态

停止本机服务后，在仓库根目录运行以下命令。备份使用启动服务时的 `ASSETS_STATE_DIR`、`ASSETS_INGEST_CONFIG` 和 `ASSETS_TEAM_CONFIG`。运行独立导入工作区时，通过 `--workspace` 指向其服务目录。

```sh
node scripts/state-backup.mjs backup --output D:/Backups/AssetsPlatform-01
node scripts/state-backup.mjs verify --backup D:/Backups/AssetsPlatform-01
node scripts/state-backup.mjs restore --backup D:/Backups/AssetsPlatform-01 --output D:/Backups/AssetsPlatform-Restore
```

备份包含已发布状态、草稿、关联原件和预览、发布回执，以及已配置的共享评阅。校验逐文件核对摘要和引用完整性。恢复仅写入新目录，命令输出该副本启动时所需的环境变量和值。原服务和恢复副本可使用不同的本机端口。

手动登记在工作区中的静态文件请随工作区另行保留。恢复时将静态工作区与受管状态副本配套使用，并打开受影响的目录验证其资源。本浏览器的个人审阅可另用「导出完整审阅快照」保存。 [审阅备份](PRODUCT-MANUAL.md#导入规则)
