using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEditor.Animations;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace AssetsPlatform.Tools
{
    public sealed class WorkbenchPrefabImporter : AssetPostprocessor
    {
        internal const string LegacyConfigurationFormat = "asset-workbench-unity/configuration/1";
        internal const string CompactConfigurationFormat = "asset-workbench-unity/configuration/2";
        internal const string UnityMaterialConfigurationFormat = "asset-workbench-unity/configuration/3";
        internal const string ShaderMapPath = "Assets/Editor/AssetsPlatformShaders.json";
        private const string ShaderMapFormat = "asset-workbench-unity/shader-map/1";
        private const int MaxJsonBytes = 64 * 1024;
        private const int MaxMaterialCount = 2048;
        private const int MaxAnimationCount = 1024;
        private static readonly Regex shaderIdPattern = new Regex(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,79}\z");
        private static readonly Regex materialMarkerSuffixPattern = new Regex(@"\A_[0-9]+\z");
        private static readonly HashSet<string> pendingModels = new HashSet<string>(StringComparer.Ordinal);

        [Serializable]
        private sealed class Configuration
        {
            public string format;
            public string model;
            public string[] animations;
            public string defaultClipName;
            public int animationCount = -1;
            public string defaultClipNameSha256;
            public string modelSha256;
            public UnityMaterial[] unityMaterials;
        }

        [Serializable]
        private sealed class UnityMaterial
        {
            public int materialIndex = -1;
            public string materialMarker;
            public string shaderId;
        }

        [Serializable]
        private sealed class ShaderMap
        {
            public string format;
            public ShaderMapping[] shaders;
        }

        [Serializable]
        private sealed class ShaderMapping
        {
            public string shaderId;
            public string materialTemplateGuid;
            public string baseColorTexture;
            public string normalTexture;
            public string metallicRoughnessTexture;
            public string occlusionTexture;
            public string emissiveTexture;

            public IEnumerable<(string Source, string Target, GltfTexture Declaration)> TextureBindings(GltfMaterial material)
            {
                yield return ("baseColorTexture", baseColorTexture, material.pbrMetallicRoughness?.baseColorTexture);
                yield return ("normalTexture", normalTexture, material.normalTexture);
                yield return ("metallicRoughnessTexture", metallicRoughnessTexture,
                    material.pbrMetallicRoughness?.metallicRoughnessTexture);
                yield return ("occlusionTexture", occlusionTexture, material.occlusionTexture);
                yield return ("emissiveTexture", emissiveTexture, material.emissiveTexture);
            }
        }

        [Serializable]
        private sealed class GltfDocument
        {
            public GltfMaterial[] materials;
        }

        [Serializable]
        private sealed class GltfMaterial
        {
            public string name;
            public GltfPbrMaterial pbrMetallicRoughness;
            public GltfTexture normalTexture;
            public GltfTexture occlusionTexture;
            public GltfTexture emissiveTexture;
            public GltfMaterialExtras extras;
        }

        [Serializable]
        private sealed class GltfMaterialExtras
        {
            public GltfUnityShader assetPlatformUnityShader;
        }

        [Serializable]
        private sealed class GltfUnityShader
        {
            public string shaderId;
        }

        [Serializable]
        private sealed class GltfPbrMaterial
        {
            public GltfTexture baseColorTexture;
            public GltfTexture metallicRoughnessTexture;
        }

        [Serializable]
        private sealed class GltfTexture
        {
            public int index = -1;
        }

        private sealed class MaterialPlan
        {
            public Material Source;
            public Material Template;
            public string OutputPath;
            public readonly Dictionary<string, Texture> Textures = new Dictionary<string, Texture>();
        }

        private static void OnPostprocessAllAssets(string[] importedAssets, string[] deletedAssets,
            string[] movedAssets, string[] movedFromAssetPaths)
        {
            foreach (var path in importedAssets.Concat(movedAssets))
            {
                if (Path.GetExtension(path).Equals(".glb", StringComparison.OrdinalIgnoreCase))
                    pendingModels.Add(path);
                else if (Path.GetFileName(path) == "asset.json")
                {
                    var configuration = ReadConfiguration(path);
                    if (configuration != null)
                        pendingModels.Add(Combine(Path.GetDirectoryName(path), Path.GetFileName(configuration.model)));
                }
            }
            if (pendingModels.Count == 0) return;
            EditorApplication.delayCall -= PreparePending;
            EditorApplication.delayCall += PreparePending;
        }

        [MenuItem("Assets/AssetsPlatform/Prepare Model Prefab")]
        private static void PrepareSelection()
        {
            foreach (var guid in Selection.assetGUIDs)
                pendingModels.Add(AssetDatabase.GUIDToAssetPath(guid));
            PreparePending();
        }

        [MenuItem("Assets/AssetsPlatform/Prepare Model Prefab", true)]
        private static bool HasSelectedModel() =>
            Selection.assetGUIDs.Any(guid => Path.GetExtension(AssetDatabase.GUIDToAssetPath(guid))
                .Equals(".glb", StringComparison.OrdinalIgnoreCase));

        private static void PreparePending()
        {
            var models = pendingModels.ToArray();
            pendingModels.Clear();
            foreach (var model in models)
            {
                try { EnsurePrefab(model); }
                catch (Exception error) { Debug.LogWarning($"AssetsPlatform: {model}: {error.Message}"); }
            }
        }

        public static string EnsurePrefab(string assetPath)
        {
            if (!IsProjectAsset(assetPath) || !assetPath.EndsWith(".glb", StringComparison.OrdinalIgnoreCase))
                return null;

            var directory = Path.GetDirectoryName(assetPath);
            var configuration = ReadConfiguration(Combine(directory, "asset.json"));
            if (configuration == null || Path.GetFileName(configuration.model) != Path.GetFileName(assetPath))
                return null;

            var model = AssetDatabase.LoadMainAssetAtPath(assetPath) as GameObject;
            if (!model) return null;

            var declarations = configuration.format == UnityMaterialConfigurationFormat
                ? ReadMaterialDeclarations(assetPath, configuration) : null;
            var stem = Path.GetFileNameWithoutExtension(assetPath);
            var prefabPath = Combine(directory, stem + "-Ready.prefab");
            var controllerPath = Combine(directory, stem + "-Animations.controller");
            if (AssetExists(prefabPath))
                return IsVariantOf(prefabPath, assetPath) ? prefabPath : null;
            if (AssetExists(controllerPath)) return null;

            var clips = AssetDatabase.LoadAllAssetsAtPath(assetPath).OfType<AnimationClip>().ToArray();
            var defaultClip = FindDefaultClip(configuration, clips);
            if (clips.Any(clip => clip.legacy))
                throw new InvalidDataException("Use the glTFast Mecanim animation import setting to prepare the prefab.");
            var materialPlans = declarations == null ? Array.Empty<MaterialPlan>() :
                PlanUnityMaterials(assetPath, model, configuration.unityMaterials, declarations);

            AnimatorController controller = null;
            var createdMaterials = new Dictionary<Material, Material>();
            var scene = EditorSceneManager.NewPreviewScene();
            try
            {
                var instance = PrefabUtility.InstantiatePrefab(model, scene) as GameObject;
                if (!instance) throw new InvalidDataException("The imported GLB cannot be instantiated as a prefab.");
                if (materialPlans.Length > 0)
                    ApplyUnityMaterials(instance, materialPlans, createdMaterials);
                if (clips.Length > 0)
                {
                    var animator = FindAnimator(instance);
                    controller = AnimatorController.CreateAnimatorControllerAtPath(controllerPath);
                    if (!controller) throw new IOException("Unity could not create the animation controller.");
                    BindClips(controller, clips, defaultClip);
                    animator.runtimeAnimatorController = controller;
                }
                PrefabUtility.SaveAsPrefabAsset(instance, prefabPath, out bool saved);
                if (!saved) throw new IOException("Unity could not save the prepared prefab.");
                return prefabPath;
            }
            catch
            {
                if (controller && AssetDatabase.LoadAssetAtPath<AnimatorController>(controllerPath) == controller)
                    AssetDatabase.DeleteAsset(controllerPath);
                foreach (var material in createdMaterials.Values)
                {
                    var path = AssetDatabase.GetAssetPath(material);
                    if (!string.IsNullOrEmpty(path)) AssetDatabase.DeleteAsset(path);
                    else UnityEngine.Object.DestroyImmediate(material);
                }
                throw;
            }
            finally
            {
                EditorSceneManager.ClosePreviewScene(scene);
            }
        }

        private static GltfMaterial[] ReadMaterialDeclarations(string assetPath, Configuration configuration)
        {
            if (!HasValidCompactAnimationSettings(configuration) || !IsDigest(configuration.modelSha256, 64) ||
                configuration.unityMaterials == null || configuration.unityMaterials.Length == 0 ||
                configuration.unityMaterials.Length > MaxMaterialCount)
                throw new InvalidDataException("Invalid AssetsPlatform Unity material configuration.");

            using var reader = new BinaryReader(File.OpenRead(assetPath));
            var stream = reader.BaseStream;
            using var sha = SHA256.Create();
            if (stream.Length < 28 || stream.Length > 64L * 1024 * 1024 ||
                HexDigest(sha.ComputeHash(stream)) != configuration.modelSha256)
                throw new InvalidDataException("The GLB content does not match asset.json.");
            stream.Position = 0;
            if (reader.ReadUInt32() != 0x46546c67 || reader.ReadUInt32() != 2 || reader.ReadUInt32() != stream.Length)
                throw new InvalidDataException("Expected a GLB 2.0 file.");
            var jsonBytes = reader.ReadUInt32();
            if (reader.ReadUInt32() != 0x4e4f534a || jsonBytes == 0 || jsonBytes > 8 * 1024 * 1024 ||
                jsonBytes > stream.Length - stream.Position)
                throw new InvalidDataException("The GLB material declaration is invalid.");
            var materials = JsonUtility.FromJson<GltfDocument>(Encoding.UTF8.GetString(reader.ReadBytes((int)jsonBytes)))?.materials;
            if (materials == null || materials.Length > MaxMaterialCount)
                throw new InvalidDataException("The GLB has no usable material declarations.");

            var indices = new HashSet<int>();
            var markers = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var material in configuration.unityMaterials)
            {
                if (material == null || material.materialIndex < 0 || material.materialIndex >= materials.Length ||
                    !indices.Add(material.materialIndex) || !HasMaterialMarker(material) || !markers.Add(material.materialMarker) ||
                    materials[material.materialIndex]?.name != material.materialMarker ||
                    !shaderIdPattern.IsMatch(material.shaderId ?? string.Empty))
                    throw new InvalidDataException("A Unity material mapping does not identify a unique declared GLB slot.");
                if (materials[material.materialIndex].extras?.assetPlatformUnityShader?.shaderId != material.shaderId)
                    throw new InvalidDataException($"The shader ID in asset.json differs from GLB slot {material.materialIndex}.");
            }
            return materials;
        }

        private static bool HasMaterialMarker(UnityMaterial material)
        {
            var prefix = $"AssetsPlatformMaterial_{material.materialIndex}";
            return material.materialMarker == prefix || (material.materialMarker?.Length <= 128 &&
                material.materialMarker.StartsWith(prefix, StringComparison.Ordinal) &&
                materialMarkerSuffixPattern.IsMatch(material.materialMarker.Substring(prefix.Length)));
        }

        internal static void VerifyUnityMaterialConfiguration(string assetPath)
        {
            var configuration = ReadConfiguration(Combine(Path.GetDirectoryName(assetPath), "asset.json"));
            if (configuration?.format != UnityMaterialConfigurationFormat ||
                Path.GetFileName(configuration.model) != Path.GetFileName(assetPath))
                throw new InvalidDataException("The Unity material configuration must identify this GLB file.");
            ReadMaterialDeclarations(assetPath, configuration);
        }

        private static Dictionary<string, ShaderMapping> ReadShaderMap()
        {
            var file = new FileInfo(ShaderMapPath);
            if (!IsProjectAsset(ShaderMapPath) || !file.Exists || file.Length > MaxJsonBytes)
                throw new InvalidDataException($"Configure a target-project shader map at {ShaderMapPath} before preparing this prefab.");
            ShaderMap map;
            try { map = JsonUtility.FromJson<ShaderMap>(File.ReadAllText(ShaderMapPath)); }
            catch (ArgumentException error)
            {
                throw new InvalidDataException($"Invalid AssetsPlatform shader map at {ShaderMapPath}.", error);
            }
            if (map?.format != ShaderMapFormat || map.shaders == null)
                throw new InvalidDataException($"Invalid AssetsPlatform shader map at {ShaderMapPath}.");
            var mappings = new Dictionary<string, ShaderMapping>(StringComparer.Ordinal);
            foreach (var shader in map.shaders)
            {
                if (shader == null || !shaderIdPattern.IsMatch(shader.shaderId ?? string.Empty) ||
                    !mappings.TryAdd(shader.shaderId, shader))
                    throw new InvalidDataException($"Invalid or repeated shader ID in {ShaderMapPath}.");
            }
            return mappings;
        }

        private static MaterialPlan[] PlanUnityMaterials(string modelPath, GameObject model,
            UnityMaterial[] bindings, GltfMaterial[] declarations)
        {
            var mappings = ReadShaderMap();
            var usedMaterials = model.GetComponentsInChildren<Renderer>(true)
                .SelectMany(renderer => renderer.sharedMaterials).Where(material => material).ToHashSet();
            var sourceMaterials = AssetDatabase.LoadAllAssetsAtPath(modelPath).OfType<Material>().ToLookup(mat => mat.name);
            var directory = Path.GetDirectoryName(modelPath);
            var stem = Path.GetFileNameWithoutExtension(modelPath);
            return bindings.Select(binding =>
            {
                if (!mappings.TryGetValue(binding.shaderId, out var mapping))
                    throw new InvalidDataException($"Map shader '{binding.shaderId}' in {ShaderMapPath} before preparing this prefab.");
                var templatePath = IsDigest(mapping.materialTemplateGuid, 32)
                    ? AssetDatabase.GUIDToAssetPath(mapping.materialTemplateGuid) : null;
                var template = IsProjectAsset(templatePath) && templatePath.EndsWith(".mat", StringComparison.OrdinalIgnoreCase)
                    ? AssetDatabase.LoadAssetAtPath<Material>(templatePath) : null;
                if (!template || !template.shader || template.shader.name == "Hidden/InternalErrorShader")
                    throw new InvalidDataException($"Shader '{binding.shaderId}' needs a usable project Material template GUID.");

                var matches = sourceMaterials[binding.materialMarker].Take(2).ToArray();
                if (matches.Length != 1 || !usedMaterials.Contains(matches[0]) ||
                    AssetDatabase.GetAssetPath(matches[0]) != modelPath)
                    throw new InvalidDataException($"glTFast did not import a unique used material for GLB slot {binding.materialIndex}.");
                var source = matches[0];
                var output = Combine(directory, $"{stem}-Material-{binding.materialIndex}.mat");
                if (AssetExists(output))
                    throw new IOException($"A file already occupies the generated material path {output}.");

                var plan = new MaterialPlan { Source = source, Template = template, OutputPath = output };
                var properties = new HashSet<string>(StringComparer.Ordinal);
                foreach (var (sourceProperty, targetProperty, declaration) in mapping.TextureBindings(declarations[binding.materialIndex]))
                {
                    if (string.IsNullOrEmpty(targetProperty)) continue;
                    if (!template.HasTexture(targetProperty) || !properties.Add(targetProperty))
                        throw new InvalidDataException($"Shader '{binding.shaderId}' has an invalid or repeated texture property '{targetProperty}'.");
                    // JsonUtility can materialize an absent texture object with its default index.
                    if (declaration == null || declaration.index < 0) continue;
                    var texture = source.HasTexture(sourceProperty) ? source.GetTexture(sourceProperty) : null;
                    if (!texture || AssetDatabase.GetAssetPath(texture) != modelPath)
                        throw new InvalidDataException($"glTFast did not import the embedded '{sourceProperty}' for slot {binding.materialIndex}.");
                    plan.Textures.Add(targetProperty, texture);
                }
                return plan;
            }).ToArray();
        }

        private static void ApplyUnityMaterials(GameObject instance, MaterialPlan[] plans,
            Dictionary<Material, Material> replacements)
        {
            foreach (var plan in plans)
            {
                var material = new Material(plan.Template) { name = Path.GetFileNameWithoutExtension(plan.OutputPath) };
                replacements.Add(plan.Source, material);
                foreach (var (property, texture) in plan.Textures)
                    material.SetTexture(property, texture);
                AssetDatabase.CreateAsset(material, plan.OutputPath);
                if (AssetDatabase.LoadAssetAtPath<Material>(plan.OutputPath) != material)
                    throw new IOException($"Unity could not create {plan.OutputPath}.");
            }
            foreach (var renderer in instance.GetComponentsInChildren<Renderer>(true))
            {
                var materials = renderer.sharedMaterials;
                var changed = false;
                for (var slot = 0; slot < materials.Length; slot++)
                {
                    if (!materials[slot] || !replacements.TryGetValue(materials[slot], out var material)) continue;
                    materials[slot] = material;
                    changed = true;
                }
                if (!changed) continue;
                renderer.sharedMaterials = materials;
                PrefabUtility.RecordPrefabInstancePropertyModifications(renderer);
            }
        }

        private static Animator FindAnimator(GameObject instance)
        {
            var animators = instance.GetComponentsInChildren<Animator>(true);
            if (animators.Length > 1)
                throw new InvalidDataException("The imported GLB has more than one animation root.");
            return animators.Length == 1 ? animators[0] : instance.AddComponent<Animator>();
        }

        private static AnimationClip FindDefaultClip(Configuration configuration, AnimationClip[] clips)
        {
            if (configuration.format != LegacyConfigurationFormat)
            {
                if (clips.Length != configuration.animationCount)
                    throw new InvalidDataException("The GLB importer did not produce the expected number of animation clips.");
                if (clips.Length == 0) return null;

                using var sha = SHA256.Create();
                var matches = clips.Where(clip =>
                    HexDigest(sha.ComputeHash(Encoding.UTF8.GetBytes(clip.name))) == configuration.defaultClipNameSha256
                ).Take(2).ToArray();
                if (matches.Length != 1)
                    throw new InvalidDataException("The GLB importer did not produce a unique matching default animation clip.");
                return matches[0];
            }

            if (clips.Length < configuration.animations.Length)
                throw new InvalidDataException("The GLB importer did not produce all selected animation clips.");
            if (string.IsNullOrEmpty(configuration.defaultClipName))
                return clips.FirstOrDefault(clip => clip.name == configuration.animations.FirstOrDefault());

            var legacyDefault = clips.SingleOrDefault(clip => clip.name == configuration.defaultClipName);
            if (legacyDefault == null)
                throw new InvalidDataException("The GLB importer did not produce the configured default animation clip.");
            return legacyDefault;
        }

        private static void BindClips(AnimatorController controller, AnimationClip[] clips, AnimationClip defaultClip)
        {
            var machine = controller.layers[0].stateMachine;
            AnimatorState first = null;
            foreach (var clip in clips)
            {
                var state = machine.AddState(clip.name);
                state.motion = clip;
                if (!first || clip == defaultClip) first = state;
            }
            machine.defaultState = first;
            AssetDatabase.SaveAssetIfDirty(controller);
        }

        private static bool IsVariantOf(string prefabPath, string modelPath)
        {
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(prefabPath);
            var source = prefab ? PrefabUtility.GetCorrespondingObjectFromSource(prefab) : null;
            return source && AssetDatabase.GetAssetPath(source) == modelPath;
        }

        private static bool AssetExists(string path) =>
            File.Exists(path) || Directory.Exists(path) || File.Exists(path + ".meta") ||
            !string.IsNullOrEmpty(AssetDatabase.AssetPathToGUID(path, AssetPathToGUIDOptions.OnlyExistingAssets));

        private static string Combine(string directory, string name) =>
            Path.Combine(directory ?? string.Empty, name).Replace('\\', '/');

        private static Configuration ReadConfiguration(string path)
        {
            if (!IsProjectAsset(path)) return null;
            try
            {
                var file = new FileInfo(path);
                if (!file.Exists || file.Length > MaxJsonBytes || file.Attributes.HasFlag(FileAttributes.ReparsePoint))
                    return null;
                var marker = new Configuration();
                JsonUtility.FromJsonOverwrite(File.ReadAllText(path), marker);
                if (!IsSafeRelativePath(marker.model) || !marker.model.EndsWith(".glb", StringComparison.OrdinalIgnoreCase))
                    return null;
                if (marker.format == LegacyConfigurationFormat)
                    return marker.animations != null ? marker : null;
                if (marker.format == UnityMaterialConfigurationFormat) return marker;
                return marker.format == CompactConfigurationFormat && HasValidCompactAnimationSettings(marker) ? marker : null;
            }
            catch (IOException) { return null; }
            catch (ArgumentException) { return null; }
        }

        private static bool HasValidCompactAnimationSettings(Configuration marker)
        {
            if (marker.animationCount < 0 || marker.animationCount > MaxAnimationCount) return false;
            var digest = marker.defaultClipNameSha256;
            // Unity's JSON decoder can represent null as an empty string.
            if (marker.animationCount == 0) return string.IsNullOrEmpty(digest);
            return IsDigest(digest, 64);
        }

        private static bool IsDigest(string value, int length) => value?.Length == length && value.All(character =>
            (character >= '0' && character <= '9') || (character >= 'a' && character <= 'f'));

        internal static string HexDigest(byte[] digest) => BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();

        private static bool IsSafeRelativePath(string path) =>
            !string.IsNullOrEmpty(path) && path.Split('/').All(segment =>
                segment.Length != 0 && segment != "." && segment != ".." &&
                segment == segment.Trim() && !segment.EndsWith(".", StringComparison.Ordinal) &&
                !segment.Any(character => char.IsControl(character) || "\\:*?\"<>|".Contains(character)));

        private static bool IsProjectAsset(string path)
        {
            if (!IsSafeRelativePath(path) || !path.StartsWith("Assets/", StringComparison.Ordinal))
                return false;
            var current = new DirectoryInfo(Path.GetDirectoryName(path));
            while (current != null)
            {
                if (!current.Exists || current.Attributes.HasFlag(FileAttributes.ReparsePoint)) return false;
                if (current.FullName.Equals(Application.dataPath.Replace('/', Path.DirectorySeparatorChar),
                    StringComparison.OrdinalIgnoreCase))
                    return !File.Exists(path) || !File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint);
                current = current.Parent;
            }
            return false;
        }
    }
}
