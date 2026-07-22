import { describe, expect, test } from "bun:test";
import {
  ELF_MACHINE_AARCH64,
  ELF_MACHINE_X86_64,
  LINUX_BUILDS,
  UV_VERSION,
  assertLinuxArm64Elf,
  assertLinuxBuildManifest,
  assertLinuxElf,
  assertLinuxX64Elf,
  assertUvBuildManifest,
  linuxBuildPaths,
  sha256,
  type LinuxBuild,
  type LinuxBuildManifest,
  type UvBuildManifest,
} from "../scripts/build-linux.ts";

function elfHeader(options: { bits?: number; endianness?: number; machine?: number } = {}): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46]);
  bytes[4] = options.bits ?? 2;
  bytes[5] = options.endianness ?? 1;
  new DataView(bytes.buffer).setUint16(18, options.machine ?? ELF_MACHINE_X86_64, true);
  return bytes;
}

function manifestFor(build: LinuxBuild): LinuxBuildManifest {
  return {
    schemaVersion: 1,
    artifact: "gapmeter",
    sha256: "a".repeat(64),
    target: build.target,
    platform: "linux",
    architecture: build.architecture,
    libc: "glibc",
    bunVersion: "1.3.14",
    packageVersion: "0.1.0",
    git: {
      commit: "b".repeat(40),
      tree: "c".repeat(40),
      dirty: false,
    },
  };
}

function uvManifestFor(build: LinuxBuild): UvBuildManifest {
  return {
    schemaVersion: 1,
    artifact: "uv",
    version: UV_VERSION,
    sha256: "d".repeat(64),
    platform: "linux",
    architecture: build.architecture,
    libc: "glibc",
    target: build.uvTarget,
    source: {
      url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${build.uvTarget}.tar.gz`,
      archiveSha256: build.uvArchiveSha256,
    },
  };
}

describe("Linux executable packaging", () => {
  test("declares deterministic x86-64 and AArch64 output locations", () => {
    expect(LINUX_BUILDS.map(({ target, outputDirectoryName, architecture, elfMachine }) => ({
      target,
      outputDirectoryName,
      architecture,
      elfMachine,
    }))).toEqual([
      {
        target: "bun-linux-x64",
        outputDirectoryName: "linux-x64",
        architecture: "x86_64",
        elfMachine: ELF_MACHINE_X86_64,
      },
      {
        target: "bun-linux-arm64",
        outputDirectoryName: "linux-arm64",
        architecture: "aarch64",
        elfMachine: ELF_MACHINE_AARCH64,
      },
    ]);

    expect(linuxBuildPaths(LINUX_BUILDS[0]).artifactPath).toEndWith("/dist/linux-x64/gapmeter");
    expect(linuxBuildPaths(LINUX_BUILDS[1]).artifactPath).toEndWith("/dist/linux-arm64/gapmeter");
    expect(linuxBuildPaths(LINUX_BUILDS[0]).uvArtifactPath).toEndWith("/dist/linux-x64/uv");
    expect(linuxBuildPaths(LINUX_BUILDS[1]).uvManifestPath).toEndWith(
      "/dist/linux-arm64/uv-manifest.json",
    );
  });

  test("accepts the correct ELF machine for each target", () => {
    const x64 = elfHeader({ machine: ELF_MACHINE_X86_64 });
    const arm64 = elfHeader({ machine: ELF_MACHINE_AARCH64 });

    expect(() => assertLinuxX64Elf(x64)).not.toThrow();
    expect(() => assertLinuxArm64Elf(arm64)).not.toThrow();
    expect(() => assertLinuxElf(x64, LINUX_BUILDS[0])).not.toThrow();
    expect(() => assertLinuxElf(arm64, LINUX_BUILDS[1])).not.toThrow();
  });

  test("rejects non-ELF and cross-architecture artifacts", () => {
    expect(() => assertLinuxX64Elf(new Uint8Array(64))).toThrow("not an ELF");
    expect(() => assertLinuxX64Elf(elfHeader({ machine: ELF_MACHINE_AARCH64 }))).toThrow(
      "not x86-64",
    );
    expect(() => assertLinuxArm64Elf(elfHeader({ machine: ELF_MACHINE_X86_64 }))).toThrow(
      "not AArch64",
    );
  });

  test("rejects 32-bit and big-endian artifacts for both targets", () => {
    for (const build of LINUX_BUILDS) {
      expect(() => assertLinuxElf(elfHeader({ bits: 1 }), build)).toThrow("not a 64-bit");
      expect(() => assertLinuxElf(elfHeader({ endianness: 2 }), build)).toThrow(
        "not a little-endian",
      );
    }
  });

  test("accepts matching per-artifact manifests and rejects crossed provenance", () => {
    for (const build of LINUX_BUILDS) {
      expect(() => assertLinuxBuildManifest(manifestFor(build), build)).not.toThrow();
    }

    expect(() => assertLinuxBuildManifest(manifestFor(LINUX_BUILDS[0]), LINUX_BUILDS[1])).toThrow(
      "manifest target is not bun-linux-arm64",
    );

    const invalidProvenance = manifestFor(LINUX_BUILDS[1]);
    invalidProvenance.git.commit = "not-a-commit";
    expect(() => assertLinuxBuildManifest(invalidProvenance, LINUX_BUILDS[1])).toThrow(
      "manifest git commit is invalid",
    );
  });

  test("pins uv source provenance and architecture in a separate manifest", () => {
    for (const build of LINUX_BUILDS) {
      expect(() => assertUvBuildManifest(uvManifestFor(build), build)).not.toThrow();
    }

    expect(() => assertUvBuildManifest(uvManifestFor(LINUX_BUILDS[0]), LINUX_BUILDS[1])).toThrow(
      "uv manifest architecture is not aarch64",
    );

    const changedArchive = uvManifestFor(LINUX_BUILDS[0]);
    changedArchive.source.archiveSha256 = "e".repeat(64);
    expect(() => assertUvBuildManifest(changedArchive, LINUX_BUILDS[0])).toThrow(
      "uv manifest archive sha256 is invalid",
    );
  });

  test("computes a stable SHA-256 digest", () => {
    expect(sha256(new TextEncoder().encode("gapmeter"))).toBe(
      "e97832b3c6c37d14dcccae23c46ee38d36cda062bd72d7a8448163885e45ce95",
    );
  });
});
