# 在 Unity 中使用下载的模型

下载的 ZIP 按模型配置分目录。目录由项目、模型版本、导出文件和实际配置确定，清单里的先后顺序不影响路径。目录里的 `.glb` 内嵌选定的网格、材质、贴图和动画。`asset.json` 记录导入所需的模型、默认动作和项目专用材质映射。根目录的 `manifest.json` 保存可读的选配记录。

清单可同时选择多个项目。单一项目与数据集仍用 `asset-workbench-unity/1`，跨项目或数据集使用 `asset-workbench-unity/2`，每项带 `projectId` 与 `datasetId`。每个模型目录的 Unity 导入步骤相同。

1. 在目标工程的 Unity Package Manager 中按名称安装 `com.unity.cloud.gltfast`。Unity 2022.3.62f3 可使用 glTFast 6.14.1。若工程已配置其他 GLB 导入器，先确认 `.glb` 选中的导入器和团队约定一致。
2. 要自动生成带动画控制器的预制体，把 [Assets Platform 导入脚本](../scripts/unity/AssetsPlatformWorkbenchImporter.cs) 放入项目的 `Assets/Editor`。这一步每个目标工程只做一次。
3. 解压 ZIP，把需要使用的配置目录拖入 Unity **Project** 窗口的 **Assets**。保留同目录的 `asset.json`。安装导入脚本的工程会为配置生成 `*-Ready.prefab`。有动画的配置会生成控制器并接好导入的片段，进入播放模式时从默认状态开始。
4. 将 `*-Ready.prefab` 从 **Project** 拖入场景。只装 glTFast 的工程也可直接拖入 GLB 根资产，展开它可检查网格、材质、纹理和动画片段。

参见 Unity 的 [Editor 导入说明](https://docs.unity3d.com/Packages/com.unity.cloud.gltfast@6.14/manual/ImportEditor.html) 和 [glTFast 功能表](https://docs.unity3d.com/Packages/com.unity.cloud.gltfast@6.14/manual/features.html)。

## 使用项目专用着色器

为 `unityShaderId` 建立目标工程自己的 `Assets/Editor/AssetsPlatformShaders.json`。模板必须是该工程中已有的 `.mat`，取它的 `.meta` 中的 32 位 `guid`。把下例的 GUID 和 Shader 属性名换成目标工程的值。

```json
{
  "format": "asset-workbench-unity/shader-map/1",
  "shaders": [
    {
      "shaderId": "team-toon",
      "materialTemplateGuid": "0123456789abcdef0123456789abcdef",
      "baseColorTexture": "_BaseMap",
      "normalTexture": "_BumpMap"
    }
  ]
}
```

可登记 `baseColorTexture`、`normalTexture`、`metallicRoughnessTexture`、`occlusionTexture` 和 `emissiveTexture`。填写的是目标 Shader 的贴图属性，材质模板提供 Shader、关键字以及其他值。glTF 金属粗糙度贴图使用 B/G 通道，模板应按相同方式读取。需要迁移非底色通道时，为选项登记 PBR 回退。无光照 GLB 导入材质可能不提供这些通道。

网页显示登记的 PBR 或无光照材质。导入后，Unity 用项目模板替换选中的材质槽。若先导入再配置映射，选中 GLB 后运行 **Assets > AssetsPlatform > Prepare Model Prefab**。映射不可用时仍可取用便携 GLB。

## 验证一个下载包

在仓库根目录运行以下 PowerShell 命令，替换示例路径：

```powershell
./scripts/verify-unity-import.ps1 `
  -Archive 'D:/Downloads/assets-workbench.zip' `
  -UnityEditor 'C:/Program Files/Unity/Hub/Editor/2022.3.62f3/Editor/Unity.exe'
```

脚本使用隔离的临时 Unity 工程。Unity 需完成授权，首次运行需要能从 Unity Registry 下载包。验证会实例化模型并检查网格、材质、贴图和动画。普通配置还会检查 Ready 预制体中的 Animator 和默认动作。专用材质映射需在实际目标工程中验证，隔离验证会将这类条目标记为需要着色器映射。输出 `ASSET_IMPORT_PASS` 时表示当前隔离环境适用的检查通过。命令会打印临时工程路径，可在其中查阅 `Editor.log`。其他版本可用 `-UnityVersion` 和 `-GltfFastVersion` 指定。若系统盘空间不足，可用 `-ScratchRoot 'D:/'` 指定已有的临时目录。
