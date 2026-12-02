# AssetsPlatform 本机入库 API

Node 服务默认地址为 `http://127.0.0.1:8768`。从当前站点读取本页并使用同一个地址发请求。接口无需登录。本机浏览器和 agent 看到同一份草稿。静态预览和 Python 服务只提供浏览入口。

## 默认素材范围

默认从用户自有或已获授权的源资产、Prefab 和导出文件中整理模型。下方提示词可以直接用作 Agent 的任务说明。

```text
把指定范围内可预览的完整模型整理进 AssetsPlatform。以完整 Prefab 或等价的模型根节点为单位，检查可见网格、骨骼、部件和层级是否齐全。角色的头、手、身体等子网格留在所属模型内，只有本身可独立使用的模型才单独入库。

随模型整理它实际引用的材质、着色器信息、贴图和动画。保留各材质槽与贴图的对应关系，动作要能绑定到该模型的骨骼。将可表达的材质和贴图写入自包含 GLB，有额外底色贴图或动作时，按材质槽或动画片段挂到对应版本。GLB 无法表达的专用着色器效果记在结果里。

默认范围限于可预览的模型和它的依赖。脚本、程序集、音频、独立配置等由用户明确提出时另行处理。筛掉不可预览、缺部件或只有元数据的条目。

先检查模型能否预览，核对贴图槽位和动作，再按下面的 API 保存草稿、校验和发布。最后汇报入库数量，以及因依赖缺失或格式不支持而跳过的项目。
```

## 入库接口

所有请求路径都以 `/api/v1/ingest-batches` 开头。下文的 `/{id}` 指此前返回的 `batchId`。

```sh
curl http://127.0.0.1:8768/api/v1/ingest-batches
```

| 操作 | 请求 |
| --- | --- |
| 查可入库目录 | 对集合地址发送 GET，返回 `projects`，每项包含 `projectId`、`datasetId` |
| 找草稿 | 对集合地址发送 GET，查询参数为 `projectId`、`datasetId`，返回 `limits` 和 `batches` |
| 新建草稿 | 对集合地址发送 POST，JSON 为 `{"projectId":"…","datasetId":"…"}` |
| 上传一个文件 | `PUT /{id}/files/{fileId}`，原始字节，使用下方文件头 |
| 查看草稿 | `GET /{id}`，返回 `revision`、`files`、`plan` 和当前校验状态 |
| 获取匹配建议 | `POST /{id}/suggest`，JSON 为 `{"revision":1,"plan":{…}}`，可省略 `plan` 使用保存过的计划 |
| 保存入库计划 | `PUT /{id}/plan`，JSON 为下方计划，带 `If-Match` |
| 校验 | `POST /{id}/validate`，JSON 为 `{"revision":1}`，返回 `validationId` 与 `issues` |
| 发布 | `POST /{id}/publish`，JSON 为 `{"revision":1,"validationId":"…"}`，带 `Idempotency-Key` |
| 移除文件或丢弃草稿 | `DELETE /{id}/files/{fileId}` 或 `DELETE /{id}`，带 `If-Match` |

上传时用 `Content-Type: application/octet-stream`，`X-File-Name` 填经过 `encodeURIComponent` 的文件名。可选的 `X-Relative-Path` 同样编码，从所选目录起算，末尾必须是文件名。模型和动作使用自包含 GLB，外置贴图使用 PNG 或 JPG。每个上传自选稳定的文件 ID，例如 `box-model`，重传同一文件沿用其 ID。上传成功仅表示已暂存，查看响应中的 `metadata.error` 和后续校验结果。

保存计划示例

```json
{
  "versions": [
    {"id":"standard","name":"木箱","label":"标准版","modelFileId":"box-model","tags":["道具","木制"],
      "shaders":[{"id":"team-toon-option","label":"项目卡通材质","materialIndex":0,"mode":"pbr","unityShaderId":"team-toon"}]}
  ],
  "bindings": [
    {"id":"wood-slot","fileId":"wood-image","versionId":"standard","kind":"texture","materialIndex":0,"channel":"baseColor"},
    {"id":"open-motion","fileId":"open-glb","versionId":"standard","kind":"animation","clipIndex":0}
  ]
}
```

- 从上传响应确认材质槽和动画索引。标签由调用方填写，每版最多 32 个，每个最长 32 个字符。
- 贴图通道支持 `baseColor`、`normal`、`metallicRoughness`、`emissive`。省略 `channel` 时按底色处理。着色器选项可声明 `pbr` 或 `unlit`，可选 `unityShaderId` 由目标 Unity 工程登记材质映射。上传文件只接收 GLB 和 PNG/JPG。
- JSON 请求使用 `Content-Type: application/json`。保存计划或删除时的 `If-Match` 使用带双引号的修订号，例如 `"1"`。遇到 `STALE_REVISION` 时先读取草稿。建议接口的 `fields` 用来填空，`candidates` 可交给人确认。
- 追加到已有模型时，在新建草稿的 JSON 中再传 `targetObjectId`。目标模型 ID 可从项目资产根的 `assets/objects-catalog.json` 或 `assets/ingested/index.json` 查到。
- 只需给已有版本补贴图、着色器或动作时，创建草稿同时传 `targetObjectId` 和 `targetVersionId`，使用响应中 `plan.versions[0]` 的 ID 保存计划和关联，不传 `modelFileId`。无显式版本的基础模型通常为 `base`，可以从该版本的「补充选项」链接确认实际 ID。发布会保留原模型与版本 ID。已存在的同类选项 ID 不可覆盖。
- 校验有 `error` 时处理完再发布。若要留给人确认，保存草稿并给对方发网页链接 `/ingest.html?project=<projectId>&dataset=<datasetId>&batch=<batchId>`。重试相同发布请求时沿用原来的 `Idempotency-Key`。
- 多批归档时，按批次限制分组并保存来源到批次 ID 的对应关系。中断后检查原批次并继续，同一文件在另一个批次重新发布会创建新的目录记录。
