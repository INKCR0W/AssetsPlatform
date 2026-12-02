using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using UnityEditor;
using UnityEditor.Animations;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace AssetsPlatform.Tools
{
    public static class VerifyAssetImport
    {
        [Serializable]
        private sealed class GlbDeclaration
        {
            public NamedItem[] animations;
            public int scene = -1;
            public SceneDeclaration[] scenes;
            public NodeDeclaration[] nodes;
            public MeshDeclaration[] meshes;
            public MaterialDeclaration[] materials;
        }

        [Serializable]
        private sealed class SceneDeclaration
        {
            public int[] nodes;
        }

        [Serializable]
        private sealed class NodeDeclaration
        {
            public int mesh = -1;
            public int[] children;
        }

        [Serializable]
        private sealed class MeshDeclaration
        {
            public PrimitiveDeclaration[] primitives;
        }

        [Serializable]
        private sealed class PrimitiveDeclaration
        {
            public int material = -1;
        }

        [Serializable]
        private sealed class MaterialDeclaration
        {
            public MaterialExtensions extensions;
            public PbrMaterialDeclaration pbrMetallicRoughness;
            public TextureReference normalTexture;
            public TextureReference occlusionTexture;
            public TextureReference emissiveTexture;

            public bool HasEffectiveTexture()
            {
                if (pbrMetallicRoughness?.baseColorTexture?.index >= 0) return true;
                if (extensions?.KHR_materials_unlit != null) return false;
                return pbrMetallicRoughness?.metallicRoughnessTexture?.index >= 0 || normalTexture?.index >= 0 ||
                    occlusionTexture?.index >= 0 || emissiveTexture?.index >= 0;
            }
        }

        [Serializable]
        private sealed class MaterialExtensions
        {
            // JsonUtility reads a present JSON object as an empty string and a missing field as null.
            public string KHR_materials_unlit;
        }

        [Serializable]
        private sealed class PbrMaterialDeclaration
        {
            public TextureReference baseColorTexture;
            public TextureReference metallicRoughnessTexture;
        }

        [Serializable]
        private sealed class TextureReference
        {
            public int index = -1;
        }

        [Serializable]
        private sealed class NamedItem
        {
            public string name;
        }

        [Serializable]
        private sealed class Configuration
        {
            public string format;
            public string[] animations;
            public string defaultClipName;
            public string defaultClipNameSha256;
        }

        public static void Run()
        {
            var paths = Directory.GetFiles("Assets/Imported", "*.glb", SearchOption.AllDirectories);
            if (paths.Length == 0)
                throw new InvalidDataException("No GLB files were staged for verification.");

            EditorSceneManager.NewScene(NewSceneSetup.EmptyScene);
            foreach (var path in paths.OrderBy(path => path, StringComparer.Ordinal))
                Verify(path.Replace(Path.DirectorySeparatorChar, '/'));

            Debug.Log($"ASSET_IMPORT_PASS {paths.Length}");
        }

        private static void Verify(string path)
        {
            var declaration = ReadDeclaration(path);
            var imported = AssetDatabase.LoadMainAssetAtPath(path) as GameObject;
            if (imported == null)
                throw new InvalidDataException($"{path}: expected an imported GameObject. Check Unity glTFast installation.");

            var instance = PrefabUtility.InstantiatePrefab(imported) as GameObject;
            if (instance == null)
                throw new InvalidDataException($"{path}: imported GameObject could not be instantiated.");

            try
            {
                var regularMeshes = instance.GetComponentsInChildren<MeshFilter>(true).Select(filter => filter.sharedMesh);
                var skinnedMeshes = instance.GetComponentsInChildren<SkinnedMeshRenderer>(true).Select(renderer => renderer.sharedMesh);
                int meshes = regularMeshes.Concat(skinnedMeshes).Count(mesh => mesh != null && mesh.vertexCount > 0);
                if (meshes == 0)
                    throw new InvalidDataException($"{path}: imported prefab has no usable mesh.");

                var materials = instance.GetComponentsInChildren<Renderer>(true)
                    .SelectMany(renderer => renderer.sharedMaterials).Where(material => material != null).Distinct().ToArray();
                if (materials.Length == 0 || materials.Any(material => material.shader == null || material.shader.name == "Hidden/InternalErrorShader"))
                    throw new InvalidDataException($"{path}: imported prefab is missing usable materials or shaders.");

                int textures = materials.SelectMany(material => material.GetTexturePropertyNames().Select(property => material.GetTexture(property)))
                    .Where(texture => texture != null && AssetDatabase.GetAssetPath(texture) == path).Distinct().Count();
                if (textures == 0 && SceneUsesEffectiveTexture(declaration))
                    throw new InvalidDataException($"{path}: the GLB scene uses textures but imported materials have none assigned.");

                var clips = AssetDatabase.LoadAllAssetsAtPath(path).OfType<AnimationClip>()
                    .Where(clip => clip.length > 0 && (AnimationUtility.GetCurveBindings(clip).Length > 0 ||
                        AnimationUtility.GetObjectReferenceCurveBindings(clip).Length > 0)).ToArray();
                VerifyClips(declaration, clips, path);
                string ready = VerifyReadyPrefab(path, declaration, clips);
                Debug.Log($"ASSET_IMPORT_MODEL {path} meshes={meshes} materials={materials.Length} textures={textures} clips={clips.Length}{ready}");
            }
            finally
            {
                UnityEngine.Object.DestroyImmediate(instance);
            }
        }

        private static bool SceneUsesEffectiveTexture(GlbDeclaration model)
        {
            var scenes = model.scenes ?? Array.Empty<SceneDeclaration>();
            var scene = scenes.ElementAtOrDefault(Math.Max(0, model.scene));
            var nodes = model.nodes ?? Array.Empty<NodeDeclaration>();
            var meshes = model.meshes ?? Array.Empty<MeshDeclaration>();
            var materials = model.materials ?? Array.Empty<MaterialDeclaration>();
            var pending = new Stack<int>(scene?.nodes ?? Array.Empty<int>());
            var visited = new HashSet<int>();
            while (pending.Count > 0)
            {
                int index = pending.Pop();
                if (!visited.Add(index)) continue;
                var node = nodes.ElementAtOrDefault(index);
                if (node == null) continue;
                var mesh = meshes.ElementAtOrDefault(node.mesh);
                if (mesh?.primitives != null && mesh.primitives.Any(primitive =>
                    primitive != null && materials.ElementAtOrDefault(primitive.material)?.HasEffectiveTexture() == true))
                    return true;
                foreach (int child in node.children ?? Array.Empty<int>()) pending.Push(child);
            }
            return false;
        }

        private static string VerifyReadyPrefab(string path, GlbDeclaration declaration, AnimationClip[] clips)
        {
            string configurationPath = Path.Combine(Path.GetDirectoryName(path), "asset.json");
            if (!File.Exists(configurationPath))
                return "";
            var config = JsonUtility.FromJson<Configuration>(File.ReadAllText(configurationPath));
            bool nativeMaterials = config?.format == WorkbenchPrefabImporter.UnityMaterialConfigurationFormat;
            if (nativeMaterials && !File.Exists(WorkbenchPrefabImporter.ShaderMapPath))
            {
                WorkbenchPrefabImporter.VerifyUnityMaterialConfiguration(path);
                return " readyPrefab=requires-target-shader-map";
            }
            bool compact = nativeMaterials || config?.format == WorkbenchPrefabImporter.CompactConfigurationFormat;
            if (!compact && config?.format != WorkbenchPrefabImporter.LegacyConfigurationFormat)
                return "";

            string prefabPath = WorkbenchPrefabImporter.EnsurePrefab(path);
            if (string.IsNullOrEmpty(prefabPath))
                throw new InvalidDataException($"{path}: could not prepare the Ready prefab.");
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(prefabPath);
            var instance = prefab == null ? null : PrefabUtility.InstantiatePrefab(prefab) as GameObject;
            if (instance == null)
                throw new InvalidDataException($"{path}: expected a generated Ready prefab.");

            try
            {
                var authored = declaration.animations ?? Array.Empty<NamedItem>();
                if (compact && clips.Length != authored.Length)
                    throw new InvalidDataException($"{path}: Ready prefab was generated with unexpected animation clips.");
                if (clips.Length == 0)
                {
                    if (compact && instance.GetComponentsInChildren<Animator>(true).Any(animator => animator.runtimeAnimatorController))
                        throw new InvalidDataException($"{path}: Ready prefab has a controller despite an empty animation set.");
                    return " readyPrefab=yes animatorClips=0";
                }
                var animator = instance.GetComponentInChildren<Animator>(true);
                var controller = animator?.runtimeAnimatorController as AnimatorController;
                if (controller == null || (compact && controller.animationClips.Length != authored.Length) ||
                    clips.Any(clip => !controller.animationClips.Contains(clip)))
                    throw new InvalidDataException($"{path}: Ready prefab Animator is missing imported clips.");

                var defaultClip = controller.layers.FirstOrDefault()?.stateMachine.defaultState?.motion as AnimationClip;
                if (defaultClip == null || !MatchesDefaultClip(config, defaultClip, clips, compact))
                    throw new InvalidDataException($"{path}: Ready prefab Animator has the wrong default clip.");

                return $" readyPrefab=yes animatorClips={controller.animationClips.Length}";
            }
            finally
            {
                UnityEngine.Object.DestroyImmediate(instance);
            }
        }

        private static bool MatchesDefaultClip(Configuration config, AnimationClip defaultClip,
            AnimationClip[] clips, bool compact)
        {
            if (compact)
            {
                using var sha = SHA256.Create();
                return WorkbenchPrefabImporter.HexDigest(sha.ComputeHash(Encoding.UTF8.GetBytes(defaultClip.name))) ==
                    config.defaultClipNameSha256;
            }
            var expected = string.IsNullOrEmpty(config.defaultClipName)
                ? (config.animations ?? Array.Empty<string>()).FirstOrDefault(name => clips.Any(clip => clip.name == name))
                : config.defaultClipName;
            return expected == null || expected == defaultClip.name;
        }

        private static void VerifyClips(GlbDeclaration declaration, AnimationClip[] clips, string path)
        {
            var expected = declaration.animations ?? Array.Empty<NamedItem>();
            if (clips.Length < expected.Length)
                throw new InvalidDataException($"{path}: expected {expected.Length} animation clips, imported {clips.Length}.");

            foreach (var item in expected.Where(item => !string.IsNullOrEmpty(item.name)))
            {
                if (!clips.Any(clip => clip.name == item.name))
                    throw new InvalidDataException($"{path}: animation clip was not imported: {item.name}");
            }
        }

        private static GlbDeclaration ReadDeclaration(string path)
        {
            using var stream = File.OpenRead(path);
            using var reader = new BinaryReader(stream);
            const uint glbMagic = 0x46546c67;
            const uint jsonChunk = 0x4e4f534a;
            if (reader.ReadUInt32() != glbMagic || reader.ReadUInt32() != 2 || reader.ReadUInt32() != stream.Length)
                throw new InvalidDataException($"{path}: invalid GLB header.");

            uint jsonBytes = reader.ReadUInt32();
            if (reader.ReadUInt32() != jsonChunk || jsonBytes == 0 || jsonBytes > stream.Length - stream.Position)
                throw new InvalidDataException($"{path}: invalid GLB JSON chunk.");

            return JsonUtility.FromJson<GlbDeclaration>(Encoding.UTF8.GetString(reader.ReadBytes(checked((int)jsonBytes))));
        }
    }
}
